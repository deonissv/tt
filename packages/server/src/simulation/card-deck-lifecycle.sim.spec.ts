import { CreateBox, Quaternion, Vector3 } from '@babylonjs/core';
import { ClientAction, ServerAction } from '@tt/actions';
import { Loader } from '@tt/loader';
import { MimeType } from '@tt/mime-resolver';
import {
  ActorType,
  type CardState,
  type DeckState,
  type SimulationStateSave,
  type UnknownActorState,
} from '@tt/states';
import { useActorFixtures } from '../../test/actor-fixtures';
import { parseClientActions } from '../rooms/action-validation';
import { ActionBuilder } from '../rooms/action-builder';
import { redactCardFace } from '../rooms/card-visibility';
import { Client } from '../rooms/client';
import { ActionHandler } from './action-handler';
import { Card, Deck, type ServerBase } from './actors';
import { dropActor } from './behaviors/card-deck';
import { ServerActorBuilder } from './serverActorBuilder';
import { Simulation } from './simulation';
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

it('broadcasts both draws when a contained card shares the GUID of a deck removed in the same tick', async () => {
  const first = fixtures.deck(state(2));
  const second = fixtures.deck({
    ...state(3),
    guid: 'second',
    cards: [card('bottom'), card('middle'), card(first.guid)],
    transformation: { position: [5, 0, 0] },
  });
  const scene = first.scene;
  const broadcaster = new ActionBuilder();
  const tick = () => {
    broadcaster.sim = { actors: scene.actors };
    return broadcaster.getSimActions({ actorStates: scene.actors.map(actor => actor.toState() as UnknownActorState) });
  };
  tick();

  // Both draws finish between snapshots. The first draw collapses its deck.
  const a = await first.pickItem('alice', 1);
  const b = await second.pickItem('bob', 1);
  expect(first.isDisposed()).toBe(true);
  expect(a).toBeInstanceOf(Card);
  expect(b).toBeInstanceOf(Card);
  const actions = tick();

  // The server can either allocate a fresh GUID or remove the old actor before reusing it.
  const removed = actions.findIndex(msg => msg.type === ServerAction.REMOVE_ACTOR && msg.payload === first.guid);
  const picks = actions.filter(msg => msg.type === ServerAction.SPAWN_PICKED_ACTOR);
  expect(picks.map(msg => [msg.payload.clientId, msg.payload.state.guid, msg.payload.state.type])).toEqual(
    expect.arrayContaining([
      ['alice', a!.guid, ActorType.CARD],
      ['bob', b!.guid, ActorType.CARD],
    ]),
  );
  expect(removed).toBeGreaterThanOrEqual(0);
  if (b!.guid === first.guid) {
    expect(
      actions.findIndex(msg => msg.type === ServerAction.SPAWN_PICKED_ACTOR && msg.payload.clientId === 'bob'),
    ).toBeGreaterThan(removed);
  }
  expect(tick()).toEqual([]);
});

it.each(['other first', 'held first'])(
  'removes the held deck before transferring its hold when both decks collapse (%s in snapshot)',
  async order => {
    const other = fixtures.deck(state(2));
    const held = fixtures.deck({
      ...state(2),
      guid: 'held',
      cards: [card(other.guid), card('top')],
      transformation: { position: [5, 1, 0] },
    });
    const owner = client();
    held.pick(owner.code, owner.pickHeight);
    const broadcaster = new ActionBuilder();
    broadcaster.sim = held.scene;
    const decks = order === 'other first' ? [other, held] : [held, other];
    broadcaster.getSimActions({ actorStates: decks.map(deck => deck.toState()) });

    // The bottom card can reuse the other deck's GUID between broadcasts.
    await other.pickItem('alice', 1);
    await held.pickItem('bob', 1);
    const actors = held.scene.actors;
    const remainder = actors.find(actor => actor.picked === owner.code);
    expect(remainder).toBeInstanceOf(Card);
    const actions = broadcaster.getSimActions({
      actorStates: actors.map(actor => actor.toState() as UnknownActorState),
    });
    const removal = (guid: string) =>
      actions.findIndex(msg => msg.type === ServerAction.REMOVE_ACTOR && msg.payload === guid);
    const handoff = actions.findIndex(
      msg =>
        msg.type === ServerAction.SPAWN_PICKED_ACTOR &&
        msg.payload.clientId === owner.code &&
        msg.payload.heldFromGuid === held.guid &&
        msg.payload.state.guid === remainder!.guid,
    );

    expect(removal(other.guid)).toBeGreaterThanOrEqual(0);
    expect(removal(held.guid)).toBeGreaterThanOrEqual(0);
    expect(handoff).toBeGreaterThan(removal(held.guid));
    if (remainder!.guid === other.guid) expect(handoff).toBeGreaterThan(removal(other.guid));
  },
);

it.each([2, 3])('finishes an unheld flip after an immediate draw from a %i-card deck', async count => {
  const deck = fixtures.deck({
    ...state(count),
    transformation: { position: [0, 1, 0], rotation: [0, 0, 0] },
  });
  const scene = deck.scene;
  vi.spyOn(scene.getEngine(), 'getDeltaTime').mockReturnValue(1000 / 60);
  await new ActionHandler().handleActions([{ type: ClientAction.FLIP, payload: deck.guid }], [deck], client());
  expect(deck.picked).toBeNull();
  expect(deck.__targetRotation).not.toBeNull();

  const drawn = await deck.pickItem('other', 1);
  expect(drawn).toBeInstanceOf(Card);
  const remainder = scene.actors.find(actor => actor !== drawn)!;
  expect(remainder).toBeInstanceOf(count === 2 ? Card : Deck);

  for (let frame = 0; frame < 240; frame++) scene.render();
  remainder.model.computeWorldMatrix(true);
  expect(remainder.model.up.y).toBeLessThan(-0.9);
});

it.each([false, true])('finishes a deck flip with or without an immediate card merge (merge=%s)', async merge => {
  const target = fixtures.deck({ ...state(2), transformation: { position: [0, 1, 0], rotation: [0, 0, 0] } });
  const scene = target.scene;
  vi.spyOn(scene.getEngine(), 'getDeltaTime').mockReturnValue(1000 / 60);
  const source = new Card(
    { ...card('incoming'), transformation: { position: [0, 4, 0] } },
    CreateBox('incoming', { size: 1 }, scene),
  );
  const owner = new Client({ code: 'owner', roleId: 1, userId: 2, username: 'Owner' });
  source.pick(owner.code, 4);
  const handler = new ActionHandler();
  const actors = [target, source];
  await handler.handleActions([{ type: ClientAction.FLIP, payload: target.guid }], actors, client());
  expect(target.__targetRotation).not.toBeNull();
  if (merge) {
    await handler.handleActions([{ type: ClientAction.RELEASE_ACTOR, payload: source.guid }], actors, owner);
  }

  const deck = scene.actors.find(actor => actor instanceof Deck)!;
  expect(deck.size).toBe(merge ? 3 : 2);
  for (let frame = 0; frame < 240; frame++) scene.render();
  deck.model.computeWorldMatrix(true);
  expect(deck.model.up.y).toBeLessThan(-0.9);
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

it('leaves only the drawn card held when the owner draws from a held two-card deck', async () => {
  const source = fixtures.deck(state(2));
  const owner = client();
  const handler = new ActionHandler();
  const actors = () => source.scene.actors as ServerBase[];

  await handler.handleActions([{ type: ClientAction.PICK_ACTOR, payload: source.guid }], actors(), owner);
  expect(source.picked).toBe(owner.code);
  await handler.handleActions([{ type: ClientAction.PICK_ITEM, payload: source.guid }], actors(), owner);

  expect(actors()).toHaveLength(2);
  expect(actors().find(actor => actor.guid === 'card-1')?.picked).toBe(owner.code);
  expect(actors().find(actor => actor.guid === 'card-0')?.picked).toBeNull();

  await handler.handleActions([{ type: ClientAction.RELEASE_ACTOR, payload: 'card-1' }], actors(), owner);
  expect(actors().every(actor => actor.picked === null)).toBe(true);
});

it('keeps the deck held if the owner cannot draw a card', async () => {
  const source = fixtures.deck(state(2));
  source.pick('owner', 1);
  vi.spyOn(ServerActorBuilder, 'build').mockResolvedValueOnce(null);

  await expect(source.pickItem('owner', 1)).resolves.toBeNull();

  expect(source.picked).toBe('owner');
  expect(source.body.shape!.isTrigger).toBe(true);
  expect(source.toState().cards.map(item => item.guid)).toEqual(['card-0', 'card-1']);
});

it('releases a disconnected hover draw before waiting for remainder metadata', async () => {
  const deck = fixtures.deck(state(2));
  const owner = client();
  const handler = new ActionHandler();
  const actors = () => deck.scene.actors as ServerBase[];
  let started!: () => void;
  let finish!: (value: null) => void;
  const waiting = new Promise<void>(resolve => (started = resolve));
  const metadata = new Promise<null>(resolve => (finish = resolve));
  vi.mocked(Loader.fetchFile)
    .mockResolvedValueOnce(null)
    .mockImplementationOnce(() => {
      started();
      return metadata;
    });
  const draw = handler.handleActions([{ type: ClientAction.PICK_ITEM, payload: deck.guid }], actors(), owner);
  handler.releaseHeld(owner, actors());
  try {
    await Promise.race([waiting, draw]);
    expect(actors().find(actor => actor.guid === 'card-1')?.picked).toBeNull();
  } finally {
    finish(null);
    await draw;
  }
});

it('hides the face of a nearly vertical deck after quaternion serialization', () => {
  const deck = fixtures.deck(state(2));
  deck.rotationQuaternion = Quaternion.RotationAxis(Vector3.Right(), Math.PI / 2 + 0.0001);
  deck.model.computeWorldMatrix(true);
  expect(deck.model.up.y).toBeLessThan(0);
  expect(redactCardFace(deck.toState())).toMatchObject({ cards: [{ faceURL: 'back' }, { faceURL: 'back' }] });
});

it('preserves a completed flip when a delayed handoff is immediately rotated', async () => {
  const deck = fixtures.deck(state(3));
  deck.pick('owner', 1);
  let finish!: () => void;
  const loading = new Promise<void>(resolve => (finish = resolve));
  vi.spyOn(Loader, 'loadMesh').mockImplementationOnce(async () => {
    await loading;
    return CreateBox('drawn', {}, deck.scene);
  });
  const pending = deck.pickItem('owner', 1);
  deck.rotationQuaternion = Quaternion.RotationAxis(Vector3.Right(), Math.PI);
  deck.__targetRotation = deck.rotationQuaternion.clone();
  deck.computeWorldMatrix(true);
  finish();
  const drawn = (await pending)!;
  drawn.rotateCW(Math.PI / 4);
  expect(Vector3.Up().applyRotationQuaternion(drawn.__targetRotation!).y).toBeCloseTo(-1);
});

it('cancels an invisible hold without merging into the deck below', async () => {
  const target = fixtures.deck(state(3));
  const source = new Card(
    { ...card('failed'), transformation: { position: [0, 3, 0] } },
    CreateBox('source', {}, target.scene),
  );
  const owner = client();
  source.pick(owner.code, owner.pickHeight, 'old-deck');
  const actions = parseClientActions([{ type: ClientAction.RELEASE_ACTOR, payload: source.guid, cancel: true }]);
  await new ActionHandler().handleActions(actions, [source, target], owner);
  expect(source.picked).toBeNull();
  expect(source.isDisposed()).toBe(false);
  expect(target.isDisposed()).toBe(false);
  expect(target.size).toBe(3);
});

it.each([false, true])('routes a release during a delayed handoff to the card (merge=%s)', async merge => {
  const deck = fixtures.deck(state(3));
  if (merge) {
    fixtures.deck({ ...state(2), guid: 'target', transformation: { position: [8, 0, 0] } });
  }
  const owner = client();
  const handler = new ActionHandler();
  const scene = deck.scene;
  const actors = () => scene.actors as ServerBase[];
  let finish!: () => void;
  const loading = new Promise<void>(resolve => (finish = resolve));
  vi.spyOn(Loader, 'loadMesh').mockImplementationOnce(async () => {
    await loading;
    return CreateBox('drawn', {}, scene);
  });
  const pending = handler.handleActions(
    [
      { type: ClientAction.PICK_ACTOR, payload: deck.guid },
      { type: ClientAction.PICK_ITEM, payload: deck.guid },
      { type: ClientAction.MOVE_ACTOR, payload: { guid: deck.guid, position: [8, 0] } },
      { type: ClientAction.RELEASE_ACTOR, payload: deck.guid },
    ],
    actors(),
    owner,
  );
  finish();
  await pending;
  expect(deck.position.x).toBe(0);
  expect(deck.size).toBe(2);
  expect(actors().every(actor => actor.picked === null)).toBe(true);
  const destination = actors().find(actor => actor.position.x === 8);
  if (merge) expect(destination?.toState()).toMatchObject({ cards: [{}, {}, { guid: 'card-2' }] });
  else expect(destination?.guid).toBe('card-2');
});

it.each([2, 3])('returns a pending draw to its own %i-card deck on release', async count => {
  const deck = fixtures.deck(state(count));
  const scene = deck.scene;
  const handler = new ActionHandler();
  await handler.handleActions(
    [
      { type: ClientAction.PICK_ACTOR, payload: deck.guid },
      { type: ClientAction.PICK_ITEM, payload: deck.guid },
      { type: ClientAction.RELEASE_ACTOR, payload: deck.guid },
    ],
    [deck],
    client(),
  );
  expect(scene.actors).toHaveLength(1);
  expect(scene.actors[0].toState()).toMatchObject({
    type: ActorType.DECK,
    cards: state(count).cards.map(({ guid }) => ({ guid })),
  });
});

it.each([ClientAction.FLIP, ClientAction.CW, ClientAction.CCW] as const)(
  'routes %s during a held draw exclusively to the drawn card',
  async type => {
    const deck = fixtures.deck(state(3));
    const owner = client();
    const handler = new ActionHandler();
    await handler.handleActions(
      [
        { type: ClientAction.PICK_ACTOR, payload: deck.guid },
        { type: ClientAction.PICK_ITEM, payload: deck.guid },
        { type, payload: deck.guid },
      ],
      [deck],
      owner,
    );
    const drawn = deck.scene.actors.find(actor => actor instanceof Card)!;
    expect(drawn.__targetRotation?.equalsWithEpsilon(Quaternion.Identity())).toBe(false);
    deck.computeWorldMatrix(true);
    expect(deck.absoluteRotationQuaternion.equalsWithEpsilon(Quaternion.Identity())).toBe(true);
  },
);

it.each([false, true])('composes a flip and rotation during a pending draw (released=%s)', async released => {
  const deck = fixtures.deck(state(3));
  deck.pick('owner', 1);
  const pending = deck.pickItem('owner', 1);
  deck.flip();
  deck.rotateCW(Math.PI / 3);
  deck.move(8, 0);
  if (released) deck.releasePendingDraw();
  const drawn = (await pending)!;
  drawn.computeWorldMatrix(true);
  const rotation = released ? drawn.absoluteRotationQuaternion : drawn.__targetRotation!;
  const expected = Quaternion.RotationAxis(Vector3.Right(), Math.PI).multiply(
    Quaternion.RotationAxis(Vector3.Up(), Math.PI / 3),
  );
  expect(Math.abs(Quaternion.Dot(rotation, expected))).toBeCloseTo(1);
});

it('restores pending turns to the held deck when its draw fails', async () => {
  const deck = fixtures.deck(state(3));
  deck.pick('owner', 1);
  vi.spyOn(Loader, 'loadMesh').mockResolvedValueOnce(null);
  const pending = deck.pickItem('owner', 1);
  deck.flip();
  deck.rotateCW(Math.PI / 3);
  await pending;
  expect(deck.size).toBe(3);
  expect(deck.picked).toBe('owner');
  expect(deck.flipped).toBe(true);
  const expected = Quaternion.RotationAxis(Vector3.Right(), Math.PI).multiply(
    Quaternion.RotationAxis(Vector3.Up(), Math.PI / 3),
  );
  expect(Math.abs(Quaternion.Dot(deck.__targetRotation!, expected))).toBeCloseTo(1);
});

it.each([false, true])('does not redirect a delayed drop to a later arrival (reused=%s)', async reused => {
  const deck = fixtures.deck(state(3));
  const owner = client();
  const handler = new ActionHandler();
  const scene = deck.scene;
  const arrive = () =>
    new Card({ ...card('other'), transformation: { position: [8, 0, 0] } }, CreateBox('other', {}, scene));
  const original = reused ? arrive() : null;
  const pending = handler.handleActions(
    [
      { type: ClientAction.PICK_ACTOR, payload: deck.guid },
      { type: ClientAction.PICK_ITEM, payload: deck.guid },
      { type: ClientAction.MOVE_ACTOR, payload: { guid: deck.guid, position: [8, 0] } },
      { type: ClientAction.RELEASE_ACTOR, payload: deck.guid },
    ],
    [deck],
    owner,
  );
  original?.dispose();
  const replacement = arrive();
  await pending;
  expect(replacement.isDisposed()).toBe(false);
  expect(scene.actors.find(actor => actor.guid === 'card-2')?.position.x).toBe(8);
});

it('composes turns on either side of the handoff before physics advances', async () => {
  const deck = fixtures.deck(state(3));
  deck.pick('owner', 1);
  const pending = deck.pickItem('owner', 1);
  deck.flip();
  const drawn = (await pending)!;
  drawn.rotateCW(Math.PI / 3);
  drawn.release();
  drawn.computeWorldMatrix(true);
  const expected = Quaternion.RotationAxis(Vector3.Right(), Math.PI).multiply(
    Quaternion.RotationAxis(Vector3.Up(), Math.PI / 3),
  );
  expect(Math.abs(Quaternion.Dot(drawn.absoluteRotationQuaternion, expected))).toBeCloseTo(1);
});

it('uses the released deck orientation for another player before the next frame', async () => {
  const deck = fixtures.deck(state(3));
  deck.pick('owner', 1);
  deck.flip();
  await deck.pickItem('owner', 1);
  expect(deck.picked).toBeNull();
  deck.flip();
  expect(Vector3.Up().applyRotationQuaternion(deck.__targetRotation!).y).toBeCloseTo(1);
});

it.each([false, true])('restores a failed released draw unless a new drag intervened (regrab=%s)', async regrab => {
  const deck = fixtures.deck(state(3));
  deck.pick('owner', 1);
  vi.spyOn(Loader, 'loadMesh').mockResolvedValueOnce(null);
  const pending = deck.pickItem('owner', 1);
  deck.flip();
  deck.move(5, 0);
  deck.releasePendingDraw();
  if (regrab) {
    deck.pick('other', 1);
    deck.release();
  }
  await pending;
  expect(deck.size).toBe(3);
  expect(deck.picked).toBeNull();
  deck.model.computeWorldMatrix(true);
  expect(deck.model.up.y).toBeCloseTo(regrab ? 1 : -1);
  expect(deck.position.x).toBeCloseTo(regrab ? 0 : 5);
});

it('wakes a checkpointed sleeping deck when replaying an airborne drag', () => {
  const deck = fixtures.deck(state(3));
  const baseline = { ...deck.toState(), sleeping: true };
  deck.pick('owner', 1);
  deck.position.set(6, 4, 0);
  expect(deck.sleeping).toBe(false);
  const delta = deck.toStateUpdate(baseline)!;
  const resumed = Simulation.mergeStateDelta({ actorStates: [baseline] }, { actorStates: [delta] });
  expect(resumed.actorStates?.[0]).toMatchObject({ sleeping: false, transformation: { position: [6, 4, 0] } });
});

it('reserves the held drag for the first draw while its top card is loading', async () => {
  const deck = fixtures.deck(state(4));
  deck.pick('owner', 1, undefined, 'owner/1');
  let finishLoad!: () => void;
  const loading = new Promise<void>(resolve => (finishLoad = resolve));
  vi.spyOn(Loader, 'loadMesh').mockImplementationOnce(async () => {
    await loading;
    return CreateBox('drawn', { size: 1 }, deck.scene);
  });

  const first = deck.pickItem('owner', 1, 'owner/1');
  const repeated = deck.pickItem('owner', 1, 'owner/1');
  const remaining = deck.size;
  finishLoad();
  const [top, duplicate] = await Promise.all([first, repeated]);

  expect(remaining).toBe(3);
  expect(duplicate).toBeNull();
  expect(top?.picked).toBe('owner');
  expect(top?.heldFromGuid).toBe(deck.guid);
  expect(deck.picked).toBeNull();
});

it('releases the remaining deck after its owner successfully draws a card', async () => {
  const source = fixtures.deck(state(3));
  source.pick('owner', 1);

  const drawn = await source.pickItem('owner', 1);

  expect(drawn?.picked).toBe('owner');
  expect(source.picked).toBeNull();
  expect(source.body.shape!.isTrigger).toBe(false);
  expect(source.size).toBe(2);
});

it.each(['unheld', 'held'])(
  'preserves a new drag while the same player draws from a previously %s deck',
  async initial => {
    const deck = fixtures.deck({ ...state(3), transformation: { position: [0, 1, 0] } });
    const player = client();
    const handler = new ActionHandler();
    if (initial === 'held') deck.pick(player.code, player.pickHeight);
    let finishLoad!: () => void;
    const loading = new Promise<void>(resolve => (finishLoad = resolve));
    vi.spyOn(Loader, 'loadMesh').mockImplementationOnce(async () => {
      await loading;
      return CreateBox('drawn', { size: 1 }, deck.scene);
    });

    const draw = handler.handleActions([{ type: ClientAction.PICK_ITEM, payload: deck.guid }], [deck], player);
    try {
      expect(deck.size).toBe(2);
      if (initial === 'held') deck.release();
      await handler.handleActions(
        [
          { type: ClientAction.PICK_ACTOR, payload: deck.guid },
          { type: ClientAction.MOVE_ACTOR, payload: { guid: deck.guid, position: [5, 0] } },
        ],
        [deck],
        player,
      );
      expect(deck.__targetPosition?.x).toBe(5);
    } finally {
      finishLoad();
      await draw;
    }

    const drawn = deck.scene.actors.find(actor => actor instanceof Card);
    expect(drawn?.picked).toBeNull();
    expect(deck.picked).toBe(player.code);
    expect(deck.__targetPosition?.x).toBe(5);
  },
);

it('keeps the remainder held and controllable when another player draws from a held two-card deck', async () => {
  const source = fixtures.deck(state(2));
  const owner = new Client({ code: 'owner', roleId: 1, userId: 2, username: 'Owner' });
  const drawer = client();
  const handler = new ActionHandler();
  const actors = () => source.scene.actors as ServerBase[];
  const snapshot = (): SimulationStateSave => ({
    actorStates: actors().map(actor => actor.toState() as UnknownActorState),
  });
  const broadcaster = new ActionBuilder();
  broadcaster.sim = {
    get actors() {
      return actors();
    },
  };
  await handler.handleActions([{ type: ClientAction.PICK_ACTOR, payload: source.guid }], actors(), owner);
  expect(source.picked).toBe(owner.code);
  const pickHeight = source.pickHeight;
  broadcaster.getSimActions(snapshot());

  await handler.handleActions([{ type: ClientAction.PICK_ITEM, payload: source.guid }], actors(), drawer);

  expect(source.isDisposed()).toBe(true);
  expect(actors()).toHaveLength(2);
  const drawn = actors().find(actor => actor.guid === 'card-1')!;
  const remainder = actors().find(actor => actor.guid === 'card-0')!;
  expect(drawn.picked).toBe(drawer.code);
  expect(remainder).toBeInstanceOf(Card);
  expect(remainder.picked).toBe(owner.code);
  expect(remainder.pickHeight).toBe(pickHeight);
  expect(broadcaster.getSimActions(snapshot())).toContainEqual({
    type: ServerAction.SPAWN_PICKED_ACTOR,
    payload: { clientId: owner.code, heldFromGuid: source.guid, state: remainder.toState() },
  });

  const position = remainder.position.clone();
  await handler.handleActions(
    [{ type: ClientAction.MOVE_ACTOR, payload: { guid: remainder.guid, position: [1, -2] } }],
    actors(),
    owner,
  );
  expect(remainder.__targetPosition?.asArray()).toEqual([position.x + 1, position.z - 2]);
});

it.each([ClientAction.FLIP, ClientAction.CW, ClientAction.CCW] as const)(
  'applies an in-flight %s only to the owner’s held remainder',
  async type => {
    const deck = fixtures.deck(state(2));
    const owner = client();
    const drawer = new Client({ code: 'drawer', roleId: 1, userId: 2, username: 'Drawer' });
    const handler = new ActionHandler();
    const scene = deck.scene;
    deck.pick(owner.code, owner.pickHeight);
    const drawn = await deck.pickItem(drawer.code, drawer.pickHeight);
    const actors = scene.actors as ServerBase[];
    const remainder = actors.find(actor => actor.picked === owner.code)!;
    expect(remainder).toBeInstanceOf(Card);
    const initial = remainder.__targetRotation!.clone();
    const drawnRotation = drawn!.__targetRotation!.clone();

    await handler.handleActions([{ type, payload: deck.guid }], actors, drawer);
    expect(remainder.__targetRotation).toEqual(initial);
    await handler.handleActions([{ type, payload: deck.guid }], actors, owner);

    const turn =
      type === ClientAction.FLIP
        ? Quaternion.RotationAxis(Vector3.Right(), Math.PI)
        : Quaternion.RotationAxis(Vector3.Up(), type === ClientAction.CW ? owner.rotationStep : -owner.rotationStep);
    expect(Math.abs(Quaternion.Dot(remainder.__targetRotation!, initial.multiply(turn)))).toBeCloseTo(1, 6);
    expect(drawn!.__targetRotation).toEqual(drawnRotation);
  },
);

it.each([2, 3])('routes a drag and release to the owner’s draw from a held %i-card deck', async count => {
  const deck = fixtures.deck(state(count));
  const owner = client();
  const scene = deck.scene;
  const handler = new ActionHandler();
  const actors = () => scene.actors as ServerBase[];
  const builder = new ActionBuilder();
  builder.sim = scene;
  const tick = () =>
    builder.getSimActions({ actorStates: actors().map(actor => actor.toState() as UnknownActorState) });
  deck.pick(owner.code, owner.pickHeight);
  tick();
  const drawn = await deck.pickItem(owner.code, owner.pickHeight);
  expect(drawn?.picked).toBe(owner.code);
  const spawn = tick().find(msg => msg.type === ServerAction.SPAWN_PICKED_ACTOR);

  // The client has not received the spawn yet and still addresses the deck.
  await handler.handleActions(
    [
      { type: ClientAction.MOVE_ACTOR, payload: { guid: deck.guid, position: [5, 0] } },
      { type: ClientAction.RELEASE_ACTOR, payload: deck.guid },
    ],
    actors(),
    owner,
  );
  expect(drawn!.picked).toBeNull();
  expect(drawn!.position.x).toBeCloseTo(5);
  expect(spawn?.payload).toMatchObject({ clientId: owner.code, heldFromGuid: deck.guid });
});

it.each([ClientAction.PICK_ITEM, ClientAction.SHUFFLE] as const)(
  'ignores stale %s on a surviving deck after its owner transferred the drag to a card',
  async type => {
    const deck = fixtures.deck(state(4));
    const owner = client();
    const handler = new ActionHandler();
    const actors = () => deck.scene.actors as ServerBase[];
    await handler.handleActions(
      [
        { type: ClientAction.PICK_ACTOR, payload: deck.guid, dragId: 'owner/1' },
        { type: ClientAction.PICK_ITEM, payload: deck.guid, dragId: 'owner/1' },
      ],
      actors(),
      owner,
    );
    const drawn = actors().find(actor => actor.picked === owner.code)!;
    expect(drawn.heldFromGuid).toBe(deck.guid);
    const remaining = deck.toState().cards;
    const shuffle = vi.spyOn(deck, 'shuffle');
    // The response is still in transit. The client sends another key event for the old GUID.
    await handler.handleActions([{ type, payload: deck.guid }], actors(), owner);
    expect(shuffle).not.toHaveBeenCalled();
    expect(deck.toState().cards).toEqual(remaining);
    expect(
      actors()
        .filter(actor => actor.picked === owner.code)
        .map(actor => actor.guid),
    ).toEqual([drawn.guid]);

    // The original deck is usable again after the alias is released.
    await handler.handleActions(
      [
        { type: ClientAction.MOVE_ACTOR, payload: { guid: deck.guid, position: [5, 0] } },
        { type: ClientAction.RELEASE_ACTOR, payload: deck.guid },
      ],
      actors(),
      owner,
    );
    expect(actors().every(actor => actor.picked === null)).toBe(true);
    await handler.handleActions([{ type, payload: deck.guid }], actors(), owner);
    if (type === ClientAction.SHUFFLE) expect(shuffle).toHaveBeenCalledOnce();
    else expect(deck.toState().cards).toHaveLength(2);
  },
);

it.each([ClientAction.PICK_ITEM, ClientAction.SHUFFLE] as const)(
  'ignores the drawer’s delayed %s but lets another player use the two-card remainder',
  async type => {
    const deck = fixtures.deck(state(3));
    const owner = client();
    const other = new Client({ code: 'other', roleId: 1, userId: 2, username: 'Other' });
    const handler = new ActionHandler();
    const scene = deck.scene;
    const actors = () => scene.actors as ServerBase[];
    const order = () => deck.toState().cards.map(item => item.guid);
    await handler.handleActions(
      [
        { type: ClientAction.PICK_ACTOR, payload: deck.guid, dragId: 'player/1' },
        { type: ClientAction.PICK_ITEM, payload: deck.guid, dragId: 'player/1' },
      ],
      actors(),
      owner,
    );
    expect(order()).toEqual(['card-0', 'card-1']);
    const held = actors().find(actor => actor.picked === owner.code)!;
    expect(held.guid).toBe('card-2');

    // With two cards this always swaps them, so an accidental shuffle cannot pass by chance.
    if (type === ClientAction.SHUFFLE) vi.spyOn(Math, 'random').mockReturnValue(0);
    const command = (player: Client) =>
      handler.handleActions(
        type === ClientAction.PICK_ITEM
          ? [{ type, payload: deck.guid, dragId: player.code + '/1' }]
          : [{ type, payload: deck.guid }],
        actors(),
        player,
      );
    await command(owner);
    expect(deck.isDisposed()).toBe(false);
    expect(order()).toEqual(['card-0', 'card-1']);
    expect(
      actors()
        .map(actor => actor.guid)
        .sort(),
    ).toEqual(['card-2', 'deck']);

    await command(other);
    expect(held.picked).toBe(owner.code);
    if (type === ClientAction.SHUFFLE) {
      expect(order()).toEqual(['card-1', 'card-0']);
    } else {
      expect(deck.isDisposed()).toBe(true);
      expect(
        actors()
          .map(actor => actor.guid)
          .sort(),
      ).toEqual(['card-0', 'card-1', 'card-2']);
      expect(actors().find(actor => actor.picked === other.code)?.guid).toBe('card-1');
    }
  },
);

it.each(['bag', 'deck', 'remainder'] as const)('preserves the original drag ID on a delayed %s handoff', async kind => {
  const source =
    kind === 'bag'
      ? fixtures.bag({ type: ActorType.BAG, guid: 'bag', name: 'Bag', containedObjects: [state(2)] })
      : fixtures.deck(state(kind === 'deck' ? 3 : 2));
  const owner = client();
  const handler = new ActionHandler();
  const builder = new ActionBuilder();
  builder.sim = source.scene;
  const actors = () => source.scene.actors as ServerBase[];
  const tick = () =>
    builder.getSimActions({ actorStates: actors().map(actor => actor.toState() as UnknownActorState) });
  tick();
  await handler.handleActions(
    parseClientActions([{ type: ClientAction.PICK_ACTOR, payload: source.guid, dragId: 'owner/7' }]),
    actors(),
    owner,
  );
  const draw = handler.handleActions(
    parseClientActions([
      { type: ClientAction.PICK_ITEM, payload: source.guid, dragId: kind === 'remainder' ? 'other/42' : 'owner/7' },
    ]),
    actors(),
    kind === 'remainder' ? new Client({ code: 'other', roleId: 1, userId: 2, username: 'Other' }) : owner,
  );
  if (kind === 'bag') {
    await handler.handleActions(
      parseClientActions([
        { type: ClientAction.RELEASE_ACTOR, payload: source.guid },
        { type: ClientAction.PICK_ACTOR, payload: source.guid, dragId: 'owner/8' },
      ]),
      actors(),
      owner,
    );
  }
  await draw;
  const spawn = tick().find(msg => msg.type === ServerAction.SPAWN_PICKED_ACTOR && msg.payload.clientId === owner.code);
  expect(spawn?.payload).toMatchObject({ dragId: 'owner/7' });
});

it('does not leave a late deck held by a disconnected tab after the player reconnects', async () => {
  const source = fixtures.bag({ type: ActorType.BAG, guid: 'bag', name: 'Bag', containedObjects: [state(2)] });
  const scene = source.scene;
  const actors = () => scene.actors as ServerBase[];
  const owner = client();
  const handler = new ActionHandler();
  const pending = handler.handleActions(
    [{ type: ClientAction.PICK_ITEM, payload: source.guid, dragId: 'original/1' }],
    actors(),
    owner,
  );
  handler.releaseHeld(owner, actors());
  const reconnected = client();
  await handler.handleActions(
    [{ type: ClientAction.PICK_ACTOR, payload: source.guid, dragId: 'reconnected/1' }],
    actors(),
    reconnected,
  );
  await pending;
  expect(actors().find(actor => actor instanceof Deck)?.picked).toBeNull();
  expect(source.picked).toBe(reconnected.code);
});

it('does not re-grab a drawn card after releasing its held deck during the draw', async () => {
  const deck = fixtures.deck(state(2));
  deck.pick('owner', 1);
  const draw = deck.pickItem('owner', 1);
  deck.release();
  const drawn = await draw;
  expect(drawn?.picked).toBeNull();
});

it('reserves the original deck GUID until both players have released their draws', async () => {
  const deck = fixtures.deck(state(3));
  const scene = deck.scene;
  deck.pick('alice', 1);
  const first = await deck.pickItem('alice', 1);
  deck.pick('bob', 1);
  const second = await deck.pickItem('bob', 1);
  expect(deck.isDisposed()).toBe(true);
  first!.release();
  const allocated = scene.getUniqueGUID(deck.guid);
  expect(allocated).not.toBe(deck.guid);
  scene.releaseGUID(allocated);
  second!.release();
  expect(scene.getUniqueGUID(deck.guid)).toBe(deck.guid);
  scene.releaseGUID(deck.guid);
});

it('honors an owner release sent before the client learns the held deck was replaced', async () => {
  const deck = fixtures.deck(state(2));
  const scene = deck.scene;
  const actors = () => scene.actors as ServerBase[];
  const handler = new ActionHandler();
  const owner = client();
  const drawer = new Client({ code: 'drawer', roleId: 1, userId: 2, username: 'Drawer' });
  const originalGuid = deck.guid;
  await handler.handleActions([{ type: ClientAction.PICK_ACTOR, payload: originalGuid }], actors(), owner);
  await handler.handleActions([{ type: ClientAction.PICK_ITEM, payload: originalGuid }], actors(), drawer);
  const remainder = actors().find(actor => actor.picked === owner.code);
  const drawn = actors().find(actor => actor.picked === drawer.code);
  expect(remainder).toBeInstanceOf(Card);
  expect(drawn).toBeInstanceOf(Card);

  await handler.handleActions([{ type: ClientAction.RELEASE_ACTOR, payload: originalGuid }], actors(), drawer);
  expect(remainder!.picked).toBe(owner.code);
  await handler.handleActions(
    [{ type: ClientAction.MOVE_ACTOR, payload: { guid: originalGuid, position: [4, 0] } }],
    actors(),
    owner,
  );
  await handler.handleActions([{ type: ClientAction.RELEASE_ACTOR, payload: originalGuid }], actors(), owner);

  expect(remainder!.position.x).toBeCloseTo(4);
  expect(remainder!.picked).toBeNull();
  expect(remainder!.body.shape!.isTrigger).toBe(false);
  expect(drawn!.picked).toBe(drawer.code);
  expect(actors()).toHaveLength(2);

  await handler.handleActions([{ type: ClientAction.PICK_ACTOR, payload: remainder!.guid }], actors(), owner);
  await handler.handleActions([{ type: ClientAction.RELEASE_ACTOR, payload: originalGuid }], actors(), owner);
  expect(remainder!.picked).toBe(owner.code);
});

it.each([1, 2])('hands off the card from a %i-card bag deck collapsed before its first broadcast', async count => {
  const bag = fixtures.bag({ type: ActorType.BAG, guid: 'bag', name: 'Bag', containedObjects: [state(count)] });
  const builder = new ActionBuilder();
  builder.sim = bag.scene;
  const tick = () =>
    builder.getSimActions({ actorStates: bag.scene.actors.map(actor => actor.toState() as UnknownActorState) });
  tick();
  const drawn = await bag.pickItem('owner', 1);
  if (drawn instanceof Deck) await drawn.pickItem('other', 1);

  const spawn = tick().find(msg => msg.type === ServerAction.SPAWN_PICKED_ACTOR && msg.payload.clientId === 'owner');
  expect(spawn?.payload).toMatchObject({ fromBagGuid: bag.guid, state: { type: ActorType.CARD } });
  expect(spawn?.payload).not.toHaveProperty('heldFromGuid');
});

it.each([false, true])(
  'uses the actual bag draw history when a deck GUID is reused (broadcast=%s)',
  async broadcast => {
    const prior = fixtures.deck({ ...state(2), cards: [card('old-a'), card('old-b')] });
    const bag = fixtures.bag({ type: ActorType.BAG, guid: 'bag', name: 'Bag', containedObjects: [state(2)] });
    const builder = new ActionBuilder();
    builder.sim = bag.scene;
    const tick = () =>
      builder.getSimActions({ actorStates: bag.scene.actors.map(actor => actor.toState() as UnknownActorState) });
    tick();
    await prior.pickItem('first', 1);
    const drawn = (await bag.pickItem('owner', 1)) as Deck;
    expect(drawn.guid).toBe(prior.guid);
    if (broadcast) tick();
    await drawn.pickItem('other', 1);

    const spawn = tick().find(msg => msg.type === ServerAction.SPAWN_PICKED_ACTOR && msg.payload.clientId === 'owner');
    expect(spawn?.payload).toMatchObject(broadcast ? { heldFromGuid: drawn.guid } : { fromBagGuid: bag.guid });
    expect(spawn?.payload).not.toHaveProperty(broadcast ? 'fromBagGuid' : 'heldFromGuid');
  },
);

it.each(['deck', 'card'])('identifies both mixed bag draws when the %s is drawn first', async first => {
  const contents = [card('loose'), state(2)];
  const bag = fixtures.bag({
    type: ActorType.BAG,
    guid: 'bag',
    name: 'Bag',
    containedObjects: first === 'deck' ? contents : contents.reverse(),
  });
  const builder = new ActionBuilder();
  builder.sim = bag.scene;
  const tick = () =>
    builder.getSimActions({ actorStates: bag.scene.actors.map(actor => actor.toState() as UnknownActorState) });
  tick();
  bag.pick('owner', 1, undefined, 'owner/1');
  await Promise.all([bag.pickItem('owner', 1, 'owner/1'), bag.pickItem('owner', 1, 'owner/1')]);
  const draws = tick().filter(msg => msg.type === ServerAction.SPAWN_PICKED_ACTOR);
  expect(draws).toHaveLength(2);
  for (const draw of draws) {
    expect(draw.payload).toMatchObject({ clientId: 'owner', fromBagGuid: bag.guid, dragId: 'owner/1' });
  }
});

it('identifies the originating bag when broadcasting a drawn deck', async () => {
  const bag = fixtures.bag({ type: ActorType.BAG, guid: 'bag', name: 'Bag', containedObjects: [state(2)] });
  const builder = new ActionBuilder();
  builder.sim = bag.scene;
  const tick = () =>
    builder.getSimActions({ actorStates: bag.scene.actors.map(actor => actor.toState() as UnknownActorState) });
  tick();
  const drawn = await bag.pickItem('owner', 1);
  expect(drawn).toBeInstanceOf(Deck);
  expect(tick().find(msg => msg.type === ServerAction.SPAWN_PICKED_ACTOR)?.payload).toMatchObject({
    clientId: 'owner',
    fromBagGuid: bag.guid,
  });
});

it.each([
  { pickHeight: 0, offset: 0, drawing: false },
  { pickHeight: 1.5, offset: 0, drawing: false },
  { pickHeight: 1.5, offset: 0.65, drawing: false },
  { pickHeight: 1.5, offset: 0, drawing: true },
])(
  'lands on locked supports after a batched drag ($pickHeight, offset $offset, drawing $drawing)',
  async ({ pickHeight, offset, drawing }) => {
    // With two supports, only the card edges overlap. Its center is over the gap.
    const supports = (offset ? [-offset, offset] : [0]).map(x => {
      const blocker = fixtures.actor();
      blocker.position.set(x, 0.55, 0);
      blocker.__state.locked = true;
      blocker.lock();
      return blocker;
    });
    const [blocker] = supports;
    const source = drawing
      ? new Deck({ ...state(3), transformation: { position: [5, 0.07, 0] } }, CreateBox('source', { height: 0.02 }))
      : new Card(
          { ...card('source'), transformation: { position: [5, 0.06, 0] } },
          CreateBox('source', { height: 0.02 }),
        );
    const scene = source.scene;
    vi.spyOn(scene.getEngine(), 'getDeltaTime').mockReturnValue(1000 / 60);
    const player = client();
    player.pickHeight = pickHeight;
    const draw = source instanceof Deck ? source.pickItem('other', 1) : null;
    await new ActionHandler().handleActions(
      [
        { type: ClientAction.PICK_ACTOR, payload: source.guid },
        { type: ClientAction.MOVE_ACTOR, payload: { guid: source.guid, position: [-5, 0] } },
        { type: ClientAction.RELEASE_ACTOR, payload: source.guid },
      ],
      [source, ...supports],
      player,
    );
    await draw;
    for (let frame = 0; frame < 180; frame++) scene.render();
    source.model.computeWorldMatrix(true);
    blocker.model.computeWorldMatrix(true);
    expect(source.position.x).toBeCloseTo(0, 1);
    expect(source.model.getBoundingInfo().boundingBox.minimumWorld.y).toBeCloseTo(
      blocker.model.getBoundingInfo().boundingBox.maximumWorld.y,
      2,
    );
  },
);

it('does not pull a card back into the support it was lifted out of', () => {
  const support = fixtures.actor();
  support.position.set(0.65, 0.55, 0);
  support.__state.locked = true;
  support.lock();
  const source = new Card(
    { ...card('source'), transformation: { position: [5, 0.06, 0] } },
    CreateBox('source', { height: 0.02 }),
  );
  const scene = source.scene;
  vi.spyOn(scene.getEngine(), 'getDeltaTime').mockReturnValue(1000 / 60);
  source.pick('player', 1.5);
  source.move(-5, 0);
  dropActor(source);
  const lifted = source.position.y;
  expect(lifted).toBeGreaterThan(1);
  scene.render();
  scene.render();
  expect(source.position.y).toBeGreaterThan(lifted - 0.05);
  expect(source.body.getLinearVelocity().y).toBeGreaterThan(-1);
});

it.each([
  { tableY: 0.05, blockerHeight: 0.5, merges: false },
  { tableY: 5, blockerHeight: 0.5, merges: false },
  { tableY: 5, blockerHeight: 2, merges: true },
])(
  'checks held blockers relative to the tabletop on a batched drop at $tableY ($blockerHeight)',
  async ({ tableY, blockerHeight, merges }) => {
    const table = fixtures.actor();
    table.model.scaling.x = 20;
    table.position.y = tableY - 0.5;
    table.lock();
    const onTable = (guid: string, x: number, height = 0) =>
      new Card(
        { ...card(guid), transformation: { position: [x, tableY + height + 0.01, 0] } },
        CreateBox(guid, { height: 0.02 }),
      );
    const target = onTable('target', 0);
    const blocker = onTable('blocker', 0, blockerHeight);
    blocker.pick('other', blockerHeight);
    const source = onTable('source', 5);
    const player = client();
    player.pickHeight = 1.5;

    await new ActionHandler().handleActions(
      [
        { type: ClientAction.PICK_ACTOR, payload: source.guid },
        { type: ClientAction.MOVE_ACTOR, payload: { guid: source.guid, position: [-5, 0] } },
        { type: ClientAction.RELEASE_ACTOR, payload: source.guid },
      ],
      [target, blocker, source],
      player,
    );

    expect(target.isDisposed()).toBe(merges);
    expect(source.isDisposed()).toBe(merges);
    expect(blocker.picked).toBe('other');
  },
);

it.each([1.5, 0.3, 0])('drops onto a tall deck before the first physics step at pick height %s', async pickHeight => {
  const initial = state(40);
  const thickness = 0.02;
  const surfaceY = 0.05; // Top of the fixture ground.
  const model = CreateBox('deck', { height: thickness });
  model.scaling.y = initial.cards.length;
  const deckY = surfaceY + (thickness * initial.cards.length) / 2;
  const target = new Deck({ ...initial, transformation: { position: [0, deckY, 0] } }, model);
  const source = new Card(
    { ...card('incoming'), transformation: { position: [5, surfaceY + thickness / 2, 0] } },
    CreateBox('incoming', { height: thickness }),
  );
  const scene = source.scene;

  const player = client();
  player.pickHeight = pickHeight;
  await new ActionHandler().handleActions(
    [
      { type: ClientAction.PICK_ACTOR, payload: source.guid },
      { type: ClientAction.MOVE_ACTOR, payload: { guid: source.guid, position: [-5, 0] } },
      { type: ClientAction.RELEASE_ACTOR, payload: source.guid },
    ],
    [target, source],
    player,
  );

  expect(scene.actors).toHaveLength(1);
  const [merged] = scene.actors;
  expect(merged).toBeInstanceOf(Deck);
  expect((merged as Deck).toState().cards.map(item => item.guid)).toEqual([
    ...initial.cards.map(item => item.guid),
    source.guid,
  ]);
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

it.each(['loose first', 'deck first'] as const)(
  'keeps singleton identities unique while a loose card is still loading, %s',
  async order => {
    const loose = { ...card('card-0'), faceURL: 'loose-face' };
    const singleton = state(1);
    const succeeded = vi.fn();
    let finishMetadata!: (value: null) => void;
    const metadata = new Promise<null>(resolve => (finishMetadata = resolve));
    vi.mocked(Loader.fetchFile).mockImplementation(url => (url === loose.faceURL ? metadata : Promise.resolve(null)));
    const loading = new SimulationFactory().create(
      { actorStates: order === 'loose first' ? [loose, singleton] : [singleton, loose] },
      undefined,
      succeeded,
    );
    try {
      // The loose card has not claimed its GUID yet when the singleton normalizes.
      await vi.waitFor(() => {
        expect(Loader.fetchFile).toHaveBeenCalledWith(loose.faceURL);
        expect(succeeded).toHaveBeenCalledWith(singleton);
      });
      finishMetadata(null);
      const sim = await loading;
      const actors = sim.toState().actorStates!;
      expect(actors).toHaveLength(2);
      expect(actors.every(actor => actor.type === ActorType.CARD)).toBe(true);
      expect(actors.find(actor => actor.type === ActorType.CARD && actor.faceURL === loose.faceURL)?.guid).toBe(
        loose.guid,
      );
      expect(new Set(actors.map(actor => actor.guid)).size).toBe(actors.length);
    } finally {
      finishMetadata(null);
      (await loading).dispose();
    }
  },
);

it.each([true, false])('restores a singleton deck with the saved deck sleep state (%s)', async sleeping => {
  const saved = state(1);
  saved.sleeping = sleeping;
  saved.cards[0].sleeping = !sleeping;
  saved.transformation = { position: [0, 10, 0] };

  const remainder = await ServerActorBuilder.build(saved);

  expect(remainder).toBeInstanceOf(Card);
  expect(remainder?.sleeping).toBe(sleeping);
});

it('lets a live remainder fall even if its card was asleep before the merge', async () => {
  const saved = state(2);
  saved.cards[0].sleeping = true;
  saved.transformation = { position: [0, 10, 0] };
  const deck = fixtures.deck(saved);

  const drawn = await deck.pickItem('drawer', 1);
  const remainder = deck.scene.actors.find((actor): actor is Card => actor instanceof Card && actor !== drawn);

  expect(remainder).toBeInstanceOf(Card);
  expect(remainder?.sleeping).toBe(false);
});

it('publishes the collider aspect ratio when face metadata is missing', async () => {
  const loose = await Card.fromState({ ...card('loose'), cols: 2 });
  const deck = await Deck.fromState(state(2));
  expect(loose!.toState().faceAspectRatio).toBeCloseTo(loose!.model.scaling.x / 1.6);
  expect(deck!.toState().cards.at(-1)?.faceAspectRatio).toBeCloseTo(deck!.model.scaling.x / 1.6);
});

it('keeps saved card widths through deck loading and collapse when face metadata is unavailable', async () => {
  const saved = state(2);
  saved.cards[0].faceAspectRatio = 0.5;
  saved.cards[1].faceAspectRatio = 0.75;
  const deck = (await Deck.fromState(saved))!;
  const scene = deck.scene;
  expect(deck.toState().cards.map(item => item.faceAspectRatio)).toEqual([0.5, 0.75]);
  expect(deck.model.scaling.x).toBeCloseTo(1.2);

  const drawn = await deck.pickItem('drawer', 1);
  const remainder = scene.actors.find(actor => actor !== drawn)!;
  expect(drawn!.model.scaling.x).toBeCloseTo(1.2);
  expect(remainder.model.scaling.x).toBeCloseTo(0.8);
});

it.each(['import', 'draw'] as const)('preserves face-down remainder width after %s normalization', async operation => {
  // A square atlas split into two columns has rectangular face cells.
  // Redacting it to the square back must not change the card's public width.
  vi.mocked(Loader.fetchFile).mockResolvedValue({
    mime: MimeType.PNG,
    url: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aD1sAAAAASUVORK5CYII=',
  });
  const original = state(operation === 'import' ? 1 : 2);
  original.cards = original.cards.map(card => ({ ...card, cols: 2 }));
  original.transformation = { rotation: [Math.PI, 0, 0] };
  const source = await ServerActorBuilder.build(original);
  const drawn = source instanceof Deck ? await source.pickItem('holder', 1) : null;
  const remainder = source!.scene.actors.find(actor => actor !== drawn && actor instanceof Card)!;
  expect(remainder).toBeInstanceOf(Card);
  if (operation === 'draw') {
    expect(drawn).toBeInstanceOf(Card);
    expect((drawn!.toState() as CardState).faceAspectRatio).toBeCloseTo(0.5);
  }
  const publicState = redactCardFace(remainder.toState() as CardState, 'observer', null) as CardState;
  expect(publicState).toMatchObject({ faceURL: 'back', cols: 1, rows: 1, sequence: 0 });
  expect(publicState.faceAspectRatio).toBeCloseTo(0.5);
});

it('keeps both face-down cards private in the merged deck sent to an observer', async () => {
  const hidden = (guid: string, y: number) =>
    new Card(
      {
        ...card(guid),
        faceURL: `private-${guid}.png`,
        cols: 4,
        rows: 2,
        sequence: 5,
        transformation: { position: [0, y, 0], rotation: [Math.PI, 0, 0] },
      },
      CreateBox(guid, { size: 1 }),
    );
  const target = hidden('target', 0);
  const source = hidden('source', 3);
  const player = client();
  const observer = new Client({ code: 'observer', roleId: 1, userId: 2, username: 'Observer' });
  source.pick(player.code, player.pickHeight);
  const actors = () => source.scene.actors as ServerBase[];
  const snapshot = () => ({ actorStates: actors().map(actor => actor.toState() as UnknownActorState) });
  const broadcaster = new ActionBuilder();
  broadcaster.sim = {
    get actors() {
      return actors();
    },
  };
  broadcaster.getSimActions(snapshot());

  await new ActionHandler().handleActions(
    [{ type: ClientAction.RELEASE_ACTOR, payload: source.guid }],
    [target, source],
    player,
  );
  const messages = observer.prepareMessage(null, broadcaster.getSimActions(snapshot()));
  const spawn = messages.find(message => message.type === ServerAction.SPAWN_ACTOR);
  expect(spawn?.payload).toMatchObject({ type: ActorType.DECK });
  const deck = spawn!.payload as DeckState;
  expect(deck.cards).toHaveLength(2);
  expect(
    (actors()[0] as Deck)
      .toState()
      .cards.map(item => item.faceURL)
      .sort(),
  ).toEqual(['private-source.png', 'private-target.png']);
  // A deck created from a card must not leak its old grid at the root either.
  expect.soft(deck).not.toHaveProperty('faceURL');
  for (const item of deck.cards) {
    expect.soft(item).toMatchObject({ faceURL: 'back', cols: 1, rows: 1, sequence: 0 });
  }
});

it.each([
  { startX: 0, dx: 5, merge: false },
  { startX: 5, dx: -5, merge: true },
])('uses the last move before release in one batch (start X $startX, delta $dx)', async ({ startX, dx, merge }) => {
  const target = fixtures.deck(state(3));
  const source = new Card(
    { ...card('incoming'), transformation: { position: [startX, 3, 0] } },
    CreateBox('incoming', { size: 1 }),
  );
  const player = client();
  source.pick(player.code, player.pickHeight);
  // No physics tick between messages. The last simulated pose is still at startX.
  await new ActionHandler().handleActions(
    [
      { type: ClientAction.MOVE_ACTOR, payload: { guid: source.guid, position: [dx, 0] } },
      { type: ClientAction.RELEASE_ACTOR, payload: source.guid },
    ],
    [target, source],
    player,
  );
  const actors = source.scene.actors;
  if (merge) {
    expect(actors).toHaveLength(1);
    expect(actors[0]).toBeInstanceOf(Deck);
    expect((actors[0] as Deck).toState().cards.map(item => item.guid)).toEqual([
      'card-0',
      'card-1',
      'card-2',
      'incoming',
    ]);
  } else {
    expect(actors).toHaveLength(2);
    expect(source.isDisposed()).toBe(false);
    expect(source.picked).toBeNull();
    expect(source.position.x).toBeCloseTo(startX + dx);
    expect(target.size).toBe(3);
  }
});

it('does not duplicate a singleton bag draw when another player drops a card during normalization', async () => {
  const bag = fixtures.bag({ type: ActorType.BAG, guid: 'bag', name: 'Bag', containedObjects: [state(1)] });
  const incoming = new Card(
    { ...card('incoming'), transformation: { position: [0, 3, 0] } },
    CreateBox('incoming', { size: 1 }),
  );
  const player = client();
  incoming.pick(player.code, player.pickHeight);
  const actors = () => bag.scene.actors as ServerBase[];
  let signalPending!: () => void;
  let finishMetadata!: (value: null) => void;
  const pending = new Promise<void>(resolve => (signalPending = resolve));
  const metadata = new Promise<null>(resolve => (finishMetadata = resolve));
  vi.mocked(Loader.fetchFile).mockImplementation(() => {
    if (!actors().some(actor => actor instanceof Deck)) return Promise.resolve(null);
    signalPending();
    return metadata;
  });

  const draw = bag.pickItem('drawer', 1);
  // An atomic draw can finish without ever exposing an intermediate deck.
  await Promise.race([pending, draw]);
  try {
    await new ActionHandler().handleActions(
      [{ type: ClientAction.RELEASE_ACTOR, payload: incoming.guid }],
      actors(),
      player,
    );
  } finally {
    finishMetadata(null);
  }
  const drawn = await draw;

  expect(bag.size).toBe(0);
  expect(drawn).toBeInstanceOf(Card);
  expect(drawn!.picked).toBe('drawer');
  expect(
    actors()
      .filter(actor => actor instanceof Card)
      .map(actor => actor.guid)
      .sort(),
  ).toEqual(['card-0', 'incoming']);
  expect(actors().some(actor => actor instanceof Deck)).toBe(false);
});

it('can draw the card behind an empty deck in a saved finite bag', async () => {
  const sim = await new SimulationFactory().create({
    actorStates: [
      {
        type: ActorType.BAG,
        guid: 'bag',
        name: 'Bag',
        containedObjects: [card('reachable'), state(0)],
      },
    ],
  });
  try {
    const player = client();
    const handler = new ActionHandler();
    // Allow either load-time removal or discarding the empty deck on the first draw.
    const draw = () => handler.handleActions([{ type: ClientAction.PICK_ITEM, payload: 'bag' }], sim.actors, player);
    await draw();
    if (!sim.actors.some(actor => actor instanceof Card)) await draw();
    const drawn = sim.actors.find(actor => actor instanceof Card);
    expect(drawn?.guid).toBe('reachable');
    expect(drawn?.picked).toBe(player.code);
    expect(sim.toState().actorStates!.find(actor => actor.guid === 'bag')).toMatchObject({ containedObjects: [] });
  } finally {
    sim.dispose();
  }
});

it('only reveals the exposed deck face across flips and face-down draws', () => {
  const observer = client();
  const builder = new ActionBuilder();
  builder.sim = { actors: [{ guid: 'deck', picked: null }] };
  const deck = state(4);
  const update = (pitch: number) => {
    deck.transformation = { rotation: [pitch, 0, 0] };
    const actions = builder.getSimActions({ actorStates: [deck] });
    return observer.prepareMessage(null, actions).find(action => action.type === ServerAction.RERENDER_DECK)?.payload;
  };
  expect(update(0)).toBeUndefined();
  expect(update(Math.PI)).toMatchObject({ grid: { faceURL: 'back' } });
  deck.cards.shift();
  const hidden = update(Math.PI);
  expect(hidden?.grid.faceURL).toBe('back');
  expect(hidden?.cards.map(item => item.faceURL)).toEqual(['back', 'back', 'back']);
  expect(update(Math.PI)).toBeUndefined();
  const visible = update(0);
  expect(visible?.grid.faceURL).toBe('face');
  expect(visible?.cards.map(item => item.faceURL)).toEqual(['back', 'back', 'face']);
  expect(deck.cards.map(item => item.faceURL)).toEqual(['face', 'face', 'face']);
});

it.each(['release', 'disconnect', 'draw'] as const)(
  'isolates a transferred card from another tab holding the surviving deck on %s',
  async action => {
    const deck = fixtures.deck(state(4));
    const first = client();
    const second = client();
    const handler = new ActionHandler();
    const actors = () => deck.scene.actors as ServerBase[];
    await handler.handleActions(
      [
        { type: ClientAction.PICK_ACTOR, payload: deck.guid, dragId: 'first/1' },
        { type: ClientAction.PICK_ITEM, payload: deck.guid, dragId: 'first/1' },
      ],
      actors(),
      first,
    );
    const drawn = actors().find(actor => actor.heldFromGuid === deck.guid)!;
    expect(drawn.dragId).toBe('first/1');
    await handler.handleActions(
      [{ type: ClientAction.PICK_ACTOR, payload: deck.guid, dragId: 'second/1' }],
      actors(),
      second,
    );
    expect(deck.dragId).toBe('second/1');

    if (action === 'disconnect') handler.releaseHeld(first, actors());
    else if (action === 'draw') {
      await handler.handleActions(
        [{ type: ClientAction.PICK_ITEM, payload: deck.guid, dragId: 'first/1' }],
        actors(),
        first,
      );
      expect(deck.size).toBe(3);
      expect(drawn.dragId).toBe('first/1');
    } else {
      await handler.handleActions([{ type: ClientAction.RELEASE_ACTOR, payload: deck.guid }], actors(), first);
    }
    expect(deck.dragId).toBe('second/1');
    if (action !== 'draw') expect(drawn.picked).toBeNull();
  },
);

it('keeps the original tab holding the remainder when another tab draws the penultimate card', async () => {
  const deck = fixtures.deck(state(2));
  const first = client();
  const second = client();
  const handler = new ActionHandler();
  const actors = () => deck.scene.actors as ServerBase[];
  await handler.handleActions(
    [{ type: ClientAction.PICK_ACTOR, payload: deck.guid, dragId: 'first/1' }],
    actors(),
    first,
  );
  await handler.handleActions(
    [{ type: ClientAction.PICK_ITEM, payload: deck.guid, dragId: 'second/1' }],
    actors(),
    second,
  );
  expect(actors().find(actor => actor.guid === 'card-1')?.dragId).toBe('second/1');
  handler.releaseHeld(second, actors());
  expect(actors().find(actor => actor.guid === 'card-0')?.dragId).toBe('first/1');
});

it.each([ClientAction.FLIP, ClientAction.CW, ClientAction.CCW] as const)(
  'preserves a held %s across the owner’s deck-to-card handoff while loading',
  async type => {
    const deck = fixtures.deck(state(3));
    const owner = client();
    const handler = new ActionHandler();
    const actors = () => deck.scene.actors as ServerBase[];
    let finish!: (mesh: ReturnType<typeof CreateBox>) => void;
    vi.spyOn(Loader, 'loadMesh').mockReturnValueOnce(new Promise(resolve => (finish = resolve)));
    const drawing = handler.handleActions(
      [
        { type: ClientAction.PICK_ACTOR, payload: deck.guid, dragId: 'owner/1' },
        { type: ClientAction.PICK_ITEM, payload: deck.guid, dragId: 'owner/1' },
      ],
      actors(),
      owner,
    );
    await handler.handleActions([{ type, payload: deck.guid }], actors(), owner);
    const rotation =
      type === ClientAction.FLIP
        ? Quaternion.RotationAxis(Vector3.Right(), Math.PI)
        : Quaternion.RotationAxis(Vector3.Up(), type === ClientAction.CW ? owner.rotationStep : -owner.rotationStep);
    finish(CreateBox('drawn', { size: 1 }, deck.scene));
    await drawing;

    const held = actors().find(actor => actor.picked === owner.code)!;
    expect(held).toBeInstanceOf(Card);
    expect(held.heldFromGuid).toBe(deck.guid);
    expect(Math.abs(Quaternion.Dot(held.__targetRotation!, rotation))).toBeCloseTo(1, 6);
    expect(held.flipped).toBe(type === ClientAction.FLIP);
  },
);

it('redacts a deck turned face down by physics when the save omitted Euler rotation', () => {
  const deck = fixtures.deck(state(2));
  deck.rotationQuaternion!.copyFrom(Quaternion.RotationAxis(Vector3.Right(), Math.PI));
  deck.model.computeWorldMatrix(true);
  expect(deck.model.up.y).toBeLessThan(-0.99);
  const snapshot = redactCardFace(deck.toState());
  expect(snapshot).toMatchObject({ cards: [{ faceURL: 'back' }, { faceURL: 'back' }] });
});

it('keeps both cards face down when splitting a physics-rotated deck', async () => {
  const deck = fixtures.deck(state(2));
  deck.rotationQuaternion!.copyFrom(Quaternion.RotationAxis(Vector3.Right(), Math.PI));
  deck.model.computeWorldMatrix(true);
  const scene = deck.scene;
  const drawn = await deck.pickItem('drawer', 1);
  expect(drawn?.guid).toBe('card-0');
  expect(scene.actors).toHaveLength(2);
  for (const actor of scene.actors) {
    actor.model.computeWorldMatrix(true);
    expect(actor.model.up.y).toBeLessThan(-0.99);
  }
});

it('hides the physics-rotated card from a loaded singleton deck on a later join', async () => {
  const loose = await ServerActorBuilder.build(state(1));
  expect(loose).toBeInstanceOf(Card);
  loose!.rotationQuaternion!.copyFrom(Quaternion.RotationAxis(Vector3.Right(), Math.PI));
  loose!.model.computeWorldMatrix(true);
  expect(loose!.model.up.y).toBeLessThan(-0.99);
  expect(redactCardFace(loose!.toState() as CardState)).toMatchObject({ faceURL: 'back' });
});

it.each([
  { initialRotation: 0, expected: 'card-0', topFace: 'back' },
  { initialRotation: Math.PI, expected: 'card-2', topFace: 'face' },
])(
  'draws $expected from the newly exposed end immediately after a flipped deck hands off its hold',
  async ({ initialRotation, expected, topFace }) => {
    const deck = fixtures.deck({ ...state(3), transformation: { rotation: [initialRotation, 0, 0] } });
    deck.model.computeWorldMatrix(true);
    const owner = client();
    const handler = new ActionHandler();
    const actors = () => deck.scene.actors as ServerBase[];
    await handler.handleActions(
      [
        { type: ClientAction.PICK_ACTOR, payload: deck.guid, dragId: 'owner/1' },
        { type: ClientAction.FLIP, payload: deck.guid },
        { type: ClientAction.PICK_ITEM, payload: deck.guid, dragId: 'owner/1' },
      ],
      actors(),
      owner,
    );
    expect(deck.picked).toBeNull();
    expect(redactCardFace(deck.toState())).toMatchObject({ cards: [{ faceURL: 'back' }, { faceURL: topFace }] });

    // A second socket can send a draw before the next scene render.
    const second = await deck.pickItem('other', 1);
    expect(second?.guid).toBe(expected);
  },
);

it.each([false, true])('drops a failed draw onto its original support only (replaced=%s)', async replaced => {
  const deck = fixtures.deck(state(3));
  const scene = deck.scene;
  const support = () => new Card(card('support'), CreateBox('support', {}, scene));
  const original = support();
  deck.position.y = 2;
  deck.pick('owner', 1);
  vi.spyOn(Loader, 'loadMesh').mockResolvedValueOnce(null);
  const pending = deck.pickItem('owner', 1);
  expect(deck.releasePendingDraw()).toBe(true);
  if (replaced) original.dispose();
  const target = replaced ? support() : original;
  await pending;

  expect(target.isDisposed()).toBe(!replaced);
  expect(deck.isDisposed()).toBe(!replaced);
  const remaining = scene.actors.find(actor => actor instanceof Deck);
  expect(remaining?.size).toBe(replaced ? 3 : 4);
});

it.each([false, true])('returns a card while another draw is still loading (fails=%s)', async fails => {
  const deck = fixtures.deck(state(4));
  const scene = deck.scene;
  deck.pick('owner', 1);
  const first = deck.pickItem('owner', 1);
  deck.releasePendingDraw();
  let finish!: () => void;
  vi.spyOn(Loader, 'loadMesh').mockImplementationOnce(
    () => new Promise(resolve => (finish = () => resolve(fails ? null : CreateBox('other', {}, scene)))),
  );
  const second = deck.pickItem('other', 1);
  await first;
  finish();
  await second;
  const remaining = scene.actors.find(actor => actor instanceof Deck);
  const expected = fails ? ['card-0', 'card-1', 'card-2', 'card-3'] : ['card-0', 'card-1', 'card-3'];
  expect(remaining?.toState().cards.map(item => item.guid)).toEqual(expected);
  expect(scene.actors).toHaveLength(fails ? 1 : 2);
});

it.each([false, true])('returns to the physical top after a flip with a prior pending draw (fails=%s)', async fails => {
  const deck = fixtures.deck(state(4));
  const scene = deck.scene;
  let finish!: () => void;
  vi.spyOn(Loader, 'loadMesh').mockImplementationOnce(
    () => new Promise(resolve => (finish = () => resolve(fails ? null : CreateBox('other', {}, scene)))),
  );
  const first = deck.pickItem('other', 1);
  deck.pick('owner', 1);
  deck.flip();
  const second = deck.pickItem('owner', 1);
  deck.releasePendingDraw();
  await second;
  finish();
  await first;
  const remaining = scene.actors.find(actor => actor instanceof Deck);
  const expected = fails ? ['card-2', 'card-0', 'card-1', 'card-3'] : ['card-2', 'card-0', 'card-1'];
  expect(remaining?.toState().cards.map(item => item.guid)).toEqual(expected);
});

it.each(['handoff', 'loose', 'deck'] as const)('accepts a %s drop over a deck with a pending draw', async kind => {
  const deck = fixtures.deck(state(4));
  const scene = deck.scene;
  const owner = client();
  let finish!: () => void;
  vi.spyOn(Loader, 'loadMesh').mockImplementationOnce(() => new Promise(resolve => (finish = () => resolve(null))));
  const competing = deck.pickItem('other', 1);
  let source: ServerBase;
  if (kind === 'handoff') {
    deck.pick(owner.code, 1);
    source = (await deck.pickItem(owner.code, 1))!;
  } else {
    source =
      kind === 'loose'
        ? new Card(card('loose'), CreateBox('loose', {}, scene))
        : fixtures.deck({ ...state(2), guid: 'incoming', cards: [card('one'), card('two')] });
    source.position.y = 4;
    source.pick(owner.code, 1);
  }
  await new ActionHandler().handleActions(
    [{ type: ClientAction.RELEASE_ACTOR, payload: source.guid }],
    scene.actors as ServerBase[],
    owner,
  );
  finish();
  await competing;
  const expected = {
    handoff: ['card-0', 'card-1', 'card-3', 'card-2'],
    loose: ['card-0', 'card-1', 'card-2', 'card-3', 'loose'],
    deck: ['card-0', 'card-1', 'card-2', 'card-3', 'one', 'two'],
  };
  expect(deck.toState().cards.map(item => item.guid)).toEqual(expected[kind]);
  expect(scene.actors).toHaveLength(1);
});

it.each([false, true])('merges a released remainder after a concurrent draw (fails=%s)', async fails => {
  const deck = fixtures.deck(state(3));
  const scene = deck.scene;
  new Card(card('support'), CreateBox('support', {}, scene));
  deck.position.y = 3;
  const owner = client();
  deck.pick(owner.code, 1);
  if (fails) vi.spyOn(Loader, 'loadMesh').mockResolvedValueOnce(null);
  const draw = deck.pickItem('other', 1);
  await new ActionHandler().handleActions(
    [{ type: ClientAction.RELEASE_ACTOR, payload: deck.guid }],
    scene.actors as ServerBase[],
    owner,
  );
  await draw;
  const merged = scene.actors.find(actor => actor instanceof Deck);
  const expected = fails ? ['support', 'card-0', 'card-1', 'card-2'] : ['support', 'card-0', 'card-1'];
  expect(merged?.toState().cards.map(item => item.guid)).toEqual(expected);
});

it.each([false, true])('orders overlapping returns by release time (reverse builds=%s)', async reverse => {
  const deck = new Deck(state(4), CreateBox('deck', { height: 0.02 }));
  deck.position.y = 3;
  const scene = deck.scene;
  const finish: (() => void)[] = [];
  vi.spyOn(Loader, 'loadMesh').mockImplementation(
    () => new Promise(resolve => finish.push(() => resolve(CreateBox('drawn', {}, scene)))),
  );
  const draws = ['one', 'two'].map(player => {
    deck.pick(player, 1);
    const draw = deck.pickItem(player, 1);
    deck.releasePendingDraw();
    return draw;
  });
  for (const index of reverse ? [1, 0] : [0, 1]) {
    finish[index]();
    await draws[index];
  }
  const merged = scene.actors.find(actor => actor instanceof Deck);
  expect(merged?.toState().cards.map(item => item.guid)).toEqual(['card-0', 'card-1', 'card-3', 'card-2']);
});

it.each([-0.0001, 0.0001])(
  'preserves the facing of a nearly vertical deck through release (offset=%s)',
  async offset => {
    const deck = fixtures.deck(state(3));
    const scene = deck.scene;
    new Card(card('support'), CreateBox('support', {}, scene));
    deck.position.y = 3;
    deck.rotationQuaternion = Quaternion.RotationAxis(Vector3.Right(), Math.PI / 2 + offset);
    deck.computeWorldMatrix(true);
    const owner = client();
    deck.pick(owner.code, 1);
    await new ActionHandler().handleActions(
      [{ type: ClientAction.RELEASE_ACTOR, payload: deck.guid }],
      scene.actors as ServerBase[],
      owner,
    );
    const merged = scene.actors.find(actor => actor instanceof Deck);
    const order = ['card-0', 'card-1', 'card-2'];
    if (offset > 0) order.reverse();
    expect(merged?.toState().cards.map(item => item.guid)).toEqual(['support', ...order]);
  },
);

it.each(['deck', 'card'] as const)('persists tiny %s rotations that change the exposed face', kind => {
  const actor: ServerBase = kind === 'deck' ? fixtures.deck(state(3)) : new Card(card('loose'), CreateBox('card'));
  for (const sign of [-1, 1]) {
    actor.rotationQuaternion = Quaternion.RotationAxis(Vector3.Forward(), Math.PI / 2 + sign * 0.0001);
    const previous = actor.toState();
    actor.rotationQuaternion = Quaternion.RotationAxis(Vector3.Forward(), Math.PI / 2 - sign * 0.0001);
    const broadcast = new ActionBuilder().getActorRotationUpdate(previous, actor.toState());
    expect(broadcast).not.toBeNull();
    expect(actor.toStateUpdate(previous)?.transformation?.rotation).toEqual(broadcast);
  }
});

it.each([false, true])('preserves individual scales after a merged deck reloads (flipped=%s)', async flipped => {
  const support = new Card(card('support'), CreateBox('support'));
  const source = new Card(card('incoming'), CreateBox('incoming'));
  const scene = source.scene;
  source.scaling.set(2, 1, 2);
  source.position.y = 3;
  const owner = client();
  source.pick(owner.code, 1);
  await new ActionHandler().handleActions(
    [{ type: ClientAction.RELEASE_ACTOR, payload: source.guid }],
    [source, support],
    owner,
  );
  const merged = scene.actors.find(actor => actor instanceof Deck)!;
  const saved = structuredClone(merged.toState());
  merged.dispose();
  const restored = (await Deck.fromState(saved))!;
  if (flipped) restored.rotationQuaternion = Quaternion.RotationAxis(Vector3.Right(), Math.PI);
  await restored.pickItem('other', 1);
  expect(scene.actors.find(actor => actor.guid === 'incoming')?.scaling.asArray()).toEqual([2, 1, 2]);
  expect(scene.actors.find(actor => actor.guid === 'support')?.scaling.asArray()).toEqual([1, 1, 1]);
});

it.each(['draw', 'collapse', 'load'])('preserves deck facing with a mirrored return scale on %s', async operation => {
  const mirrored: CardState = { ...card('mirrored'), returnScale: [2, -1, 2] };
  const saved = state(2);
  saved.transformation = { rotation: [Math.PI, 0, 0] };
  saved.cards.splice(operation === 'draw' ? 0 : 1, 1, mirrored);
  if (operation === 'load') {
    saved.cards = [mirrored];
    const loaded = (await ServerActorBuilder.build(saved))!;
    expect(redactCardFace(loaded.toState() as CardState)).toMatchObject({ faceURL: 'back' });
    return;
  }
  const deck = fixtures.deck(saved);
  const scene = deck.scene;
  await deck.pickItem('other', 1);
  const extracted = scene.actors.find(actor => actor.guid === mirrored.guid)!;
  expect(redactCardFace(extracted.toState() as CardState)).toMatchObject({ faceURL: 'back' });
});

it.each(['held', 'released', 'remainder'])('keeps mirrored %s cards hidden during a held draw', async operation => {
  const saved = state(2);
  saved.transformation = { rotation: [Math.PI, 0, 0] };
  const mirrored = saved.cards[operation === 'remainder' ? 1 : 0];
  mirrored.returnScale = [2, -1, 2];
  const deck = fixtures.deck(saved);
  deck.computeWorldMatrix(true);
  const scene = deck.scene;
  deck.pick('owner', 1);
  const draw = deck.pickItem('owner', 1);
  deck.move(8, 0);
  if (operation === 'released') deck.releasePendingDraw();
  await draw;
  const actor = scene.actors.find(item => item.guid === mirrored.guid) as ServerBase<CardState>;
  expect(redactCardFace(actor.toState())).toMatchObject({ faceURL: 'back' });
  actor.release();
  expect(redactCardFace(actor.toState())).toMatchObject({ faceURL: 'back' });
});

it('retains the shared singleton GUID when replacing its only reservation', async () => {
  const singleton = state(1);
  singleton.guid = singleton.cards[0].guid;
  const sim = await new SimulationFactory().create({ actorStates: [singleton] });
  try {
    expect(sim.toState().actorStates).toMatchObject([{ type: ActorType.CARD, guid: singleton.guid }]);
  } finally {
    sim.dispose();
  }
});

it.each(['load', 'draw'])('preserves a named singleton in checkpoints after %s', async operation => {
  const saved = state(operation === 'load' ? 1 : 2);
  saved.cards[0].name = 'CardCustom';
  const sim = await new SimulationFactory().create({ actorStates: [saved] });
  try {
    if (operation === 'draw') await (sim.actors[0] as Deck).pickItem('other', 1);
    expect(sim.toState().actorStates?.find(item => item.guid === 'card-0')?.name).toBe('CardCustom');
  } finally {
    sim.dispose();
  }
});

it.each([{ cards: undefined }, { cards: null }, { cards: [null] }])(
  'isolates a malformed deck during room load (cards=$cards)',
  async ({ cards }) => {
    const malformed = { ...state(1), cards } as unknown as DeckState;
    const failed = vi.fn();
    const sim = await new SimulationFactory().create(
      { actorStates: [malformed, card('valid')] },
      undefined,
      undefined,
      failed,
    );
    try {
      expect(failed).toHaveBeenCalledExactlyOnceWith(malformed);
      expect(sim.actors.map(actor => actor.guid)).toEqual(['valid']);
    } finally {
      sim.dispose();
    }
  },
);

it.each(['malformed', 'missing model'])('reserves the GUID of a failed singleton (%s)', async failure => {
  const failed = { ...state(1), guid: 'card-0' };
  const valid = state(1);
  if (failure === 'malformed') {
    Object.assign(failed.cards[0], { type: ActorType.ACTOR });
  } else {
    vi.spyOn(Loader, 'loadMesh').mockResolvedValueOnce(null);
  }
  const rejected = vi.fn();
  const sim = await new SimulationFactory().create({ actorStates: [failed, valid] }, undefined, undefined, rejected);
  try {
    expect(rejected).toHaveBeenCalledExactlyOnceWith(failed);
    expect(sim.actors).toHaveLength(1);
    expect(sim.actors[0].guid).not.toBe(failed.guid);
  } finally {
    sim.dispose();
  }
});

it.each([false, true])('turns a mirrored draw in card space (released=%s)', async released => {
  const saved = state(3);
  saved.cards[2].returnScale = [2, -1, 2];
  const deck = fixtures.deck(saved);
  deck.pick('owner', 1);
  const pending = deck.pickItem('owner', 1);
  deck.rotateCW(Math.PI / 3);
  deck.move(8, 0);
  if (released) deck.releasePendingDraw();
  const drawn = (await pending)!;
  drawn.computeWorldMatrix(true);
  const rotation = released ? drawn.absoluteRotationQuaternion : drawn.__targetRotation!;
  const expected = new Quaternion(0, 0, 1, 0).multiply(Quaternion.RotationAxis(Vector3.Up(), Math.PI / 3));
  expect(Math.abs(Quaternion.Dot(rotation, expected))).toBeCloseTo(1);
});

it.each([false, true, 'idle', 'rollback'])(
  'keeps external returns in release order (destination settles first=%s)',
  async first => {
    const target = new Deck(state(4), CreateBox('target', { height: 0.02 }));
    target.position.y = 2;
    const scene = target.scene;
    const source = new Deck(
      { ...state(3), guid: 'source', cards: [card('a'), card('b'), card('early')] },
      CreateBox('source', { height: 0.02 }, scene),
    );
    source.position.set(8, 3, 0);
    const finish: (() => void)[] = [];
    const loader = vi.spyOn(Loader, 'loadMesh');
    let destinationDraw: Promise<ServerBase | null> | undefined;
    if (first !== 'idle') {
      loader.mockImplementationOnce(() => new Promise(resolve => finish.push(() => resolve(null))));
      destinationDraw = target.pickItem('other', 1);
    }
    loader.mockImplementationOnce(
      () =>
        new Promise(resolve => finish.push(() => resolve(first === 'rollback' ? null : CreateBox('early', {}, scene)))),
    );
    source.pick('owner', 1);
    const incoming = source.pickItem('owner', 1);
    source.move(-8, 0);
    expect(source.releasePendingDraw()).toBe(true);
    const loose = new Card(card('later'), CreateBox('later', {}, scene));
    loose.position.y = 4;
    const player = client();
    loose.pick(player.code, 1);
    await new ActionHandler().handleActions(
      [{ type: ClientAction.RELEASE_ACTOR, payload: loose.guid }],
      scene.actors as ServerBase[],
      player,
    );
    const draws = destinationDraw ? [destinationDraw, incoming] : [incoming];
    const indices = draws.map((_, index) => index);
    if (!first) indices.reverse();
    for (const index of indices) {
      finish[index]();
      await draws[index];
    }
    const merged = scene.actors.find(actor => actor instanceof Deck && actor !== source) as Deck;
    expect(merged.toState().cards.map(item => item.guid)).toEqual([
      'card-0',
      'card-1',
      'card-2',
      'card-3',
      ...(first === 'rollback' ? ['a', 'b'] : []),
      'early',
      'later',
    ]);
  },
);

it('keeps a nearly vertical remainder hidden after physics synchronization', async () => {
  const deck = fixtures.deck(state(2));
  deck.position.y = 10;
  deck.rotationQuaternion = Quaternion.RotationAxis(Vector3.Right(), Math.PI / 2 + 0.0001);
  deck.computeWorldMatrix(true);
  const scene = deck.scene;
  vi.spyOn(scene.getEngine(), 'getDeltaTime').mockReturnValue(1000 / 60);
  const drawn = (await deck.pickItem('drawer', 1))!;
  drawn.position.x = 8;
  const remainder = scene.actors.find(actor => actor.guid === 'card-1') as ServerBase<CardState>;
  expect(redactCardFace(remainder.toState())).toMatchObject({ faceURL: 'back' });
  scene.render();
  scene.render();
  expect(redactCardFace(remainder.toState())).toMatchObject({ faceURL: 'back' });
});

it('publishes distinct stable identities for loose cards sharing a saved GUID', async () => {
  const left = card('shared');
  const right = {
    ...card('shared'),
    faceURL: 'second',
    transformation: { position: [8, 2, 0] as [number, number, number] },
  };
  const factory = new SimulationFactory();
  const sim = await factory.create({ actorStates: [left, right] });
  try {
    const snapshot = sim.toState();
    const identities = (save: SimulationStateSave) =>
      save.actorStates?.map(actor => [actor.guid, actor.transformation?.position?.[0]]).sort();
    expect(new Set(snapshot.actorStates?.map(actor => actor.guid)).size).toBe(2);
    expect(right.guid).toBe('shared');
    const reloaded = await factory.create(snapshot);
    try {
      expect(identities(reloaded.toState())).toEqual(identities(snapshot));
    } finally {
      reloaded.dispose();
    }
  } finally {
    sim.dispose();
  }
});

it.each(['#card1', '', 'x'.repeat(65)])(
  'keeps promoted cards visible and addressable with imported GUID "%s"',
  async guid => {
    for (const count of [1, 2]) {
      const saved = state(count);
      saved.cards.forEach(item => (item.guid = guid));
      const sim = await new SimulationFactory().create({ actorStates: [saved] });
      try {
        if (count === 2) await (sim.actors[0] as Deck).pickItem('drawer', 1);
        const cards = sim.toState().actorStates!;
        expect(cards).toHaveLength(count);
        for (const item of cards) {
          expect(parseClientActions([{ type: ClientAction.PICK_ACTOR, payload: item.guid }])).toHaveLength(1);
        }
      } finally {
        sim.dispose();
      }
    }
  },
);

it.each(['x', 'z'])('keeps a hover draw hidden after restoring a mirrored %s scale', async axis => {
  const saved = state(3);
  saved.transformation = { rotation: [0, 0, Math.PI] };
  saved.cards[0].returnScale = axis === 'x' ? [-1, 1, 1] : [1, 1, -1];
  const deck = fixtures.deck(saved);
  const drawn = (await deck.pickItem('drawer', 1)) as ServerBase<CardState>;
  expect(redactCardFace(drawn.toState())).toMatchObject({ faceURL: 'back' });
  drawn.release();
  expect(redactCardFace(drawn.toState())).toMatchObject({ faceURL: 'back' });
  drawn.rotateCW(Math.PI / 3);
  drawn.pick('drawer', 1);
  drawn.release();
  expect(redactCardFace(drawn.toState())).toMatchObject({ faceURL: 'back' });
});

it('keeps hidden card names in saves but out of observer snapshots', () => {
  const saved = {
    ...card('id'),
    name: 'Ace of Spades',
    transformation: { rotation: [Math.PI, 0, 0] as [number, number, number] },
  };
  const actor = new Card(saved, CreateBox('card', {}));
  const snapshot = actor.toState();
  expect(redactCardFace(snapshot, 'guest', 'owner').name).toBe('id');
  expect(redactCardFace(snapshot, 'owner', 'owner').name).toBe(saved.name);
  expect(snapshot.name).toBe(saved.name);
});

it('keeps the bottom of a resized pending deck stable across physics steps', async () => {
  const target = new Deck(state(4), CreateBox('target', { height: 0.02 }));
  const scene = target.scene;
  vi.spyOn(scene.getEngine(), 'getDeltaTime').mockReturnValue(1000 / 60);
  target.position.y = 3;
  target.body.setGravityFactor(0);
  scene.render();
  scene.render();
  let finish!: () => void;
  vi.spyOn(Loader, 'loadMesh').mockImplementationOnce(() => new Promise(resolve => (finish = () => resolve(null))));
  const draw = target.pickItem('other', 1);
  try {
    target.model.computeWorldMatrix(true);
    const bottom = target.model.getBoundingInfo().boundingBox.minimumWorld.y;
    const source = new Deck({ ...state(50), guid: 'stack' }, CreateBox('source', { height: 0.02 }, scene));
    source.position.y = 6;
    const owner = client();
    source.pick(owner.code, 1);
    await new ActionHandler().handleActions(
      [{ type: ClientAction.RELEASE_ACTOR, payload: source.guid }],
      scene.actors as ServerBase[],
      owner,
    );
    expect(target.size).toBe(53);
    scene.render();
    scene.render();
    target.model.computeWorldMatrix(true);
    expect(target.model.getBoundingInfo().boundingBox.minimumWorld.y).toBeCloseTo(bottom, 4);
  } finally {
    finish();
    await draw;
  }
});
