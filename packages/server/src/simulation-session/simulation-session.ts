import { Logger } from '@nestjs/common';
import type { ClientActionMsg, CursorsPld, DownloadProgressPld, MsgMap, ServerActionMsg } from '@tt/actions';
import { ClientAction, ServerAction } from '@tt/actions';
import type { SimulationStateSave, UnknownActorState } from '@tt/states';

import { ActionBuilder } from '../rooms/action-builder';
import { Client } from '../rooms/client';
import { ActionHandler } from '../simulation/action-handler';
import type { Simulation } from '../simulation/simulation';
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

export class SimulationSession implements SimulationSessionHandle {
  static readonly logger = new Logger('SimulationSession');

  simulation: Simulation | undefined;
  readonly clients = new Map<string, Client>();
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
  private pendingProgressSave: SimulationStateSave | undefined;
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
    this.actionBuilder.prevSimState = structuredClone(this.simulation.toState());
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
        return this.clientLeft(command.code);
      case 'client-message':
        return this.clientMessage(command.code, command.actions);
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
    if (!this.clients.has(client.code)) this.clients.set(client.code, new Client(client));
    this.emitState();
  }

  private clientLeft(code: string): void {
    SimulationSession.logger.log(`Client disconnecting from simulation ${this.config.code}`);
    const client = this.clients.get(code);
    if (client) {
      this.cursors.delete(code);
      if (this.simulation) this.actionHandler.releaseHeld(client, this.simulation.actors);
    }
    this.clients.delete(code);
  }

  private clientMessage(code: string, actions: ClientActionMsg[]): void {
    if (this.closing) return;
    const client = this.clients.get(code);
    if (!client) return;

    const cursorAction = actions.find(action => action.type === ClientAction.CURSOR);
    if (cursorAction) {
      this.cursors.set(code, cursorAction.payload);
    }

    if (!this.simulation) return;
    const pending = this.actionHandler.handleActions(actions, this.simulation.actors, client);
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
      const save = this.simulation.toState();
      if (this.unavailableActors.length) {
        save.actorStates = [...(save.actorStates ?? []), ...this.unavailableActors];
      }
      this.onRequest?.({ kind: 'save-final-state', save });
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
    this.onRequest?.({
      kind: 'state',
      throughJoinId: this.lastJoinId,
      state: this.simulation.toState(),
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
    if (!cursorsAction && simActions.length === 0) {
      return;
    }

    for (const client of this.clients.values()) {
      const actions = client.prepareMessage(cursorsAction, simActions);
      if (actions.length === 0) continue;
      SimulationSession.logger.verbose(`Sending actions to [${client.code}]: ${JSON.stringify(actions)}`);
      this.onRequest?.({ kind: 'send-to', code: client.code, msgs: actions });
    }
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
    if (!this.pendingProgressSave) return;
    if (success) {
      this.simSave = this.pendingProgressSave;
    } else {
      this.changedSinceSave = true;
    }
    this.pendingProgressSave = undefined;
  }

  private save(): void {
    const simulation = this.simulation;
    if (!simulation || this.pendingProgressSave) return;

    const hasChanges =
      this.changedSinceSave || simulation.scene.journal.size > 0 || simulation.actors.some(actor => actor.isActive());
    if (!hasChanges) return;

    const snapshot = simulation.toState();
    const update = simulation.toStateUpdate(this.simSave);
    this.changedSinceSave = false;
    if (!update.actorStates?.length) {
      this.simSave = snapshot;
      return;
    }

    SimulationSession.logger.log(`Saving room ${this.config.code} update ${JSON.stringify(update)}`);
    this.pendingProgressSave = snapshot;
    this.onRequest?.({ kind: 'save-progress-update', update });
  }
}
