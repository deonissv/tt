import { isDeepStrictEqual } from 'node:util';
import { Logger } from '@nestjs/common';
import type { ClientActionMsg, CursorsPld, DownloadProgressPld, MsgMap, ServerActionMsg } from '@tt/actions';
import { ClientAction, ServerAction } from '@tt/actions';
import { can, Capability } from '@tt/rules';
import { ActorType, type SimulationStateSave, type SimulationStateUpdate, type UnknownActorState } from '@tt/states';

import { ActionBuilder } from '../rooms/action-builder';
import { redactCardFace } from '../rooms/card-visibility';
import { Client } from '../rooms/client';
import { ActionHandler } from '../simulation/action-handler';
import { facePointsDown } from '../simulation/card-orientation';
import { Simulation } from '../simulation/simulation';
import type { SimulationFactory } from '../simulation/simulation.factory';
import type { SimulationSessionHandle } from './simulation-session-handle';
import type {
  SimulationSessionAction,
  SimulationSessionClientData,
  SimulationSessionConfig,
  SimulationSessionInit,
  SimulationSessionRequest,
} from './simulation-session-protocol';

const ACTION_DRAIN_TIMEOUT_MS = 30 * 1000;

function cardComposition(state: SimulationStateSave) {
  return (state.actorStates ?? [])
    .filter(actor => can(actor, Capability.CardFaces))
    .sort((a, b) => a.guid.localeCompare(b.guid))
    .map(actor => (actor.type === ActorType.DECK ? [actor.guid, actor.cards] : [actor.guid, actor.faceAspectRatio]));
}

type ActorIdentities = WeakSet<Simulation['actors'][number]>;

export class SimulationSession implements SimulationSessionHandle {
  static readonly logger = new Logger('SimulationSession');

  simulation: Simulation | undefined;
  /** One client per connection. Tabs of the same player share a code, but not their holds. */
  readonly clients = new Map<number, Client>();
  cursors = new Map<string, CursorsPld[keyof CursorsPld]>();
  downloadProgress: DownloadProgressPld = { total: 0, loaded: 0, succeeded: 0, failed: 0 };
  simSave: SimulationStateSave | undefined;

  savingInterval: NodeJS.Timeout | undefined;
  tickInterval: NodeJS.Timeout | undefined;

  private readonly unavailableActors: UnknownActorState[] = [];

  private readonly actionBuilder = new ActionBuilder();
  private readonly actionHandler = new ActionHandler();

  private readonly pendingActions = new Set<Promise<void>>();

  private activeGuidsLastTick = new Set<string>();
  private changedSinceSave = false;
  private pendingSave: { state: SimulationStateSave; actors?: ActorIdentities } | undefined;
  private normalizedLoad: SimulationStateSave | undefined;
  private savedActors: ActorIdentities = new WeakSet();
  private readonly revealedHolds = new WeakMap<object, symbol>();
  private readonly deferredReleases = new Map<Client, Map<string, ClientActionMsg>>();
  private lastJoinId = 0;
  private closing = false;
  private disposed = false;

  constructor(
    readonly config: SimulationSessionConfig,
    private readonly simulationFactory: SimulationFactory,
    public onRequest: ((request: SimulationSessionRequest) => void) | undefined = undefined,
  ) {}

  async init({ simSave, gameId, gameVersion }: SimulationSessionInit): Promise<void> {
    if (this.closing || this.disposed) return;
    const code = this.config.code;
    SimulationSession.logger.log(`Simulation ${code} initializing...`);
    this.downloadProgress.total = simSave?.actorStates?.length ?? 0;
    const simulation = await this.simulationFactory.create(
      simSave ?? {},
      () => this.reportDownloadProgress(),
      () => {
        this.downloadProgress.succeeded++;
      },
      actorState => {
        this.unavailableActors.push(actorState);
        this.downloadProgress.failed++;
      },
    );
    if (this.closing || this.disposed) {
      simulation.dispose();
      return;
    }
    for (const actor of this.unavailableActors) simulation.scene.reserveGUID(actor.guid);
    this.simulation = simulation;
    SimulationSession.logger.log(`Room ${code} starting`);
    this.simulation.start();
    SimulationSession.logger.log(`Room ${code} started.`);

    this.actionBuilder.sim = this.simulation;
    const snapshot = this.simulation.toState();
    this.simSave = simSave ?? snapshot;
    // Keep an atomic pre-draw snapshot if loading changed the saved composition.
    const normalized = this.checkpoint(snapshot);
    const savedGuids = (this.simSave.actorStates ?? []).map(actor => actor.guid);
    const remapped = new Set(savedGuids).size !== savedGuids.length;
    if (remapped || !isDeepStrictEqual(cardComposition(this.simSave), cardComposition(normalized))) {
      this.normalizedLoad = normalized;
    }
    this.savedActors = new WeakSet(this.simulation.actors);
    this.actionBuilder.resetBaseline(snapshot);
    this.changedSinceSave = true;

    this.emitState();

    if (gameId && gameVersion) {
      this.onRequest?.({ kind: 'save-game-load', gameId, gameVersion });
    }

    this.startTimers();

    this.onRequest?.({ kind: 'initialized' });
    SimulationSession.logger.log(`Simulation ${code} initialized.`);
  }

  private reportDownloadProgress(): void {
    if (this.closing || this.disposed) return;
    this.downloadProgress.loaded++;
    this.onRequest?.({
      kind: 'broadcast',
      msgs: [{ type: ServerAction.DOWNLOAD_PROGRESS, payload: { ...this.downloadProgress } }],
    });
  }

  dispatch(command: SimulationSessionAction): void {
    if (this.disposed) return;
    switch (command.kind) {
      case 'client-joined':
        return this.clientJoined(command.client, command.joinId);
      case 'client-left':
        return this.clientLeft(command.joinId);
      case 'client-message':
        return this.clientMessage(command.joinId, command.actions);
      case 'progress-saved':
        return this.progressSaved(command.success);
      case 'close-room':
        void this.closeRoom();
        return;
      case 'resume-room':
        return this.resumeRoom();
      case 'finalize-close':
        return this.finalizeClose();
      default:
        return command satisfies never;
    }
  }

  private clientJoined(client: SimulationSessionClientData, joinId: number): void {
    if (this.simulation) this.sendUpdates(this.collectActorUpdates(), null);
    this.actionBuilder.prevCursors = null;
    this.lastJoinId = joinId;
    this.clients.set(joinId, new Client(client));
    this.emitState();
  }

  private clientLeft(joinId: number): void {
    SimulationSession.logger.log(`Client disconnecting from simulation ${this.config.code}`);
    const client = this.clients.get(joinId);
    if (!client) return;
    this.clients.delete(joinId);
    this.deferredReleases.delete(client);
    if (![...this.clients.values()].some(other => other.code === client.code)) this.cursors.delete(client.code);
    if (this.simulation) this.actionHandler.releaseHeld(client, this.simulation.actors);
  }

  private clientMessage(joinId: number, actions: ClientActionMsg[]): void {
    const client = this.clients.get(joinId);
    if (!client) return;
    if (this.closing) return this.deferReleases(client, actions);

    const cursorAction = actions.find(action => action.type === ClientAction.CURSOR);
    if (cursorAction) {
      this.cursors.set(client.code, cursorAction.payload);
    }

    if (!this.simulation) return;
    this.trackPending(this.actionHandler.handleActions(actions, this.simulation.actors, client));
  }

  // A client will not repeat pointer-up if the room fails to close.
  private deferReleases(client: Client, actions: ClientActionMsg[]): void {
    for (const action of actions) {
      if (action.type !== ClientAction.RELEASE_ACTOR) continue;
      const guid = action.payload;
      if (!this.simulation?.actors.some(actor => actor.guid === guid || actor.heldFromGuid === guid)) continue;
      const releases = this.deferredReleases.get(client) ?? new Map<string, ClientActionMsg>();
      // Movement is frozen during shutdown. Never merge at a stale drop position.
      releases.set(guid, { ...action, cancel: true });
      this.deferredReleases.set(client, releases);
    }
  }

  private trackPending(pending: Promise<void>): void {
    this.pendingActions.add(pending);
    void pending.then(
      () => this.pendingActions.delete(pending),
      error => {
        this.pendingActions.delete(pending);
        SimulationSession.logger.error(error);
      },
    );
  }

  private async closeRoom(): Promise<void> {
    if (this.closing || this.disposed) return;
    this.closing = true;
    this.stopTimers();

    try {
      await this.drainActions();
      if (this.disposed) return;
      if (!this.simulation) {
        this.finalizeClose();
        return;
      }
      this.onRequest?.({ kind: 'save-final-state', save: this.checkpoint(this.simulation.toState()) });
    } catch (error) {
      if (this.disposed) return;
      const message = error instanceof Error ? error.message : String(error);
      SimulationSession.logger.error(`Room ${this.config.code} shutdown failed: ${message}`);
      this.onRequest?.({ kind: 'close-failed', message });
    }
  }

  private resumeRoom(): void {
    if (this.disposed || !this.closing || !this.simulation) return;
    this.closing = false;
    for (const [client, releases] of this.deferredReleases) {
      this.trackPending(this.actionHandler.handleActions([...releases.values()], this.simulation.actors, client));
    }
    this.deferredReleases.clear();
    this.startTimers();
  }

  private startTimers(): void {
    this.savingInterval ??= setInterval(() => this.save(), this.config.savingDelay);
    this.tickInterval ??= setInterval(() => this.tick(), this.config.stateTickDelay);
  }

  private finalizeClose(): void {
    if (this.disposed) return;
    this.dispose();
    this.onRequest?.({
      kind: 'broadcast',
      msgs: [{ type: ServerAction.CLOSED, payload: null }],
    });
    this.onRequest?.({ kind: 'close-room' });
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.stopTimers();
    this.simulation?.dispose();
  }

  private stopTimers(): void {
    if (this.tickInterval) clearInterval(this.tickInterval);
    if (this.savingInterval) clearInterval(this.savingInterval);
    this.tickInterval = undefined;
    this.savingInterval = undefined;
  }

  private async drainActions(): Promise<void> {
    if (this.pendingActions.size === 0) return;
    let timeout: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        Promise.all(this.pendingActions),
        new Promise<never>((_resolve, reject) => {
          timeout = setTimeout(
            () => reject(new Error('Timed out waiting for pending room actions')),
            ACTION_DRAIN_TIMEOUT_MS,
          );
        }),
      ]);
    } finally {
      clearTimeout(timeout);
    }
  }

  private emitState(): void {
    if (!this.simulation) return;
    const state = this.simulation.toState();
    this.onRequest?.({
      kind: 'state',
      throughJoinId: this.lastJoinId,
      state: { ...state, actorStates: state.actorStates?.map(actor => redactCardFace(actor)) },
      progress: { ...this.downloadProgress },
    });
  }

  private tick(): void {
    const simActions = this.collectActorUpdates();
    if (this.clients.size === 0) return;
    const cursorsAction = this.actionBuilder.getCursorsAction(Object.fromEntries(this.cursors));
    this.sendUpdates(simActions, cursorsAction);
  }

  private sendUpdates(simActions: ServerActionMsg[], cursorsAction: MsgMap[ServerAction.CURSORS] | null): void {
    const { holders, reveals } = this.collectHolds(simActions);
    if (!cursorsAction && simActions.length === 0 && reveals.size === 0) {
      return;
    }

    for (const [joinId, client] of this.clients) {
      const actions = client.prepareMessage(cursorsAction, simActions, holders);
      actions.push(...(reveals.get(client.connectionId) ?? []));
      if (actions.length === 0) continue;
      SimulationSession.logger.verbose(`Sending actions to [${client.code}]: ${JSON.stringify(actions)}`);
      this.onRequest?.({ kind: 'send-to', joinId, msgs: actions });
    }
  }

  // A pick of an existing card has no spawn or orientation delta, so its holder needs a private reveal.
  private collectHolds(simActions: ServerActionMsg[]) {
    const holders = new Map<string, symbol>();
    const reveals = new Map<symbol, ServerActionMsg[]>();
    for (const actor of this.simulation?.actors ?? []) {
      const owner = actor.holdOwner;
      if (!owner) continue;
      holders.set(actor.guid, owner);
      if (this.revealedHolds.get(actor) === owner) continue;
      this.revealedHolds.set(actor, owner);
      const state = actor.toState() as UnknownActorState;
      if (!can(state, Capability.HeldReveal) || !facePointsDown(state)) continue;
      const spawned = simActions.some(
        action => action.type === ServerAction.SPAWN_PICKED_ACTOR && action.payload.state.guid === actor.guid,
      );
      if (!spawned) reveals.set(owner, [...(reveals.get(owner) ?? []), this.actionBuilder.cardReveal(state)]);
    }
    return { holders, reveals };
  }

  private checkpoint(snapshot: SimulationStateSave): SimulationStateSave {
    if (!this.unavailableActors.length) return snapshot;
    // Keep unavailable assets recoverable without exposing them as live actors.
    return { ...snapshot, actorStates: [...(snapshot.actorStates ?? []), ...this.unavailableActors] };
  }

  private collectActorUpdates(): ServerActionMsg[] {
    if (!this.simulation) return [];

    const candidates = new Set(this.simulation.scene.journal.drain());
    const active = new Set<string>();
    for (const actor of this.simulation.actors) {
      if (!actor.isActive()) continue;
      active.add(actor.guid);
      candidates.add(actor.guid);
    }
    // A body can move on the step that puts it to sleep. Send its final pose.
    for (const guid of this.activeGuidsLastTick) candidates.add(guid);
    this.activeGuidsLastTick = active;
    if (candidates.size === 0) return [];
    this.changedSinceSave = true;
    return this.actionBuilder.getSimActions(this.simulation.toState(candidates), candidates);
  }

  private progressSaved(success: boolean): void {
    const pending = this.pendingSave;
    if (!pending) return;
    this.pendingSave = undefined;
    if (!success) {
      this.changedSinceSave = true;
      return;
    }
    this.simSave = pending.state;
    this.savedActors = pending.actors ?? this.savedActors;
    this.normalizedLoad = undefined;
  }

  private save(): void {
    const simulation = this.simulation;
    if (!simulation || this.pendingSave) return;

    const hasChanges =
      this.changedSinceSave || simulation.scene.journal.size > 0 || simulation.actors.some(actor => actor.isActive());
    if (!hasChanges) return;
    if (this.pendingActions.size > 0) return this.saveKnownActors(simulation);

    const state = this.checkpoint(simulation.toState());
    const actors = new WeakSet(simulation.actors);
    const newCard = simulation.actors.some(actor => actor.hasCardFaces && !this.savedActors.has(actor));
    this.changedSinceSave = false;
    if (
      this.normalizedLoad ||
      newCard ||
      !isDeepStrictEqual(cardComposition(this.simSave ?? {}), cardComposition(state))
    ) {
      return this.requestCheckpoint(state, actors);
    }
    const update = simulation.toStateUpdate(this.simSave);
    if (!update.actorStates?.length) {
      this.simSave = state;
      this.savedActors = actors;
      return;
    }
    this.requestUpdate(update, state, actors);
  }

  // A draw reserves its card before loading. Persist only transforms of
  // known actors until the full composition is safe to checkpoint.
  private saveKnownActors(simulation: Simulation): void {
    const base = this.normalizedLoad ?? this.simSave;
    if (!base) return;
    // The drawn card still has to be saved once it has loaded.
    this.changedSinceSave = true;
    const update = simulation.toStateUpdate(base);
    // A replacement may already have reclaimed a saved actor's GUID.
    const survivors = new Set(simulation.actors.filter(actor => this.savedActors.has(actor)).map(actor => actor.guid));
    update.actorStates = update.actorStates?.filter(actor => survivors.has(actor.guid));
    const state = Simulation.mergeStateDelta(base, update);
    if (this.normalizedLoad) this.requestCheckpoint(state);
    else if (update.actorStates?.length) this.requestUpdate(update, state);
  }

  private requestCheckpoint(state: SimulationStateSave, actors?: ActorIdentities): void {
    this.pendingSave = { state, actors };
    this.onRequest?.({ kind: 'save-checkpoint', save: state });
  }

  private requestUpdate(update: SimulationStateUpdate, state: SimulationStateSave, actors?: ActorIdentities): void {
    SimulationSession.logger.log(`Saving room ${this.config.code} update ${JSON.stringify(update)}`);
    this.pendingSave = { state, actors };
    this.onRequest?.({ kind: 'save-progress-update', update });
  }
}
