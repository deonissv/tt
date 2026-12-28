import { CreateBox, Logger, PhysicsMotionType, Vector3 } from '@babylonjs/core';
import { Logger as NestLogger } from '@nestjs/common';
import { ClientAction, ServerAction } from '@tt/actions';
import { ActorType } from '@tt/states';
import { getPhSim } from '../../test/testUtils';
import { ActionHandler } from '../simulation/action-handler';
import { SimulationFactory } from '../simulation/simulation.factory';
import { ServerBase, TileStack } from '../simulation/actors';
import { initHavok } from '../utils';
import { SimulationSession } from './simulation-session';
import type { SimulationSessionRequest } from './simulation-session-protocol';

const TICK_DELAY = 33;
const SAVE_DELAY = 1000;

const ALICE = { userId: 1, username: 'alice', code: 'alice-code', roleId: 0 };

function staticBox(guid: string): ServerBase {
  const box = new ServerBase(
    { type: ActorType.ACTOR, guid, name: guid, model: { meshURL: '' } },
    CreateBox(guid, { size: 1 }),
  );
  box.physicsBody?.setMotionType(PhysicsMotionType.ANIMATED);
  return box;
}

function staticStack(guid: string, size: number): TileStack {
  const stack = new TileStack(
    { type: ActorType.TILE_STACK, guid, name: guid, tileType: 0, faceURL: 'face.png', size },
    CreateBox(guid, { size: 1 }),
  );
  stack.physicsBody?.setMotionType(PhysicsMotionType.ANIMATED);
  return stack;
}

describe('SimulationSession', () => {
  let activeSession: SimulationSession | undefined;

  beforeAll(async () => {
    Logger.LogLevels = 0;
    NestLogger.overrideLogger(false);
    await initHavok();
  });

  afterEach(() => {
    activeSession?.dispose();
    activeSession = undefined;
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  interface Harness {
    session: SimulationSession;
    requests: SimulationSessionRequest[];
    runTicks: (count: number) => void;
    runSaves: (count: number) => void;
  }

  async function buildHarness(): Promise<Harness> {
    vi.useFakeTimers();
    const requests: SimulationSessionRequest[] = [];
    const sim = getPhSim();
    vi.spyOn(SimulationFactory.prototype, 'create').mockResolvedValue(sim);

    const session = new SimulationSession(
      { roomId: 1, code: 'room-h', authorId: 1, savingDelay: SAVE_DELAY, stateTickDelay: TICK_DELAY },
      new SimulationFactory(),
      request => requests.push(request),
    );
    activeSession = session;
    await session.init({
      kind: 'init',
      simSave: {
        actorStates: [
          { type: ActorType.ACTOR, guid: 'box', name: 'box', model: { meshURL: '' } },
          { type: ActorType.TILE_STACK, guid: 'stack', name: 'stack', tileType: 0, faceURL: 'face.png', size: 5 },
        ],
      },
    });

    // Headless meshes can leave Babylon waiting for readiness under fake timers.
    if (sim.engine.activeRenderLoops.length === 0) {
      sim.engine.runRenderLoop(() => sim.scene.render());
    }

    session.dispatch({ kind: 'client-joined', joinId: 1, client: ALICE });

    staticBox('box');
    staticStack('stack', 5);

    vi.advanceTimersByTime(TICK_DELAY);
    requests.length = 0;

    const runTimers = (count: number, step: number) => {
      for (let i = 0; i < count; i++) {
        vi.advanceTimersByTime(step);
      }
    };

    return {
      session,
      requests,
      runTicks: count => runTimers(count, TICK_DELAY),
      runSaves: count => runTimers(count, SAVE_DELAY),
    };
  }

  function sentActions(requests: SimulationSessionRequest[]): (ClientAction | ServerAction)[] {
    return requests.filter(request => request.kind === 'send-to').flatMap(request => request.msgs.map(msg => msg.type));
  }

  function saveUpdates(requests: SimulationSessionRequest[]): SimulationSessionRequest[] {
    return requests.filter(request => request.kind === 'save-progress-update');
  }

  it('skips the state diff while the room is untouched and at rest', async () => {
    const { session, runTicks, requests } = await buildHarness();
    vi.advanceTimersByTime(SAVE_DELAY);
    const snapshot = vi.spyOn(session.simulation!, 'toState');
    const actorSnapshots = session.simulation!.actors.map(actor => vi.spyOn(actor, 'toState'));
    requests.length = 0;

    runTicks(5);
    vi.advanceTimersByTime(SAVE_DELAY * 2);

    expect(sentActions(requests)).toEqual([]);
    expect(saveUpdates(requests)).toEqual([]);
    expect(snapshot).not.toHaveBeenCalled();
    for (const actorSnapshot of actorSnapshots) expect(actorSnapshot).not.toHaveBeenCalled();
  });

  it('snapshots only the changed actor and journals creation and removal', async () => {
    const { session, runTicks, requests } = await buildHarness();
    const stack = session.simulation!.actors.find(actor => actor.guid === 'stack')!;
    const box = session.simulation!.actors.find(actor => actor.guid === 'box')!;
    runTicks(2);
    const boxSnapshot = vi.spyOn(box, 'toState');
    stack.updateState({ guid: 'stack', size: 3 });
    runTicks(1);
    expect(sentActions(requests)).toContain(ServerAction.RERENDER_TILE_STACK);
    expect(boxSnapshot).not.toHaveBeenCalled();

    const spawned = staticBox('spawned');
    runTicks(1);
    expect(sentActions(requests)).toContain(ServerAction.SPAWN_ACTOR);
    requests.length = 0;
    spawned.dispose();
    runTicks(1);
    expect(sentActions(requests)).toEqual([ServerAction.REMOVE_ACTOR]);
  });

  it('diffs actors written through the behavior path and stops once they rest', async () => {
    const { session, runTicks, requests } = await buildHarness();
    const box = session.simulation!.actors.find(actor => actor.guid === 'box')!;

    session.dispatch({
      kind: 'client-message',
      code: ALICE.code,
      actions: [{ type: ClientAction.PICK_ACTOR, payload: 'box' }],
    });
    session.dispatch({
      kind: 'client-message',
      code: ALICE.code,
      actions: [{ type: ClientAction.MOVE_ACTOR, payload: { guid: 'box', position: [2, 3] } }],
    });
    runTicks(3);
    session.dispatch({
      kind: 'client-message',
      code: ALICE.code,
      actions: [{ type: ClientAction.RELEASE_ACTOR, payload: 'box' }],
    });
    runTicks(2);

    expect(sentActions(requests)).toContain(ServerAction.MOVE_ACTOR);

    box.body.setLinearVelocity(Vector3.Zero());
    box.body.setAngularVelocity(Vector3.Zero());

    requests.length = 0;
    runTicks(5);
    expect(sentActions(requests)).toEqual([]);
  });

  it('journals direct state updates through the actor mutation method', async () => {
    const { session, runTicks, requests } = await buildHarness();
    const stack = session.simulation!.actors.find(actor => actor.guid === 'stack') as TileStack;

    runTicks(2);
    expect(sentActions(requests)).not.toContain(ServerAction.RERENDER_TILE_STACK);

    stack.updateState({ guid: 'stack', size: 3 });
    runTicks(2);
    expect(sentActions(requests)).toContain(ServerAction.RERENDER_TILE_STACK);
  });

  it('delivers one final pose after activity stops and skips subsequent idle snapshots', async () => {
    const { session, runTicks, requests } = await buildHarness();
    const sim = session.simulation!;
    sim.engine.stopRenderLoop();
    const box = sim.actors.find(actor => actor.guid === 'box')!;
    vi.spyOn(box, 'isActive').mockReturnValueOnce(true).mockReturnValue(false);
    runTicks(1);
    requests.length = 0;

    box.position.x = 7;
    const snapshot = vi.spyOn(box, 'toState');
    runTicks(3);

    expect(snapshot).toHaveBeenCalledOnce();
    expect(requests).toEqual([
      {
        kind: 'send-to',
        code: ALICE.code,
        msgs: [{ type: ServerAction.MOVE_ACTOR, payload: { guid: 'box', position: [7, 0, 0] } }],
      },
    ]);
  });

  it('coalesces repeated writes into one update with the latest stack size', async () => {
    const { session, runTicks, requests } = await buildHarness();
    const stack = session.simulation!.actors.find(actor => actor.guid === 'stack')!;
    stack.updateState({ guid: stack.guid, size: 4 });
    stack.updateState({ guid: stack.guid, size: 2 });
    runTicks(2);

    expect(requests).toEqual([
      {
        kind: 'send-to',
        code: ALICE.code,
        msgs: [{ type: ServerAction.RERENDER_TILE_STACK, payload: { guid: stack.guid, size: 2 } }],
      },
    ]);
  });

  it('skips the save diff when nothing changed, persists one when it did', async () => {
    const { session, runTicks, runSaves, requests } = await buildHarness();
    const box = session.simulation!.actors.find(actor => actor.guid === 'box')!;

    runSaves(1);
    requests.length = 0;

    runTicks(3);
    runSaves(2);
    expect(saveUpdates(requests)).toEqual([]);

    box.body.setTargetTransform(new Vector3(2, 0, 0), box.absoluteRotationQuaternion);
    runTicks(3);
    box.body.setLinearVelocity(Vector3.Zero());
    box.body.setAngularVelocity(Vector3.Zero());
    runSaves(1);

    expect(saveUpdates(requests).length).toBe(1);
  });

  it('waits for persistence and retains changes made while a save is in flight', async () => {
    const { session, runTicks, runSaves, requests } = await buildHarness();
    const box = session.simulation!.actors.find(actor => actor.guid === 'box')!;
    session.simulation!.engine.stopRenderLoop();
    for (const actor of session.simulation!.actors) vi.spyOn(actor, 'isActive').mockReturnValue(false);
    const moveBox = (x: number) => {
      box.position.x = x;
      session.simulation!.scene.journal.mark(box.guid);
      runTicks(1);
    };
    runSaves(1);
    const baseline = structuredClone(session.simSave);
    moveBox(2);
    runSaves(1);
    expect(saveUpdates(requests)).toHaveLength(1);
    expect(session.simSave).toEqual(baseline);

    moveBox(4);
    runSaves(3);
    expect(saveUpdates(requests)).toHaveLength(1);

    session.dispatch({ kind: 'progress-saved', success: true });
    expect(session.simSave?.actorStates?.find(actor => actor.guid === 'box')?.transformation?.position).toEqual([
      2, 0, 0,
    ]);
    runSaves(1);
    expect(saveUpdates(requests)).toHaveLength(2);
    expect(saveUpdates(requests)[1]).toMatchObject({
      update: { actorStates: [{ guid: 'box', transformation: { position: [4, 0, 0] } }] },
    });
    session.dispatch({ kind: 'progress-saved', success: true });
    requests.length = 0;
    runSaves(2);
    expect(saveUpdates(requests)).toEqual([]);
  });

  it('emits the initial state broadcast and per-join state', async () => {
    vi.useFakeTimers();
    const requests: SimulationSessionRequest[] = [];
    vi.spyOn(SimulationFactory.prototype, 'create').mockResolvedValue(getPhSim());
    const session = new SimulationSession(
      { roomId: 1, code: 'room-h', authorId: 1, savingDelay: SAVE_DELAY, stateTickDelay: TICK_DELAY },
      new SimulationFactory(),
      request => requests.push(request),
    );
    activeSession = session;

    await session.init({ kind: 'init', simSave: { actorStates: [] } });
    expect(requests.filter(request => request.kind === 'state' && request.throughJoinId === 0).length).toBe(1);

    session.dispatch({ kind: 'client-joined', joinId: 1, client: ALICE });
    expect(requests.filter(request => request.kind === 'state' && request.throughJoinId === 1).length).toBe(1);
  });

  describe('shutdown', () => {
    it.each(['close', 'dispose'] as const)('cancels pending initialization on %s', async operation => {
      vi.useFakeTimers();
      const requests: SimulationSessionRequest[] = [];
      const sim = getPhSim();
      const start = vi.spyOn(sim, 'start');
      let finishLoading!: (value: typeof sim) => void;
      vi.spyOn(SimulationFactory.prototype, 'create').mockReturnValue(
        new Promise(resolve => (finishLoading = resolve)),
      );
      const session = new SimulationSession(
        { roomId: 1, code: 'room-h', authorId: 1, savingDelay: SAVE_DELAY, stateTickDelay: TICK_DELAY },
        new SimulationFactory(),
        request => requests.push(request),
      );
      activeSession = session;
      const initialized = session.init({ kind: 'init' });

      if (operation === 'close') {
        session.dispatch({ kind: 'close-room' });
        await vi.advanceTimersByTimeAsync(0);
        expect(requests).toEqual([
          { kind: 'broadcast', msgs: [{ type: ServerAction.CLOSED, payload: null }] },
          { kind: 'close-room' },
        ]);
      } else {
        session.dispose();
      }
      requests.length = 0;
      finishLoading(sim);
      await initialized;
      session.dispatch({ kind: 'resume-room' });

      expect(start).not.toHaveBeenCalled();
      expect(sim.scene.isDisposed).toBe(true);
      expect(sim.engine.isDisposed).toBe(true);
      expect(session.tickInterval).toBeUndefined();
      expect(session.savingInterval).toBeUndefined();
      expect(requests).toEqual([]);
    });

    it('releases the simulation once and ignores commands after disposal', async () => {
      const { session, requests } = await buildHarness();
      const dispose = vi.spyOn(session.simulation!, 'dispose');

      session.dispose();
      session.dispose();
      session.dispatch({ kind: 'client-joined', joinId: 1, client: ALICE });

      expect(dispose).toHaveBeenCalledOnce();
      expect(requests).toEqual([]);
    });

    it('allows shutdown to be retried after a final snapshot fails', async () => {
      const { session, requests } = await buildHarness();
      const simulation = session.simulation;
      if (!simulation) throw new Error('Missing simulation');
      vi.spyOn(simulation, 'toState').mockImplementationOnce(() => {
        throw new Error('Snapshot failed');
      });

      session.dispatch({ kind: 'close-room' });
      await vi.advanceTimersByTimeAsync(0);
      expect(requests).toEqual([{ kind: 'close-failed', message: 'Snapshot failed' }]);
      expect(simulation.scene.isDisposed).toBe(false);

      session.dispatch({ kind: 'resume-room' });
      session.dispatch({ kind: 'close-room' });
      await vi.advanceTimersByTimeAsync(0);
      expect(requests.at(-1)?.kind).toBe('save-final-state');
    });

    it('cancels a pending final snapshot when the session is disposed', async () => {
      const { session, requests } = await buildHarness();
      session.dispatch({ kind: 'close-room' });
      session.dispose();
      await vi.advanceTimersByTimeAsync(0);
      expect(requests).toEqual([]);
    });

    it('asks the room to save before disposing the simulation', async () => {
      const { session, requests } = await buildHarness();
      const sim = session.simulation!;

      session.dispatch({ kind: 'close-room' });
      await vi.advanceTimersByTimeAsync(0);

      const saveIndex = requests.findIndex(request => request.kind === 'save-final-state');
      expect(saveIndex).toBeGreaterThanOrEqual(0);
      const saveRequest = requests[saveIndex];
      if (saveRequest.kind !== 'save-final-state') throw new Error('expected a save-final-state request');
      expect(saveRequest.save.actorStates?.length).toBeGreaterThan(0);
      expect(sim.scene.isDisposed).toBe(false);

      session.dispatch({ kind: 'finalize-close' });

      expect(requests[saveIndex + 1].kind).toBe('broadcast');
      expect(requests[saveIndex + 2].kind).toBe('close-room');
      expect(sim.scene.isDisposed).toBe(true);
      expect(sim.engine.isDisposed).toBe(true);
    });

    it('waits for an in-flight draw before asking the room to save', async () => {
      const { session, requests } = await buildHarness();
      let finishDraw!: () => void;
      vi.spyOn(ActionHandler.prototype, 'handlePickItem').mockReturnValue(
        new Promise<void>(resolve => (finishDraw = resolve)),
      );
      session.dispatch({
        kind: 'client-message',
        code: ALICE.code,
        actions: [{ type: ClientAction.PICK_ITEM, payload: 'bag' }],
      });

      session.dispatch({ kind: 'close-room' });
      await vi.advanceTimersByTimeAsync(0);
      expect(requests.filter(request => request.kind === 'save-final-state').length).toBe(0);

      finishDraw();
      await vi.advanceTimersByTimeAsync(0);

      expect(requests.filter(request => request.kind === 'save-final-state').length).toBe(1);
    });

    it('emits close-failed when the drain deadline passes and allows a later retry', async () => {
      const { session, requests } = await buildHarness();
      let finishDraw!: () => void;
      vi.spyOn(ActionHandler.prototype, 'handlePickItem').mockReturnValue(
        new Promise<void>(resolve => (finishDraw = resolve)),
      );
      session.dispatch({
        kind: 'client-message',
        code: ALICE.code,
        actions: [{ type: ClientAction.PICK_ITEM, payload: 'bag' }],
      });

      session.dispatch({ kind: 'close-room' });
      await vi.advanceTimersByTimeAsync(30 * 1000);
      expect(requests.filter(request => request.kind === 'save-final-state').length).toBe(0);
      expect(requests.filter(request => request.kind === 'close-failed').length).toBe(1);
      expect(session.simulation!.scene.isDisposed).toBe(false);

      finishDraw();
      await vi.advanceTimersByTimeAsync(0);
      requests.length = 0;

      session.dispatch({ kind: 'resume-room' });
      session.dispatch({ kind: 'close-room' });
      await vi.advanceTimersByTimeAsync(0);
      expect(requests.filter(request => request.kind === 'save-final-state').length).toBe(1);
    });
  });
});
