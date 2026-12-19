import { Logger } from '@nestjs/common';
import type { ClientActionMsg, CursorsPld, DownloadProgressPld, ServerActionMsg } from '@tt/actions';
import { ClientAction, ServerAction } from '@tt/actions';
import type { SimulationStateSave, UnknownActorState } from '@tt/states';

import type { Simulation } from '../../simulation/simulation';
import { ActionHandler } from '../../simulation/action-handler';
import type { SimulationFactory } from '../../simulation/simulation.factory';
import { ActionBuilder } from '../action-builder';
import { Client } from '../client';
import type { SimRoomClientData, SimRoomConfig, SimRoomRequest } from './sim-room-protocol';

/** Shutdown waits at most this long for in-flight draws before giving up. */
const ACTION_DRAIN_TIMEOUT = 30 * 1000;

/**
 * Headless sim-room loop: simulation, action handling, sync tick, and
 * persistence cadence for one room. Knows nothing about sockets, Prisma, or
 * NestJS — every effect on the outside world is a serializable
 * {@link SimRoomRequest} handed to `emit`, and every input is a serializable
 * {@link SimRoomCommand} (constraint C7). Runs inside a worker thread in
 * production and in-process under tests.
 */
export class SimRoomHost {
  static readonly logger = new Logger('SimRoomHost');

  simulation: Simulation | undefined;
  cursors = new Map<string, CursorsPld[keyof CursorsPld]>();
  downloadProgress: DownloadProgressPld;
  simSave: SimulationStateSave | undefined;

  savingInterval: NodeJS.Timeout | undefined;
  tickInterval: NodeJS.Timeout | undefined;

  /** Missing assets must survive a save without appearing in live client state. */
  private readonly unavailableActors: UnknownActorState[] = [];

  private readonly actionBuilder = new ActionBuilder();
  private readonly actionsHandler = new ActionHandler();
  readonly clients = new Map<string, Client>();

  /** In-flight client actions (draws with pending asset loads). */
  private readonly pendingActions = new Set<Promise<void>>();

  /** GUIDs active last tick — keeps one trailing update after physics rest. */
  private lastActiveGuids = new Set<string>();
  private changedSinceSave = false;
  private pendingSave: SimulationStateSave | undefined;
  private closing = false;
  private disposed = false;

  constructor(
    readonly config: SimRoomConfig,
    private readonly simulationFactory: SimulationFactory,
    private readonly emit: (request: SimRoomRequest) => void,
  ) {
    this.downloadProgress = {
      total: 0,
      loaded: 0,
      succeeded: 0,
      failed: 0,
    };
  }

  async init(simSave?: SimulationStateSave, gameId?: number, gameVersion?: number): Promise<void> {
    if (this.closing || this.disposed) return;
    const code = this.config.code;
    SimRoomHost.logger.log(`Simulation ${code} initializing...`);
    this.downloadProgress.total = simSave?.actorStates?.length ?? 0;
    const simulation = await this.simulationFactory.create(
      simSave ?? {},
      () => {
        if (this.closing || this.disposed) return;
        this.downloadProgress.loaded++;
        this.emit({
          kind: 'broadcast',
          msgs: [
            {
              type: ServerAction.DOWNLOAD_PROGRESS,
              payload: { ...this.downloadProgress },
            },
          ],
        });
      },
      _actorState => {
        this.downloadProgress.succeeded++;
      },
      actorState => {
        this.unavailableActors.push(actorState);
        this.downloadProgress.failed++;
      },
    );
    // Asset loading cannot be aborted; release a late result without starting it.
    if (this.closing || this.disposed) {
      simulation.dispose();
      return;
    }
    // A draw must not reuse a GUID that will reappear in the final save.
    for (const actor of this.unavailableActors) simulation.scene.reserveGUID(actor.guid);
    this.simulation = simulation;
    SimRoomHost.logger.log(`Room ${code} starting`);
    this.simulation.start();
    SimRoomHost.logger.log(`Room ${code} started.`);

    this.actionBuilder.sim = this.simulation;
    this.actionBuilder.prevSimState = structuredClone(this.simulation.toState());
    this.changedSinceSave = true;

    this.emitState(null);

    if (gameId && gameVersion) {
      this.emit({ kind: 'save-game-load', gameId, gameVersion });
    }

    this.startTimers();

    // Resolves the bridge's init promise; must come after the room loop runs.
    this.emit({ kind: 'initialized' });
    SimRoomHost.logger.log(`Simulation ${code} initialized.`);
  }

  clientJoined(client: SimRoomClientData, stateServed = false): void {
    if (!this.clients.has(client.code)) this.clients.set(client.code, new Client(client));
    if (!stateServed) this.emitState(client.code);
  }

  clientLeft(code: string): void {
    SimRoomHost.logger.log(`Client disconnecting from simulation ${this.config.code}`);
    const client = this.clients.get(code);
    if (client) {
      this.cursors.delete(code);
      // A held actor must fall back to the table instead of staying suspended.
      if (this.simulation) this.actionsHandler.releaseHeld(client, this.simulation.actors);
    }
    this.clients.delete(code);
  }

  clientMessage(code: string, actions: ClientActionMsg[]): void {
    if (this.closing) return;
    const client = this.clients.get(code);
    if (!client) return;

    const cursorAction = actions.find(action => action.type === ClientAction.CURSOR);
    if (cursorAction) {
      this.cursors.set(code, cursorAction.payload);
    }

    if (!this.simulation) return;
    const pending = this.actionsHandler.handleActions(actions, this.simulation.actors, client);
    this.pendingActions.add(pending);
    void pending.then(
      () => this.pendingActions.delete(pending),
      error => {
        this.pendingActions.delete(pending);
        SimRoomHost.logger.error(error);
      },
    );
  }

  /**
   * Begins shutdown: stops the room loops, waits for in-flight draws, then
   * asks the room to persist the final state. The room answers with
   * `finalize-close` once the save is durable (or `close-failed` to make the
   * room retry later) — sockets and the simulation outlive this call.
   */
  closeRoom(): void {
    if (this.closing || this.disposed) return;
    this.closing = true;
    this.stopTimers();

    void this.drainActions().then(
      () => {
        if (!this.simulation) {
          this.finalizeClose();
          return;
        }
        const save = this.simulation.toState();
        if (this.unavailableActors.length) {
          save.actorStates = [...(save.actorStates ?? []), ...this.unavailableActors];
        }
        this.emit({ kind: 'save-final-state', save });
      },
      error => {
        SimRoomHost.logger.error(`Room ${this.config.code} shutdown drain failed: ${error}`);
        this.emit({ kind: 'close-failed', message: (error as Error)?.message ?? String(error) });
      },
    );
  }

  /** Reopens the loop after shutdown or persistence failed. */
  resumeRoom(): void {
    if (this.disposed || !this.closing || !this.simulation) return;
    this.closing = false;
    this.startTimers();
  }

  private startTimers(): void {
    this.savingInterval ??= setInterval(() => this.save(), this.config.savingDelay);
    this.tickInterval ??= setInterval(() => this.tick(), this.config.stateTickDelay);
  }

  /**
   * Completes shutdown after the room persisted the final save: releases the
   * scene, physics world and engine, then asks the room to close its sockets.
   */
  finalizeClose(): void {
    if (this.disposed) return;
    this.dispose();
    this.emit({
      kind: 'broadcast',
      msgs: [
        {
          type: ServerAction.CLOSED,
          payload: null,
        },
      ],
    });
    this.simulation?.dispose();
    this.emit({ kind: 'close-room' });
  }

  /** Stops the room loop permanently, including any pending initialization. */
  dispose(): void {
    this.disposed = true;
    this.stopTimers();
  }

  private stopTimers(): void {
    if (this.tickInterval) clearInterval(this.tickInterval);
    if (this.savingInterval) clearInterval(this.savingInterval);
    this.tickInterval = undefined;
    this.savingInterval = undefined;
  }

  /**
   * Waits for in-flight client actions, bounded by a shutdown deadline so a
   * stuck asset load cannot wedge the room shut forever.
   */
  private async drainActions(): Promise<void> {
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

  private emitState(target: string | null): void {
    if (!this.simulation) return;
    SimRoomHost.logger.log(`Emitting state target=${target ?? 'all'}`);
    this.emit({
      kind: 'state',
      target,
      state: this.simulation.toState(),
      progress: { ...this.downloadProgress },
    });
  }

  /**
   * Runs one state-update tick. Cursor flow is unconditional; sim actions are
   * only computed for changed candidates (container journal + physics
   * activity), skipping the full-state diff when the room is at rest.
   */
  private tick(): void {
    const simActions = this.computeSimActions();
    if (this.clients.size === 0) return;
    const cursorsAction = this.actionBuilder.getCursorsAction(Object.fromEntries(this.cursors));
    if (!cursorsAction && simActions.length === 0) {
      return;
    }

    this.clients.forEach(client => {
      const actions = client.prepareMessage(cursorsAction, simActions);
      if (actions.length > 0) {
        SimRoomHost.logger.verbose(`Sending actions to [${client.code}]: ${JSON.stringify(actions)}`);
        this.emit({ kind: 'send-to', code: client.code, msgs: actions });
      }
    });
  }

  /**
   * Runs one state-update diff. Candidates are GUIDs written by behaviors
   * since last tick (container journal), bodies still active, and bodies
   * active last tick (one trailing update after rest). The builder retains
   * the last delivered pose so sub-threshold movement accumulates.
   */
  private computeSimActions(): ServerActionMsg[] {
    if (!this.simulation) return [];

    const candidates = new Set(this.simulation.scene.journal.drain());
    const active = new Set<string>();
    for (const actor of this.simulation.actors) {
      if (!actor.isActive()) continue;
      active.add(actor.guid);
      candidates.add(actor.guid);
    }
    for (const guid of this.lastActiveGuids) candidates.add(guid);
    this.lastActiveGuids = active;
    if (candidates.size === 0) return [];
    this.changedSinceSave = true;
    return this.actionBuilder.getSimActions(this.simulation.toState(candidates), candidates);
  }

  /** Advances the durable baseline, or marks a failed save for retry. */
  progressSaved(success: boolean): void {
    if (!this.pendingSave) return;
    if (success) {
      this.simSave = this.pendingSave;
    } else {
      this.changedSinceSave = true;
    }
    this.pendingSave = undefined;
  }

  /**
   * Persists one progress update when anything changed since the last save.
   * Skipping the diff entirely on unchanged rooms keeps outputs identical to
   * an always-diffing loop while avoiding per-second serialization work.
   */
  private save(): void {
    if (!this.simulation || !this.changedSinceSave || this.pendingSave) {
      return;
    }

    const simSave = this.simulation.toState();
    const simUpdate = this.simulation.toStateUpdate(this.simSave);
    this.changedSinceSave = false;
    if (simUpdate.actorStates?.length) {
      SimRoomHost.logger.log(`Saving room ${this.config.code} update ${JSON.stringify(simUpdate)}`);
      this.pendingSave = simSave;
      this.emit({ kind: 'save-progress-update', update: simUpdate });
      return;
    }
    this.simSave = simSave;
  }
}
