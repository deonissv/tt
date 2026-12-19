import { CreateBox, Logger, PhysicsMotionType, Vector3 } from '@babylonjs/core';
import { Logger as NestLogger } from '@nestjs/common';
import { ClientAction, ServerAction } from '@tt/actions';
import { ActorType } from '@tt/states';
import { getPhSim } from '../../../test/testUtils';
import { ActionHandler } from '../../simulation/action-handler';
import { SimulationFactory } from '../../simulation/simulation.factory';
import { ServerBase, TileStack } from '../../simulation/actors';
import { initHavok } from '../../utils';
import { SimRoomHost } from './sim-room-host';
import type { SimRoomRequest } from './sim-room-protocol';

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

describe('SimRoomHost', () => {
  let activeHost: SimRoomHost | undefined;

  beforeAll(async () => {
    Logger.LogLevels = 0;
    NestLogger.overrideLogger(false);
    await initHavok();
  });

  afterEach(() => {
    activeHost?.dispose();
    activeHost = undefined;
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  interface Harness {
    host: SimRoomHost;
    requests: SimRoomRequest[];
    runTicks: (count: number) => void;
    runSaves: (count: number) => void;
  }

  /**
   * Boots a host over a real physics sim holding a never-falling box and a
   * tile stack, one connected client, and requests collected in an array.
   * Seeds the sync baseline with one tick so later diffs behave like a warm
   * room.
   */
  async function buildHarness(): Promise<Harness> {
    vi.useFakeTimers();
    const requests: SimRoomRequest[] = [];
    const sim = getPhSim();
    vi.spyOn(SimulationFactory.prototype, 'create').mockResolvedValue(sim);

    const host = new SimRoomHost(
      { roomId: 1, code: 'room-h', authorId: 1, savingDelay: SAVE_DELAY, stateTickDelay: TICK_DELAY },
      new SimulationFactory(),
      request => requests.push(request),
    );
    activeHost = host;
    await host.init({
      actorStates: [
        { type: ActorType.ACTOR, guid: 'box', name: 'box', model: { meshURL: '' } },
        { type: ActorType.TILE_STACK, guid: 'stack', name: 'stack', tileType: 0, faceURL: 'face.png', size: 5 },
      ],
    });

    // Babylon ≥7.54 never reports headless meshes ready, so SimulationBase.start
    // stays gated behind executeWhenReady and physics would never step. Run the
    // loop directly so the harness steps deterministically under fake timers.
    if (sim.engine.activeRenderLoops.length === 0) {
      sim.engine.runRenderLoop(() => sim.scene.render());
    }

    host.clientJoined(ALICE);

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
      host,
      requests,
      runTicks: count => runTimers(count, TICK_DELAY),
      runSaves: count => runTimers(count, SAVE_DELAY),
    };
  }

  function sentActions(requests: SimRoomRequest[]): (ClientAction | ServerAction)[] {
    return requests.filter(request => request.kind === 'send-to').flatMap(request => request.msgs.map(msg => msg.type));
  }

  function saveUpdates(requests: SimRoomRequest[]): SimRoomRequest[] {
    return requests.filter(request => request.kind === 'save-progress-update');
  }

  it('skips the state diff while the room is untouched and at rest', async () => {
    const { host, runTicks, requests } = await buildHarness();
    // Consume the trailing activity tick and initial periodic save.
    vi.advanceTimersByTime(SAVE_DELAY);
    const snapshot = vi.spyOn(host.simulation!, 'toState');
    const actorSnapshots = host.simulation!.actors.map(actor => vi.spyOn(actor, 'toState'));
    requests.length = 0;

    runTicks(5);
    vi.advanceTimersByTime(SAVE_DELAY * 2);

    expect(sentActions(requests)).toEqual([]);
    expect(saveUpdates(requests)).toEqual([]);
    expect(snapshot).not.toHaveBeenCalled();
    for (const actorSnapshot of actorSnapshots) expect(actorSnapshot).not.toHaveBeenCalled();
  });

  it('snapshots only the changed actor and journals creation and removal', async () => {
    const { host, runTicks, requests } = await buildHarness();
    const stack = host.simulation!.actors.find(actor => actor.guid === 'stack')!;
    const box = host.simulation!.actors.find(actor => actor.guid === 'box')!;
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
    const { host, runTicks, requests } = await buildHarness();
    const box = host.simulation!.actors.find(actor => actor.guid === 'box')!;

    host.clientMessage(ALICE.code, [{ type: ClientAction.PICK_ACTOR, payload: 'box' }]);
    host.clientMessage(ALICE.code, [{ type: ClientAction.MOVE_ACTOR, payload: { guid: 'box', position: [2, 3] } }]);
    runTicks(3); // held: the body follows the drag target, ticks keep diffing it
    host.clientMessage(ALICE.code, [{ type: ClientAction.RELEASE_ACTOR, payload: 'box' }]);
    runTicks(2);

    expect(sentActions(requests)).toContain(ServerAction.MOVE_ACTOR);

    // A dynamic actor settles under friction; this kinematic fixture only
    // rests once its residual drag velocity is gone.
    box.body.setLinearVelocity(Vector3.Zero());
    box.body.setAngularVelocity(Vector3.Zero());

    requests.length = 0;
    // No writes and at rest: the loop must stop diffing entirely.
    runTicks(5);
    expect(sentActions(requests)).toEqual([]);
  });

  it('journals direct state updates through the actor mutation method', async () => {
    const { host, runTicks, requests } = await buildHarness();
    const stack = host.simulation!.actors.find(actor => actor.guid === 'stack') as TileStack;

    runTicks(2);
    expect(sentActions(requests)).not.toContain(ServerAction.RERENDER_TILE_STACK);

    stack.updateState({ guid: 'stack', size: 3 });
    runTicks(2);
    expect(sentActions(requests)).toContain(ServerAction.RERENDER_TILE_STACK);
  });

  it('delivers one final pose after activity stops and skips subsequent idle snapshots', async () => {
    const { host, runTicks, requests } = await buildHarness();
    const sim = host.simulation!;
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
    const { host, runTicks, requests } = await buildHarness();
    const stack = host.simulation!.actors.find(actor => actor.guid === 'stack')!;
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
    const { host, runTicks, runSaves, requests } = await buildHarness();
    const box = host.simulation!.actors.find(actor => actor.guid === 'box')!;

    runSaves(1); // baseline save: init marks the room dirty, diff is empty
    requests.length = 0;

    runTicks(3);
    runSaves(2);
    expect(saveUpdates(requests)).toEqual([]);

    box.body.setTargetTransform(new Vector3(2, 0, 0), box.absoluteRotationQuaternion);
    runTicks(3); // the body reaches the target, pose changed
    box.body.setLinearVelocity(Vector3.Zero());
    box.body.setAngularVelocity(Vector3.Zero());
    runSaves(1);

    expect(saveUpdates(requests).length).toBe(1);
  });

  it('waits for persistence and retains changes made while a save is in flight', async () => {
    const { host, runTicks, runSaves, requests } = await buildHarness();
    const box = host.simulation!.actors.find(actor => actor.guid === 'box')!;
    host.simulation!.engine.stopRenderLoop();
    for (const actor of host.simulation!.actors) vi.spyOn(actor, 'isActive').mockReturnValue(false);
    const moveBox = (x: number) => {
      box.position.x = x;
      host.simulation!.scene.journal.mark(box.guid);
      runTicks(1);
    };
    runSaves(1);
    const baseline = structuredClone(host.simSave);
    moveBox(2);
    runSaves(1);
    expect(saveUpdates(requests)).toHaveLength(1);
    expect(host.simSave).toEqual(baseline);

    moveBox(4);
    runSaves(3);
    expect(saveUpdates(requests)).toHaveLength(1);

    host.progressSaved(true);
    expect(host.simSave?.actorStates?.find(actor => actor.guid === 'box')?.transformation?.position).toEqual([2, 0, 0]);
    runSaves(1);
    expect(saveUpdates(requests)).toHaveLength(2);
    expect(saveUpdates(requests)[1]).toMatchObject({
      update: { actorStates: [{ guid: 'box', transformation: { position: [4, 0, 0] } }] },
    });
    host.progressSaved(true);
    requests.length = 0;
    runSaves(2);
    expect(saveUpdates(requests)).toEqual([]);
  });

  it('emits the initial state broadcast and per-join state', async () => {
    vi.useFakeTimers();
    const requests: SimRoomRequest[] = [];
    vi.spyOn(SimulationFactory.prototype, 'create').mockResolvedValue(getPhSim());
    const host = new SimRoomHost(
      { roomId: 1, code: 'room-h', authorId: 1, savingDelay: SAVE_DELAY, stateTickDelay: TICK_DELAY },
      new SimulationFactory(),
      request => requests.push(request),
    );
    activeHost = host;

    await host.init({ actorStates: [] });
    expect(requests.filter(request => request.kind === 'state' && request.target === null).length).toBe(1);

    host.clientJoined(ALICE);
    expect(requests.filter(request => request.kind === 'state' && request.target === ALICE.code).length).toBe(1);
  });

  describe('shutdown', () => {
    it.each(['close', 'dispose'] as const)('cancels pending initialization on %s', async operation => {
      vi.useFakeTimers();
      const requests: SimRoomRequest[] = [];
      const sim = getPhSim();
      const start = vi.spyOn(sim, 'start');
      let finishLoading!: (value: typeof sim) => void;
      vi.spyOn(SimulationFactory.prototype, 'create').mockReturnValue(
        new Promise(resolve => (finishLoading = resolve)),
      );
      const host = new SimRoomHost(
        { roomId: 1, code: 'room-h', authorId: 1, savingDelay: SAVE_DELAY, stateTickDelay: TICK_DELAY },
        new SimulationFactory(),
        request => requests.push(request),
      );
      activeHost = host;
      const initialized = host.init();

      if (operation === 'close') {
        host.closeRoom();
        await vi.advanceTimersByTimeAsync(0);
        expect(requests).toEqual([
          { kind: 'broadcast', msgs: [{ type: ServerAction.CLOSED, payload: null }] },
          { kind: 'close-room' },
        ]);
      } else {
        host.dispose();
      }
      requests.length = 0;
      finishLoading(sim);
      await initialized;
      host.resumeRoom();

      expect(start).not.toHaveBeenCalled();
      expect(sim.scene.isDisposed).toBe(true);
      expect(sim.engine.isDisposed).toBe(true);
      expect(host.tickInterval).toBeUndefined();
      expect(host.savingInterval).toBeUndefined();
      expect(requests).toEqual([]);
    });

    it('asks the room to save before disposing the simulation', async () => {
      const { host, requests } = await buildHarness();
      const sim = host.simulation!;

      host.closeRoom();
      await vi.advanceTimersByTimeAsync(0);

      const saveIndex = requests.findIndex(request => request.kind === 'save-final-state');
      expect(saveIndex).toBeGreaterThanOrEqual(0);
      const saveRequest = requests[saveIndex];
      if (saveRequest.kind !== 'save-final-state') throw new Error('expected a save-final-state request');
      expect(saveRequest.save.actorStates?.length).toBeGreaterThan(0);
      expect(sim.scene.isDisposed).toBe(false);

      host.finalizeClose();

      expect(requests[saveIndex + 1].kind).toBe('broadcast');
      expect(requests[saveIndex + 2].kind).toBe('close-room');
      expect(sim.scene.isDisposed).toBe(true);
      expect(sim.engine.isDisposed).toBe(true);
    });

    it('waits for an in-flight draw before asking the room to save', async () => {
      const { host, requests } = await buildHarness();
      let finishDraw!: () => void;
      vi.spyOn(ActionHandler.prototype, 'handlePickItem').mockReturnValue(
        new Promise<void>(resolve => (finishDraw = resolve)),
      );
      host.clientMessage(ALICE.code, [{ type: ClientAction.PICK_ITEM, payload: 'bag' }]);

      host.closeRoom();
      await vi.advanceTimersByTimeAsync(0);
      expect(requests.filter(request => request.kind === 'save-final-state').length).toBe(0);

      finishDraw();
      await vi.advanceTimersByTimeAsync(0);

      expect(requests.filter(request => request.kind === 'save-final-state').length).toBe(1);
    });

    it('emits close-failed when the drain deadline passes and allows a later retry', async () => {
      const { host, requests } = await buildHarness();
      let finishDraw!: () => void;
      vi.spyOn(ActionHandler.prototype, 'handlePickItem').mockReturnValue(
        new Promise<void>(resolve => (finishDraw = resolve)),
      );
      host.clientMessage(ALICE.code, [{ type: ClientAction.PICK_ITEM, payload: 'bag' }]);

      host.closeRoom();
      await vi.advanceTimersByTimeAsync(30 * 1000);
      expect(requests.filter(request => request.kind === 'save-final-state').length).toBe(0);
      expect(requests.filter(request => request.kind === 'close-failed').length).toBe(1);
      expect(host.simulation!.scene.isDisposed).toBe(false);

      finishDraw();
      await vi.advanceTimersByTimeAsync(0);
      requests.length = 0;

      host.resumeRoom();
      host.closeRoom();
      await vi.advanceTimersByTimeAsync(0);
      expect(requests.filter(request => request.kind === 'save-final-state').length).toBe(1);
    });
  });
});
