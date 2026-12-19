import type { WebSocket, WebSocketServer } from 'ws';

import type { Room } from '@prisma/client';
import { Logger } from '@nestjs/common';
import type { ClientActionMsg, MSG, ServerActionMsg } from '@tt/actions';
import { ClientAction, ServerAction } from '@tt/actions';
import { Channel } from '@tt/channel';
import type { SimulationState, SimulationStateSave } from '@tt/states';
import { hasProperty, isObject } from '@tt/utils';
import type { ValidatedUser } from '../auth/validated-user';
import { parseClientActions } from './action-validation';
import type { AssetUrlService } from './asset-url.service';
import type { RoomsService } from './rooms.service';
import type { SimRoomHandle } from './host/sim-room-handle';
import type { SimRoomClientData, SimRoomRequest } from './host/sim-room-protocol';

const EMPTY_ROOM_PERSIST_DELAY = 5 * 60 * 1000; // 5 minutes

/** Interval between server-side WS pings; keeps proxy tunnels alive and probes liveness. */
const SOCKET_PING_INTERVAL = 30 * 1000;
/** A socket missing more than this many pings is a dead tunnel and is terminated. */
const SOCKET_MISSED_PING_LIMIT = 2;

interface PingProbe {
  missedPings?: number;
}

/**
 * Transport facade for one simulation room (phase-2 split): owns the room's
 * WebSocket server, client identity map, and empty-room lifecycle, and
 * forwards everything else to the {@link SimRoomHandle} — in-process or in a
 * worker thread. All sim execution, sync ticking, and save cadence live
 * behind the handle (constraint C7: only serializable data crosses).
 */
export class SimulationRoom {
  static readonly logger = new Logger('SimulationRoom');

  room: Room;
  wss: WebSocketServer;
  clients: Map<WebSocket, ValidatedUser>;

  closeTimeout: NodeJS.Timeout | undefined;

  private closing = false;
  private disposed = false;

  get isClosing(): boolean {
    return this.closing;
  }

  /** Serializes persistence/close requests so a room closes only after saving. */
  private requestQueue: Promise<void> = Promise.resolve();
  private queueDepth = 0;
  private pingInterval: NodeJS.Timeout | undefined;

  constructor(
    private readonly roomsService: RoomsService,
    private readonly assetUrlService: AssetUrlService,
    wss: WebSocketServer,
    room: Room,
    readonly handle: SimRoomHandle,
  ) {
    this.room = room;
    this.wss = wss;
    this.clients = new Map();

    this.handle.onRequest = request => this.onSimRequest(request);
  }

  /**
   * Initializes the room's simulation host.
   *
   * @param simSave Optional simulation state save.
   */
  async init(simSave?: SimulationStateSave, gameId?: number, gameVersion?: number): Promise<void> {
    SimulationRoom.logger.log(`Room ${this.room.roomId} initializing...`);
    try {
      await this.handle.init({ kind: 'init', simSave, gameId, gameVersion });
    } catch (error) {
      this.closeTransport(true);
      throw error;
    }
    this.scheduleClose();
    SimulationRoom.logger.log(`Room ${this.room.roomId} initialized.`);
  }

  /**
   * Starts listening for client connections on the WebSocket server.
   * Kept separate from the constructor so construction stays side-effect free.
   */
  listen(): void {
    this.pingInterval = setInterval(() => this.pingSockets(), SOCKET_PING_INTERVAL);
    this.wss.on('connection', (ws: WebSocket) => {
      if (this.closing) {
        ws.close();
        return;
      }
      SimulationRoom.logger.log(`Client connecting to room ${this.room.roomId}`);
      if (!hasProperty(ws, 'user') || !isObject(ws.user)) {
        throw new Error('Unknown user connected');
      }

      const user = ws.user as ValidatedUser;
      if (this.closeTimeout) clearTimeout(this.closeTimeout);
      this.closeTimeout = undefined;

      this.clients.set(ws, user);
      ws.on('pong', () => {
        (ws as unknown as PingProbe).missedPings = 0;
      });

      ws.onmessage = event => this.onMessage(event, user);
      ws.onclose = event => this.onClose(event);

      this.handle.clientJoined(this.toClientData(user));
    });
  }

  /**
   * Pings every connected socket and terminates dead tunnels: a quiet room
   * produces no traffic, so a proxy-killed connection would otherwise go
   * unnoticed by both ends until a send silently vanishes.
   */
  private pingSockets(): void {
    this.wss.clients.forEach(ws => {
      const probe = ws as unknown as PingProbe;
      probe.missedPings = (probe.missedPings ?? 0) + 1;
      if (probe.missedPings > SOCKET_MISSED_PING_LIMIT) {
        SimulationRoom.logger.warn(
          `Room ${this.room.roomId} terminating a socket after ${probe.missedPings} unanswered pings`,
        );
        ws.terminate(); // surfaces as 'close' -> onClose -> clientLeft
        return;
      }
      ws.ping();
    });
  }

  /**
   * Handles the WebSocket 'message' event: intercepts author close requests,
   * forwards everything else to the sim host.
   */
  private onMessage(event: WebSocket.MessageEvent, user: ValidatedUser): void {
    if (this.closing) return;
    SimulationRoom.logger.debug(`Received message: ${JSON.stringify(event.data)}`);
    let actions: ClientActionMsg[];
    try {
      actions = parseClientActions(Channel.read(event));
    } catch (e) {
      SimulationRoom.logger.warn(`Dropped malformed frame: ${String(e)}`);
      return;
    }

    if (this.room.authorId === user.userId && actions.some(action => action.type === ClientAction.CLOSE)) {
      this.closing = true;
      this.handle.closeRoom();
      return;
    }

    this.handle.clientMessage(user.code, actions);
  }

  /**
   * Handles the WebSocket close event: forgets the client in the sim host and
   * schedules the room to close once no clients remain.
   */
  private onClose(event: WebSocket.CloseEvent) {
    SimulationRoom.logger.log(`Client disconnecting from room ${this.room.roomId}`);
    const user = this.clients.get(event.target);
    this.clients.delete(event.target);
    if (user && ![...this.clients.values()].some(client => client.code === user.code)) {
      this.handle.clientLeft(user.code);
    }

    this.scheduleClose();
    SimulationRoom.logger.log(`Client disconnected from room ${this.room.roomId}`);
  }

  /**
   * Arms the empty-room shutdown. Guards keep a closing room from re-arming
   * and any remaining client from scheduling a close.
   */
  private scheduleClose() {
    if (this.closing || this.clients.size > 0) return;
    if (this.closeTimeout) clearTimeout(this.closeTimeout);
    this.closeTimeout = setTimeout(() => {
      if (this.clients.size === 0) {
        this.closing = true;
        this.handle.closeRoom();
      }
    }, EMPTY_ROOM_PERSIST_DELAY);
  }

  private toClientData(user: ValidatedUser): SimRoomClientData {
    return {
      userId: user.userId,
      username: user.username,
      code: user.code,
      roleId: user.roleId,
    };
  }

  /**
   * Applies one sim-host request. Persistence and close are chained through a
   * queue so the room's sockets never close before the final save is issued.
   */
  private onSimRequest(request: SimRoomRequest): void {
    if (this.disposed) return;
    // A dead host cannot service this room. Cleanup must not wait behind a
    // stalled persistence request in the normal output queue.
    if (request.kind === 'host-failed') {
      SimulationRoom.logger.error(`Room ${this.room.roomId} host failed: ${request.message}`);
      this.closeTransport(true);
      return;
    }
    if (request.kind === 'state' || request.kind === 'broadcast' || request.kind === 'send-to') {
      void this.applyRequest(request).catch(error => {
        SimulationRoom.logger.error(`Room ${this.room.roomId} failed to apply ${request.kind}: ${error}`);
      });
      return;
    }
    const queuedAt = Date.now();
    this.queueDepth++;
    this.requestQueue = this.requestQueue
      .then(() => {
        const waited = Date.now() - queuedAt;
        this.queueDepth--;
        if (this.disposed) return;
        if (waited > 5000) {
          SimulationRoom.logger.warn(
            `Room ${this.room.roomId} request ${request.kind} waited ${waited}ms in the request queue (depth ${this.queueDepth})`,
          );
        }
        return this.applyRequest(request);
      })
      .catch(e => {
        SimulationRoom.logger.error(`Room ${this.room.roomId} failed to apply ${request.kind}: ${e}`);
        if (request.kind === 'save-final-state' && this.closing && !this.disposed) {
          // The final save failed: reopen the shutdown and retry later so the
          // unsaved state stays available.
          this.closing = false;
          this.handle.resumeRoom();
          this.scheduleClose();
        }
      });
  }

  private async applyRequest(request: SimRoomRequest): Promise<void> {
    switch (request.kind) {
      case 'state': {
        const patchedState = this.assetUrlService.patchStateURLs(request.state, this.room.code);
        const msg: MSG = [
          {
            type: ServerAction.STATE,
            payload: {
              ...patchedState,
              downloadProgress: request.progress,
            } satisfies SimulationState,
          },
        ];
        if (request.target === null) {
          this.broadcast(msg);
        } else {
          this.sendTo(request.target, msg);
        }
        return;
      }
      case 'broadcast':
        this.broadcast(request.msgs);
        return;
      case 'send-to':
        // Per-client messages are always server actions; the room proxy rewrites
        // their asset URLs exactly like the initial STATE payload.
        this.sendTo(request.code, this.patchActionAssetURLs(request.msgs as ServerActionMsg[]));
        return;
      case 'save-progress-update':
        try {
          await this.roomsService.saveRoomProgressUpdate(this.room.code, request.update);
        } catch (error) {
          if (!this.disposed) this.handle.progressSaved(false);
          throw error;
        }
        if (!this.disposed) this.handle.progressSaved(true);
        return;
      case 'save-game-load':
        await this.roomsService.saveRoomGameLoad(this.room.code, request.gameId, request.gameVersion);
        return;
      case 'save-final-state':
        await this.roomsService.saveRoomState(this.room.code, request.save);
        // The save is durable: let the host release the simulation and close.
        if (!this.disposed) this.handle.finalizeClose();
        return;
      case 'close-failed':
        // The host could not finish shutdown: reopen the room lifecycle and
        // retry once the room empties (or on an explicit close).
        this.closing = false;
        this.handle.resumeRoom();
        this.scheduleClose();
        return;
      case 'close-room':
        this.closeTransport();
        return;
      case 'ready':
      case 'initialized':
      case 'init-failed':
        return;
    }
  }

  private closeTransport(failed = false): void {
    if (this.disposed) return;
    this.disposed = true;
    this.closing = true;
    if (this.closeTimeout) clearTimeout(this.closeTimeout);
    if (this.pingInterval) clearInterval(this.pingInterval);
    this.closeTimeout = undefined;
    this.pingInterval = undefined;
    this.handle.dispose();
    for (const ws of this.clients.keys()) {
      if (failed) ws.terminate();
      else ws.close();
    }
    this.wss.close();
  }

  /**
   * Rewrites raw save URLs in spawned-actor and container-rerender payloads so the
   * client loads those assets through the room proxy, exactly like the initial
   * STATE payload does.
   */
  private patchActionAssetURLs(actions: ServerActionMsg[]): ServerActionMsg[] {
    return actions.map(action => {
      switch (action.type) {
        case ServerAction.SPAWN_ACTOR:
          return { ...action, payload: this.assetUrlService.patchStateURLs(action.payload, this.room.code) };
        case ServerAction.SPAWN_PICKED_ACTOR:
          return {
            ...action,
            payload: {
              ...action.payload,
              state: this.assetUrlService.patchStateURLs(action.payload.state, this.room.code),
            },
          };
        case ServerAction.RERENDER_DECK:
          return { ...action, payload: this.assetUrlService.patchStateURLs(action.payload, this.room.code) };
        case ServerAction.RERENDER_CARD:
          return { ...action, payload: this.assetUrlService.patchStateURLs(action.payload, this.room.code) };
        case ServerAction.RERENDER_BAG:
          return { ...action, payload: this.assetUrlService.patchStateURLs(action.payload, this.room.code) };
        default:
          return action;
      }
    });
  }

  /**
   * Broadcasts a message to all connected clients, excluding the ones specified in the `exclude` parameter.
   *
   * @param msg - The message to broadcast.
   * @param exclude - An optional array of WebSocket instances to exclude from the broadcast.
   */
  private broadcast(msg: MSG, exclude: WebSocket[] = []) {
    this.wss.clients.forEach(client => {
      if (!exclude.includes(client)) {
        Channel.send(client, msg);
      }
    });
  }

  /**
   * Sends to every socket registered for the client code. A client identity
   * can own several live sockets (stability pollers, reconnect races), and
   * first-match delivery would feed a stale one while the current connection
   * starves.
   */
  private sendTo(code: string, msg: MSG): void {
    for (const [ws, user] of this.clients) {
      if (user.code === code) {
        Channel.send(ws, msg);
      }
    }
  }
}
