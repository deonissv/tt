import { CreateBox, Logger, Mesh } from '@babylonjs/core';
import type { MsgMap } from '@tt/actions';
import { ServerAction } from '@tt/actions';
import { ActorType } from '@tt/states';
import { wait } from '@tt/utils';
import { getPhSim } from '../../test/testUtils';
import { Card, Deck, ServerBase } from '../simulation/actors';
import { ServerActorBuilder } from '../simulation/serverActorBuilder';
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
    await wait(10);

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

    const spawnAction = actions.find(action => action.type === ServerAction.SPAWN_ACTOR)!;
    expect(spawnAction.payload.transformation!.position![0]).toBeCloseTo(3);
    expect(spawnAction.payload.transformation!.position![1]).toBeCloseTo(0.55);
    expect(spawnAction.payload.transformation!.position![2]).toBeCloseTo(0);
  });

  it('broadcasts deck removal and both cards when drawing from a two-card deck', async () => {
    vi.spyOn(ServerActorBuilder, 'buildCard').mockImplementation(state => {
      return Promise.resolve(new Card(state, new Mesh('card')));
    });

    sim = getPhSim();

    sim.start();
    await wait(100);

    new Deck(
      {
        guid: 'deck',
        name: 'deck',
        type: ActorType.DECK,
        cards: [
          {
            type: ActorType.CARD,
            guid: 'card1',
            name: 'card1',
            faceURL: 'url1face',
            backURL: 'url1back',
            cols: 1,
            rows: 1,
            sequence: 0,
          },
          {
            type: ActorType.CARD,
            guid: 'card2',
            name: 'card2',
            faceURL: 'url2face',
            backURL: 'url2back',
            cols: 1,
            rows: 1,
            sequence: 0,
          },
        ],
      },
      new Mesh('deckMesh'),
    );
    await wait(100);
    const initState = structuredClone(sim.toState());
    await wait(250);
    await (sim.actors[0] as Deck).pickItem('client', 1);
    await wait(250);

    actionBuilder.prevSimState = initState;
    actionBuilder.sim = sim;

    const state = sim.toState();
    const actions = actionBuilder.getSimActions(state);

    expect(actions).toContainEqual({ type: ServerAction.REMOVE_ACTOR, payload: 'deck' });
    expect(actions.filter(action => action.type === ServerAction.SPAWN_ACTOR)).toHaveLength(1);
    expect(actions.filter(action => action.type === ServerAction.SPAWN_PICKED_ACTOR)).toHaveLength(1);
    expect(actions.some(action => action.type === ServerAction.RERENDER_DECK)).toBe(false);
  });
});
