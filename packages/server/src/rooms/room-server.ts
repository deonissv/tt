import { Logger } from '@nestjs/common';
import type { Room } from '@prisma/client';
import type { WebSocket, WebSocketServer } from 'ws';

import { ClientAction, ServerAction, type ClientActionMsg, type DownloadProgressPld, type MSG } from '@tt/actions';
import { Channel } from '@tt/channel';
import type { SimulationState, SimulationStateSave } from '@tt/states';
import { hasProperty, isObject } from '@tt/utils';

import type { ValidatedUser } from '../auth/validated-user';
import type { SimulationSessionHandle } from '../simulation-session/simulation-session-handle';
import type {
  SimulationSaveRequest,
  SimulationSessionClientData,
  SimulationSessionRequest,
} from '../simulation-session/simulation-session-protocol';
import { parseClientActions } from './action-validation';
import type { AssetUrlService } from './asset-url.service';
import type { RoomsService } from './rooms.service';

const EMPTY_ROOM_CLOSE_DELAY_MS = 5 * 60 * 1000;
const SOCKET_PING_INTERVAL_MS = 30 * 1000;
const SOCKET_MISSED_PING_LIMIT = 2;

interface RoomSocket extends WebSocket {
  missedPings?: number;
}

export class RoomServer {
  static readonly logger = new Logger('RoomServer');

  clients = new Map<WebSocket, ValidatedUser>();
  closeTimeout: NodeJS.Timeout | undefined;

  private readonly joinIds = new Map<WebSocket, number>();
  private readonly awaitingState = new Map<WebSocket, number>();
  private nextJoinId = 0;
  private pingInterval: NodeJS.Timeout | undefined;
  private closing = false;
  private disposed = false;
  private persistenceQueue: Promise<void> = Promise.resolve();
  private queueDepth = 0;

  constructor(
    private readonly roomsService: RoomsService,
    private readonly assetUrlService: AssetUrlService,
    public wss: WebSocketServer,
    public room: Room,
    readonly handle: SimulationSessionHandle,
  ) {
    this.handle.onRequest = request => this.onSessionRequest(request);
  }

  get isClosing(): boolean {
    return this.closing;
  }

  get persistenceSettled(): Promise<void> {
    return this.persistenceQueue;
  }

  async init(simSave?: SimulationStateSave, gameId?: number, gameVersion?: number): Promise<void> {
    RoomServer.logger.log(`Room ${this.room.roomId} initializing...`);
    try {
      await this.handle.init({ kind: 'init', simSave, gameId, gameVersion });
    } catch (error) {
      this.closeTransport(true);
      throw error;
    }
    this.scheduleClose();
    RoomServer.logger.log(`Room ${this.room.roomId} initialized.`);
  }

  listen(): void {
    this.pingInterval = setInterval(() => this.pingSockets(), SOCKET_PING_INTERVAL_MS);
    this.wss.on('connection', (ws: WebSocket) => this.onConnection(ws));
  }

  private onConnection(ws: RoomSocket): void {
    if (this.closing) {
      ws.close();
      return;
    }
    RoomServer.logger.log(`Client connecting to room ${this.room.roomId}`);
    if (!hasProperty(ws, 'user') || !isObject(ws.user)) {
      throw new Error('Unknown user connected');
    }

    const user = ws.user as ValidatedUser;
    if (this.closeTimeout) clearTimeout(this.closeTimeout);
    this.closeTimeout = undefined;

    this.clients.set(ws, user);
    ws.on('pong', () => {
      ws.missedPings = 0;
    });

    ws.onmessage = event => this.onMessage(event, user);
    ws.onclose = event => this.onClose(event);

    const joinId = ++this.nextJoinId;
    this.joinIds.set(ws, joinId);
    this.awaitingState.set(ws, joinId);
    this.handle.dispatch({ kind: 'client-joined', client: this.toClientData(user), joinId });
  }

  private pingSockets(): void {
    this.wss.clients.forEach((ws: RoomSocket) => {
      ws.missedPings = (ws.missedPings ?? 0) + 1;
      if (ws.missedPings > SOCKET_MISSED_PING_LIMIT) {
        RoomServer.logger.warn(
          `Room ${this.room.roomId} terminating a socket after ${ws.missedPings} unanswered pings`,
        );
        ws.terminate();
        return;
      }
      ws.ping();
    });
  }

  private onMessage(event: WebSocket.MessageEvent, user: ValidatedUser): void {
    const joinId = this.joinIds.get(event.target);
    if (this.disposed || joinId === undefined) return;
    RoomServer.logger.debug(`Received message: ${JSON.stringify(event.data)}`);
    let actions: ClientActionMsg[];
    try {
      actions = parseClientActions(Channel.read(event));
    } catch (e) {
      RoomServer.logger.warn(`Dropped malformed frame: ${String(e)}`);
      return;
    }

    if (this.room.authorId === user.userId && actions.some(action => action.type === ClientAction.CLOSE)) {
      if (!this.closing) this.requestClose();
    }

    // Keep releases in case the room fails to close. A client will not repeat them.
    if (this.closing) actions = actions.filter(action => action.type === ClientAction.RELEASE_ACTOR);
    if (actions.length === 0) return;
    this.handle.dispatch({ kind: 'client-message', joinId, actions });
  }

  private onClose(event: WebSocket.CloseEvent): void {
    RoomServer.logger.log(`Client disconnecting from room ${this.room.roomId}`);
    const joinId = this.joinIds.get(event.target);
    this.clients.delete(event.target);
    this.joinIds.delete(event.target);
    this.awaitingState.delete(event.target);
    if (joinId !== undefined) this.handle.dispatch({ kind: 'client-left', joinId });

    this.scheduleClose();
    RoomServer.logger.log(`Client disconnected from room ${this.room.roomId}`);
  }

  private scheduleClose(): void {
    if (this.closing || this.clients.size > 0) return;
    if (this.closeTimeout) clearTimeout(this.closeTimeout);
    this.closeTimeout = setTimeout(() => {
      if (this.clients.size === 0) this.requestClose();
    }, EMPTY_ROOM_CLOSE_DELAY_MS);
  }

  private requestClose(): void {
    this.closing = true;
    this.handle.dispatch({ kind: 'close-room' });
  }

  private toClientData(user: ValidatedUser): SimulationSessionClientData {
    return {
      userId: user.userId,
      username: user.username,
      code: user.code,
      roleId: user.roleId,
    };
  }

  private onSessionRequest(request: SimulationSessionRequest): void {
    if (this.disposed) return;
    if (request.kind === 'host-failed') {
      RoomServer.logger.error(`Room ${this.room.roomId} session failed: ${request.message}`);
      this.closeTransport(true);
      return;
    }
    try {
      switch (request.kind) {
        case 'save-progress-update':
        case 'save-checkpoint':
        case 'save-game-load':
        case 'save-final-state':
          return this.queueSave(request);
        case 'state':
          return this.sendInitialState(request.state, request.progress, request.throughJoinId);
        case 'broadcast':
          return this.broadcast(request.msgs);
        case 'send-to':
          return this.sendToConnection(request.joinId, this.patchActionAssetURLs(request.msgs));
        case 'close-failed':
          return this.resumeRoom();
        case 'close-room':
          return this.closeTransport();
        case 'ready':
        case 'initialized':
        case 'init-failed':
          return;
        default:
          return request satisfies never;
      }
    } catch (error) {
      RoomServer.logger.error(`Room ${this.room.roomId} failed to apply ${request.kind}: ${String(error)}`);
    }
  }

  private sendInitialState(state: SimulationStateSave, progress: DownloadProgressPld, throughJoinId: number): void {
    const payload: SimulationState = {
      ...this.assetUrlService.patchStateURLs(state, this.room.code),
      downloadProgress: progress,
    };
    const msg: MSG = [{ type: ServerAction.STATE, payload }];
    for (const [socket, joinId] of this.awaitingState) {
      if (joinId > throughJoinId) continue;
      this.awaitingState.delete(socket);
      Channel.send(socket, msg);
    }
  }

  private queueSave(request: SimulationSaveRequest): void {
    const queuedAt = Date.now();
    this.queueDepth++;
    this.persistenceQueue = this.persistenceQueue
      .then(() => {
        const waited = Date.now() - queuedAt;
        this.queueDepth--;
        if (waited > 5000) {
          RoomServer.logger.warn(
            `Room ${this.room.roomId} request ${request.kind} waited ${waited}ms in the request queue (depth ${this.queueDepth})`,
          );
        }
        return this.persist(request);
      })
      .catch(e => {
        RoomServer.logger.error(`Room ${this.room.roomId} failed to apply ${request.kind}: ${e}`);
        if (request.kind === 'save-final-state' && this.closing && !this.disposed) {
          this.resumeRoom();
        }
      });
  }

  private async persist(request: SimulationSaveRequest): Promise<void> {
    switch (request.kind) {
      case 'save-progress-update':
      case 'save-checkpoint':
        try {
          if (request.kind === 'save-checkpoint')
            await this.roomsService.saveRoomCheckpoint(this.room.code, request.save);
          else await this.roomsService.saveRoomProgressUpdate(this.room.code, request.update);
        } catch (error) {
          if (!this.disposed) this.handle.dispatch({ kind: 'progress-saved', success: false });
          throw error;
        }
        if (!this.disposed) this.handle.dispatch({ kind: 'progress-saved', success: true });
        return;
      case 'save-game-load':
        await this.roomsService.saveRoomGameLoad(this.room.code, request.gameId, request.gameVersion);
        return;
      case 'save-final-state':
        await this.roomsService.saveRoomState(this.room.code, request.save);
        if (!this.disposed) this.handle.dispatch({ kind: 'finalize-close' });
        return;
    }
  }

  private resumeRoom(): void {
    this.closing = false;
    this.handle.dispatch({ kind: 'resume-room' });
    this.scheduleClose();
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

  private patchActionAssetURLs(actions: MSG): MSG {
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

  private broadcast(msg: MSG): void {
    this.wss.clients.forEach(client => Channel.send(client, msg));
  }

  private sendToConnection(joinId: number, msg: MSG): void {
    for (const [ws, id] of this.joinIds) {
      if (id === joinId && !this.awaitingState.has(ws)) Channel.send(ws, msg);
    }
  }
}
