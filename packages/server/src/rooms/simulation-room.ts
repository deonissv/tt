import { isDeepStrictEqual } from 'node:util';
import type { WebSocket, WebSocketServer } from 'ws';

import { Simulation } from '../simulation/simulation';
import type { SimulationFactory } from '../simulation/simulation.factory';

import { Logger } from '@nestjs/common';
import { cardIsFaceDown, redactCardFace } from './card-visibility';
import { Client } from './client';
import type { RoomsService } from './rooms.service';

import type { Room } from '@prisma/client';
import type { ClientActionMsg, CursorsPld, DownloadProgressPld, MSG, ServerActionMsg } from '@tt/actions';
import { ClientAction, ServerAction } from '@tt/actions';
import { Channel } from '@tt/channel';
import { can, Capability } from '@tt/rules';
import { ActorType, type SimulationState, type SimulationStateSave, type UnknownActorState } from '@tt/states';
import { hasProperty, isObject } from '@tt/utils';
import type { ValidatedUser } from '../auth/validated-user';
import type { ActionHandler } from '../simulation/action-handler';
import { parseClientActions } from './action-validation';
import { ActionBuilder } from './action-builder';
import type { AssetUrlService } from './asset-url.service';

const ACTION_DRAIN_TIMEOUT = 30 * 1000;
const EMPTY_ROOM_PERSIST_DELAY = 5 * 60 * 1000; // 5 minutes

function cardComposition(state: SimulationStateSave) {
  return (state.actorStates ?? [])
    .filter(actor => can(actor, Capability.CardFaces))
    .sort((a, b) => a.guid.localeCompare(b.guid))
    .map(actor => (actor.type === ActorType.DECK ? [actor.guid, actor.cards] : [actor.guid, actor.faceAspectRatio]));
}

export class SimulationRoom {
  room: Room;
  simulation: Simulation;
  wss: WebSocketServer;
  clients: Map<WebSocket, Client>;

  cursors: Map<string, CursorsPld[keyof CursorsPld]>;
  simSave: SimulationStateSave | undefined;

  actionBuilder = new ActionBuilder();

  downloadProgress: DownloadProgressPld;

  savingInterval: NodeJS.Timeout | undefined;
  tickInterval: NodeJS.Timeout | undefined;
  closeTimeout: NodeJS.Timeout | undefined;

  private closing = false;
  private readonly deferredReleases = new Map<Client, Map<string, ClientActionMsg>>();
  private saving = false;
  private readonly revealedHolds = new WeakMap<object, symbol>();
  private normalizedLoad?: SimulationStateSave;
  private savedActors = new WeakSet<Simulation['actors'][number]>();
  private readonly failedActors: UnknownActorState[] = [];
  private readonly pendingActions = new Set<Promise<void>>();

  get isClosing(): boolean {
    return this.closing;
  }

  private static readonly logger = new Logger('SimulationRoom');

  constructor(
    private readonly roomsService: RoomsService,
    private readonly assetUrlService: AssetUrlService,
    private readonly actionsHandler: ActionHandler,
    private readonly simulationFactory: SimulationFactory,
    wss: WebSocketServer,
    room: Room,
  ) {
    this.room = room;
    this.clients = new Map();
    this.cursors = new Map();
    this.wss = wss;
    this.simSave = undefined;

    this.downloadProgress = {
      total: 0,
      loaded: 0,
      succeeded: 0,
      failed: 0,
    };
  }

  /**
   * Initializes the simulation room.
   *
   * @param simSave Optional simulation state save.
   */
  async init(simSave?: SimulationStateSave, gameId?: number, gameVersion?: number) {
    SimulationRoom.logger.log(`Room ${this.room.roomId} initializing...`);
    this.downloadProgress.total = simSave?.actorStates?.length ?? 0;
    SimulationRoom.logger.log(`Simulation ${this.room.roomId} initializing...`);
    this.simulation = await this.simulationFactory.create(
      simSave ?? {},
      () => {
        this.downloadProgress.loaded++;

        this.broadcast([
          {
            type: ServerAction.DOWNLOAD_PROGRESS,
            payload: this.downloadProgress,
          },
        ]);
      },
      _actorState => {
        this.downloadProgress.succeeded++;
      },
      actorState => {
        this.failedActors.push(actorState);
        this.downloadProgress.failed++;
      },
    );
    SimulationRoom.logger.log(`Room ${this.room.roomId} starting`);
    for (const actor of this.failedActors) this.simulation.scene.reserveGUID(actor.guid);
    this.simulation.start();
    SimulationRoom.logger.log(`Room ${this.room.roomId} started.`);

    this.actionBuilder.sim = this.simulation;
    this.simSave = simSave;

    this.onSimulationInit(this.room, gameId, gameVersion);

    SimulationRoom.logger.log(`Room ${this.room.roomId} initialized.`);
  }

  /**
   * Initializes the simulation room.
   * Attaches an event listener to each client WebSocket to handle incoming messages.
   * Sends the initial state to all clients.
   * Starts the saving and update intervals.
   */
  private onSimulationInit(room: Room, gameId?: number, gameVersion?: number) {
    for (const clientWs of this.clients.keys()) {
      clientWs.onmessage = (event: WebSocket.MessageEvent) => {
        this.onMessage(event, room.authorId === this.clients.get(clientWs)?.userId);
      };
    }

    SimulationRoom.logger.log(`Sending state room ${this.room.roomId}.`);
    const snapshot = this.simulation.toState();
    this.simSave ??= snapshot;
    // Keep an atomic pre-draw snapshot if loading changed the saved composition.
    const normalized = this.checkpoint(snapshot);
    const savedGuids = (this.simSave.actorStates ?? []).map(actor => actor.guid);
    const remapped = new Set(savedGuids).size !== savedGuids.length;
    if (remapped || !isDeepStrictEqual(cardComposition(this.simSave), cardComposition(normalized))) {
      this.normalizedLoad = normalized;
    }
    this.savedActors = new WeakSet(this.simulation.actors);
    this.actionBuilder.resetBaseline(snapshot);
    this.broadcast([
      {
        type: ServerAction.STATE,
        payload: this.getSimulationState(snapshot),
      },
    ]);

    this.savingInterval = this.initSaving(gameId, gameVersion);
    this.tickInterval = this.initUpdate();

    SimulationRoom.logger.log(`Simulation ${this.room.roomId} initialized.`);
  }

  getSimulationState(simSave = this.simulation.toState()): SimulationState {
    const patchedState = this.assetUrlService.patchStateURLs(simSave, this.room.code);

    return {
      ...patchedState,
      actorStates: patchedState.actorStates?.map(actor => redactCardFace(actor)),
      downloadProgress: this.downloadProgress,
    } satisfies SimulationState;
  }

  /**
   * Starts listening for client connections on the WebSocket server.
   * Kept separate from the constructor so construction stays side-effect free.
   */
  listen(): void {
    this.wss.on('connection', (ws: WebSocket) => {
      if (this.closing) {
        ws.close();
        return;
      }
      SimulationRoom.logger.log(`Client connecting to room ${this.room.roomId}`);
      if (!hasProperty(ws, 'user') || !isObject(ws.user)) {
        throw new Error('Unknown user connected');
      }

      const client = new Client(ws.user as ValidatedUser);
      if (this.closeTimeout) clearTimeout(this.closeTimeout);

      if (this.simulation) {
        const snapshot = this.simulation.toState();
        if (this.clients.size === 0) this.actionBuilder.resetBaseline(snapshot);
        else this.broadcastUpdates(snapshot);

        SimulationRoom.logger.log(`Sending room ${this.room.roomId} state.`);
        Channel.send(ws, [{ type: ServerAction.STATE, payload: this.getSimulationState(snapshot) }]);
      }
      this.clients.set(ws, client);
      ws.onmessage = event => this.onMessage(event, client.userId == this.room.authorId);
      ws.onclose = event => this.onClose(event);
    });
  }

  /**
   * Handles the WebSocket 'message' event.
   *
   * @param event - The WebSocket message event.
   */
  private onMessage(event: WebSocket.MessageEvent, canClose: boolean) {
    if (!this.simulation || this.simulation.scene.isDisposed) return;
    SimulationRoom.logger.debug(`Received message: ${JSON.stringify(event.data)}`);
    let actions: ClientActionMsg[];
    try {
      actions = parseClientActions(Channel.read(event));
    } catch (e) {
      SimulationRoom.logger.warn(`Dropped malformed frame: ${String(e)}`);
      return;
    }

    const client = this.clients.get(event.target);
    if (!client) return;
    if (this.closing || (canClose && actions.some(action => action.type === ClientAction.CLOSE))) {
      // A client will not repeat pointer-up if the room fails to close.
      for (const action of actions) {
        if (action.type !== ClientAction.RELEASE_ACTOR) continue;
        const guid = action.payload;
        if (!this.simulation.actors.some(actor => actor.guid === guid || actor.heldFromGuid === guid)) continue;
        const releases = this.deferredReleases.get(client) ?? new Map<string, ClientActionMsg>();
        // Movement is frozen during shutdown. Never merge at a stale drop position.
        releases.set(guid, { ...action, cancel: true });
        this.deferredReleases.set(client, releases);
      }
      if (!this.closing) {
        this.closeRoom().catch(e => {
          SimulationRoom.logger.error(`Failure to close room ${this.room.roomId}: ${e}`);
        });
      }
      return;
    }

    const cursorAction = actions.find(action => action.type === ClientAction.CURSOR);
    if (cursorAction && client.code) this.cursors.set(client.code, cursorAction.payload);
    this.trackPending(this.actionsHandler.handleActions(actions, this.simulation.actors, client));
  }

  private trackPending(pending: Promise<void>) {
    this.pendingActions.add(pending);
    void pending.then(
      () => this.pendingActions.delete(pending),
      error => {
        this.pendingActions.delete(pending);
        SimulationRoom.logger.error(error);
      },
    );
  }

  /**
   * Handles the WebSocket close event for the simulation room.
   * Removes the client from the room and deletes the associated cursor.
   * If there are no more clients in the room, it schedules the room to be closed after a delay.
   *
   * @param event The WebSocket close event.
   */
  private onClose(event: WebSocket.CloseEvent) {
    SimulationRoom.logger.log(`Client disconnecting from room ${this.room.roomId}`);
    const disconnectingClient = this.clients.get(event.target);
    if (disconnectingClient) {
      this.deferredReleases.delete(disconnectingClient);
      this.cursors.delete(disconnectingClient.code);
      // A held actor must fall back to the table instead of staying suspended.
      if (this.simulation) this.actionsHandler.releaseHeld(disconnectingClient, this.simulation.actors);
    }
    this.clients.delete(event.target);

    this.scheduleClose();
    SimulationRoom.logger.log(`Client disconnected from room ${this.room.roomId}`);
  }

  private scheduleClose() {
    if (this.closing || this.clients.size > 0) return;
    if (this.closeTimeout) clearTimeout(this.closeTimeout);
    this.closeTimeout = setTimeout(() => {
      if (this.clients.size === 0) {
        this.closeRoom().catch(error => SimulationRoom.logger.error(error));
      }
    }, EMPTY_ROOM_PERSIST_DELAY);
  }

  private async drainActions() {
    if (this.pendingActions.size === 0) return;
    let timeout: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        Promise.all(this.pendingActions),
        new Promise<never>((_resolve, reject) => {
          timeout = setTimeout(
            () => reject(new Error('Timed out waiting for pending room actions')),
            ACTION_DRAIN_TIMEOUT,
          );
        }),
      ]);
    } finally {
      clearTimeout(timeout);
    }
  }

  /**
   * Closes the room by clearing intervals, saving room state, stopping and disposing
   * the simulation, and closing the WebSocket server.
   *
   * @returns {Promise<void>} A promise that resolves when the room is closed.
   */
  private async closeRoom() {
    if (this.closing) return;
    this.closing = true;

    try {
      // Finish draws before saving so late asset loads cannot outlive this scene.
      await this.drainActions();
      if (this.failedActors.length) await this.roomsService.saveRoomState(this.room.code, this.checkpoint());
      else await this.roomsService.saveRoomState(this.room.code);
    } catch (error) {
      this.closing = false;
      for (const [client, releases] of this.deferredReleases) {
        this.trackPending(this.actionsHandler.handleActions([...releases.values()], this.simulation.actors, client));
      }
      this.deferredReleases.clear();
      this.scheduleClose();
      throw error;
    }

    this.deferredReleases.clear();
    if (this.tickInterval) clearInterval(this.tickInterval);
    if (this.savingInterval) clearInterval(this.savingInterval);
    if (this.closeTimeout) clearTimeout(this.closeTimeout);
    this.broadcast([{ type: ServerAction.CLOSED, payload: null }]);
    this.simulation.dispose();
    this.wss.close();
  }

  /**
   * Executes an state update tick in the simulation room.
   * If there are no clients connected, the tick is skipped.
   * Retrieves the cursors and actions from the simulation and broadcasts the actions to the clients.
   */
  private tick() {
    if (this.closing || this.clients.size === 0) {
      return;
    }

    this.broadcastUpdates(this.simulation.toState());
  }

  private broadcastUpdates(snapshot: SimulationStateSave) {
    const cursors = Array.from(this.cursors.entries()).reduce((acc, [key, val]) => {
      acc[key] = val;
      return acc;
    }, {});

    const cursorsAction = this.actionBuilder.getCursorsAction(cursors);
    const simActions = this.patchActionAssetURLs(this.actionBuilder.getSimActions(snapshot));

    // A pick of an existing card has no spawn or orientation delta.
    const privateReveals = new Map<symbol, ServerActionMsg[]>();
    const holders = new Map<string, symbol>();
    for (const actor of this.simulation.actors) {
      const owner = actor.holdOwner;
      if (!owner) continue;
      holders.set(actor.guid, owner);
      if (actor.__state.type !== ActorType.CARD || this.revealedHolds.get(actor) === owner) continue;
      this.revealedHolds.set(actor, owner);
      const card = snapshot.actorStates?.find(state => state.guid === actor.guid);
      if (card?.type !== ActorType.CARD || !cardIsFaceDown(card)) continue;
      if (
        simActions.some(
          action => action.type === ServerAction.SPAWN_PICKED_ACTOR && action.payload.state.guid === card.guid,
        )
      )
        continue;
      const reveals = privateReveals.get(owner) ?? [];
      reveals.push(this.actionBuilder.cardReveal(card));
      privateReveals.set(owner, reveals);
    }

    this.clients.forEach((client, ws) => {
      const actions = client.prepareMessage(cursorsAction, simActions, holders);
      const reveals = privateReveals.get(client.connectionId);
      if (reveals) actions.push(...this.patchActionAssetURLs(reveals));

      if (actions.length > 0) {
        SimulationRoom.logger.verbose(`Sending actions to [${client.code}]: ${JSON.stringify(actions)}`);
        Channel.send(ws, actions);
      }
    });
  }

  private checkpoint(snapshot = this.simulation.toState()): SimulationStateSave {
    if (!this.failedActors.length) return snapshot;
    // Keep unavailable assets recoverable without exposing them as live actors.
    return { ...snapshot, actorStates: [...(snapshot.actorStates ?? []), ...this.failedActors] };
  }

  private trackWrite(write: Promise<void>): void {
    this.saving = true;
    this.trackPending(
      write.finally(() => {
        this.saving = false;
      }),
    );
  }

  /**
   * Initializes the saving interval for the simulation room.
   *
   * @returns A NodeJS.Timeout object representing the interval.
   */
  private initSaving(gameId?: number, gameVersion?: number): NodeJS.Timeout {
    SimulationRoom.logger.log('Saving interval started');
    if (gameId && gameVersion) {
      // Resume selects the most recent load or checkpoint by database order.
      this.trackWrite(
        this.roomsService.saveRoomGameLoad(this.room.code, gameId, gameVersion).catch(e => {
          SimulationRoom.logger.error(`Failed to save game load for room ${this.room.roomId}: ${e}`);
        }),
      );
    }
    return setInterval(() => {
      if (this.closing || this.saving) return;
      // Shutdown must wait for this write, but can still make its own final save if it fails.
      this.trackWrite(
        this.saveProgress().catch(error => {
          SimulationRoom.logger.error(error);
        }),
      );
    }, this.room.savingDelay);
  }

  private async saveProgress() {
    if (this.pendingActions.size > 0) {
      // A draw reserves its card before loading. Persist only transforms of
      // known actors until the full composition is safe to checkpoint.
      if (!this.simSave) return;
      const update = this.simulation.toStateUpdate(this.normalizedLoad ?? this.simSave);
      // A replacement may already have reclaimed a saved actor's GUID.
      const survivors = new Set(
        this.simulation.actors.filter(actor => this.savedActors.has(actor)).map(actor => actor.guid),
      );
      update.actorStates = update.actorStates?.filter(actor => survivors.has(actor.guid));
      if (this.normalizedLoad) {
        const checkpoint = Simulation.mergeStateDelta(this.normalizedLoad, update);
        await this.roomsService.saveRoomState(this.room.code, checkpoint);
        this.simSave = checkpoint;
        this.normalizedLoad = undefined;
      } else if (update.actorStates?.length) {
        await this.roomsService.saveRoomProgressUpdate(this.room.code, update);
        this.simSave = Simulation.mergeStateDelta(this.simSave, update);
      }
      return;
    }
    const snapshot = this.checkpoint();
    const actors = this.simulation.actors;
    const identities = new WeakSet(actors);
    const newCard = actors.some(actor => actor.__state.type === ActorType.CARD && !this.savedActors.has(actor));
    if (
      this.normalizedLoad ||
      (this.simSave && (newCard || !isDeepStrictEqual(cardComposition(this.simSave), cardComposition(snapshot))))
    ) {
      await this.roomsService.saveRoomState(this.room.code, snapshot);
    } else {
      const update = this.simulation.toStateUpdate(this.simSave);
      if (update.actorStates?.length) await this.roomsService.saveRoomProgressUpdate(this.room.code, update);
    }
    this.simSave = snapshot;
    this.savedActors = identities;
    this.normalizedLoad = undefined;
  }

  /**
   * Initializes the update interval for the simulation room.
   *
   * @returns A NodeJS.Timeout object representing the interval for the update process.
   */
  private initUpdate(): NodeJS.Timeout {
    SimulationRoom.logger.log('Saving update started');
    return setInterval(() => {
      this.tick();
    }, this.room.stateTickDelay);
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
}
