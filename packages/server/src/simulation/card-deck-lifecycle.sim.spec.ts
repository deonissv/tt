import { CreateBox } from '@babylonjs/core';
import { ClientAction, ServerAction } from '@tt/actions';
import { Loader } from '@tt/loader';
import {
  ActorType,
  type CardState,
  type DeckState,
  type SimulationStateSave,
  type UnknownActorState,
} from '@tt/states';
import { useActorFixtures } from '../../test/actor-fixtures';
import { ActionBuilder } from '../rooms/action-builder';
import { Client } from '../rooms/client';
import { ActionHandler } from './action-handler';
import { Card, Deck, type ServerBase } from './actors';
import { ServerActorBuilder } from './serverActorBuilder';
import { SimulationFactory } from './simulation.factory';

const fixtures = useActorFixtures();
const card = (guid: string): CardState => ({
  type: ActorType.CARD,
  guid,
  name: guid,
  faceURL: 'face',
  backURL: 'back',
  rows: 1,
  cols: 1,
  sequence: 0,
});
const state = (count: number): DeckState => ({
  type: ActorType.DECK,
  guid: 'deck',
  name: 'Deck',
  cards: Array.from({ length: count }, (_, index) => card(`card-${index}`)),
});
const client = () => new Client({ code: 'player', roleId: 1, userId: 1, username: 'Player' });

beforeEach(() => {
  vi.spyOn(Loader, 'loadMesh').mockImplementation(() => Promise.resolve(CreateBox('card-model', { size: 1 })));
  vi.spyOn(Loader, 'fetchFile').mockResolvedValue(null);
});

it('routes draw/return through player actions, broadcasts replacements, and reloads the resulting save', async () => {
  const source = fixtures.deck(state(2));
  const handler = new ActionHandler();
  const player = client();
  const actors = () => source.scene.actors as ServerBase[];
  const snapshot = (): SimulationStateSave => ({
    actorStates: source.scene.actors.map(actor => actor.toState() as UnknownActorState),
  });
  const broadcaster = new ActionBuilder();
  const initial = snapshot();
  broadcaster.sim = {
    get actors() {
      return actors();
    },
  };
  broadcaster.getSimActions(initial);

  await handler.handleActions([{ type: ClientAction.PICK_ITEM, payload: source.guid }], actors(), player);
  expect(actors()).toHaveLength(2);
  expect(actors().every(actor => actor instanceof Card)).toBe(true);
  const drawn = actors().find(actor => actor.picked === player.code)!;
  expect(drawn.guid).toBe('card-1');
  const drawMessages = broadcaster.getSimActions(snapshot());
  expect(drawMessages).toContainEqual({ type: ServerAction.REMOVE_ACTOR, payload: source.guid });
  expect(drawMessages.filter(msg => msg.type === ServerAction.SPAWN_PICKED_ACTOR)).toHaveLength(1);
  expect(drawMessages.filter(msg => msg.type === ServerAction.SPAWN_ACTOR)).toHaveLength(1);

  await handler.handleActions([{ type: ClientAction.RELEASE_ACTOR, payload: drawn.guid }], actors(), player);
  expect(actors()).toHaveLength(1);
  expect(actors()[0]).toBeInstanceOf(Deck);
  const grouped = actors()[0] as Deck;
  expect(grouped.toState().cards.map(card => card.guid)).toEqual(['card-0', 'card-1']);
  expect(grouped.toState().cards.every(card => card.faceURL === 'face')).toBe(true);
  const returnMessages = broadcaster.getSimActions(snapshot());
  expect(returnMessages.filter(msg => msg.type === ServerAction.REMOVE_ACTOR)).toHaveLength(2);
  expect(returnMessages).toContainEqual({ type: ServerAction.SPAWN_ACTOR, payload: grouped.toState() });
  expect(broadcaster.getSimActions(snapshot())).toEqual([]);

  const saved = JSON.parse(JSON.stringify(snapshot())) as SimulationStateSave;
  const restored = await new SimulationFactory().create(saved);
  try {
    expect(restored.toState().actorStates).toHaveLength(1);
    expect(restored.toState().actorStates![0]).toMatchObject(saved.actorStates![0]);
  } finally {
    restored.dispose();
  }
});

it('rejects another player releasing or stealing a held card', async () => {
  const target = fixtures.deck(state(3));
  const source = new Card(
    { ...card('incoming'), transformation: { position: [0, 2, 0] } },
    CreateBox('incoming', { size: 1 }),
  );
  source.pick('owner', 1);
  const handler = new ActionHandler();
  const actors = [target, source];
  await handler.handleActions(
    [
      { type: ClientAction.PICK_ACTOR, payload: source.guid },
      { type: ClientAction.RELEASE_ACTOR, payload: source.guid },
    ],
    actors,
    client(),
  );
  expect(source.picked).toBe('owner');
  expect(source.isDisposed()).toBe(false);
  expect(target.toState().cards).toHaveLength(3);
});

it('ignores stale actions after a merge in the same frame', async () => {
  const target = fixtures.deck(state(3));
  const source = new Card(
    { ...card('incoming'), transformation: { position: [0, 2, 0] } },
    CreateBox('incoming', { size: 1 }),
  );
  source.pick('player', 1);
  const handler = new ActionHandler();
  await handler.handleActions(
    [
      { type: ClientAction.RELEASE_ACTOR, payload: source.guid },
      { type: ClientAction.PICK_ACTOR, payload: source.guid },
      { type: ClientAction.PICK_ITEM, payload: target.guid },
    ],
    [target, source],
    client(),
  );
  expect(source.scene.actors).toHaveLength(1);
  expect(source.scene.actors[0].__state.type).toBe(ActorType.DECK);
  expect((source.scene.actors[0] as Deck).size).toBe(4);
});

it.each([0, 1, 2])(
  'normalizes an imported deck with %s cards without counting empty decks as asset failures',
  async count => {
    const failed = vi.fn();
    const succeeded = vi.fn();
    const original = state(count);
    const sim = await new SimulationFactory().create({ actorStates: [original] }, undefined, succeeded, failed);
    try {
      expect(failed).not.toHaveBeenCalled();
      expect(succeeded).toHaveBeenCalledOnce();
      expect(original.cards).toHaveLength(count);
      if (count === 0) expect(sim.actors).toHaveLength(0);
      if (count === 1) expect(sim.actors[0].toState()).toMatchObject(card('card-0'));
      if (count === 2) expect(sim.actors[0]).toBeInstanceOf(Deck);
    } finally {
      sim.dispose();
    }
  },
);

it('reserves a fresh identity for an imported singleton whose card already exists', async () => {
  const existing = new Card(card('card-0'), CreateBox('existing', { size: 1 }));
  const remainder = await ServerActorBuilder.build(state(1));
  expect(remainder).toBeInstanceOf(Card);
  expect(remainder!.guid).not.toBe(existing.guid);
  expect(remainder!.toState()).toMatchObject({ faceURL: 'face' });
});
