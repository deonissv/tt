import { CreateBox, Logger } from '@babylonjs/core';
import type { MsgMap } from '@tt/actions';
import { ServerAction } from '@tt/actions';
import { ActorType } from '@tt/states';
import { wait } from '@tt/utils';
import { getPhSim } from '../../test/testUtils';
import { ServerBase } from '../simulation/actors';
import type { Simulation } from '../simulation/simulation';
import { initHavok } from '../utils';
import { ActionBuilder } from './action-builder';

// Physics-backed integration tests for ActionBuilder. These run real Havok
// simulations, so the mutation smoke scope excludes this file and covers the
// builder with the pure unit tests in action-builder.spec.ts instead.

describe('getSimActions', () => {
  let actionBuilder: ActionBuilder;
  let sim: Simulation;

  beforeAll(async () => {
    Logger.LogLevels = 0;

    await initHavok();
  });

  beforeEach(() => {
    actionBuilder = new ActionBuilder();
  });

  afterEach(() => {
    sim.dispose();
  });

  it('returns ACTOR_MOVE actions', async () => {
    sim = getPhSim();
    new ServerBase(
      {
        type: ActorType.ACTOR,
        guid: 'box',
        name: 'box',
        transformation: { position: [0, 1, 0] },
        model: { meshURL: '' },
      },
      CreateBox('box', { size: 1 }),
    );

    const initState = sim.toState();
    actionBuilder.prevSimState = initState;
    actionBuilder.sim = sim;

    sim.start();
    await wait(500);

    const state = sim.toState();

    const actions = actionBuilder.getSimActions(state);

    expect(actions.length).toBe(1);
    const move_action = actions[0] as MsgMap[ServerAction.MOVE_ACTOR];
    expect(move_action.type).toBe(ServerAction.MOVE_ACTOR);
    expect(move_action.payload.guid).toBe('box');
    expect(move_action.payload.position[0]).toBeCloseTo(0);
    expect(move_action.payload.position[1]).toBeCloseTo(0.55);
    expect(move_action.payload.position[2]).toBeCloseTo(0);
  });

  it('returns SPAWN_ACTOR actions', async () => {
    sim = getPhSim();

    const initState = sim.toState();
    actionBuilder.prevSimState = initState;
    actionBuilder.sim = sim;

    sim.start();
    await wait(100);

    new ServerBase(
      {
        type: ActorType.ACTOR,
        guid: 'box1',
        name: 'box1',
        transformation: { position: [3, 1, 0] },
        model: { meshURL: '' },
      },
      CreateBox('box', { size: 1 }),
    );
    await wait(500);

    const state = sim.toState();
    const actions = actionBuilder.getSimActions(state);

    expect(sim.actors.length).toBe(1);
    expect(actions.map(a => a.type)).toContain(ServerAction.SPAWN_ACTOR);
    const spawnAction = actions.find(action => action.type === ServerAction.SPAWN_ACTOR)!;

    expect(spawnAction).toMatchObject({
      type: ServerAction.SPAWN_ACTOR,
      payload: {
        type: ActorType.ACTOR,
        guid: 'box1',
        mass: 1,
        name: 'box1',
        model: { meshURL: '' },
      },
    });
    const [x, y, z] = spawnAction.payload.transformation!.position!;
    expect(x).toBeCloseTo(3);
    expect(y).toBeCloseTo(0.55);
    expect(z).toBeCloseTo(0);
  });
});
