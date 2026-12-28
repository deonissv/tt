import { CreateBox, Quaternion, Vector3 } from '@babylonjs/core';
import { Loader } from '@tt/loader';
import { ActorType, type CardState } from '@tt/states';
import { useActorFixtures } from '../../../test/actor-fixtures';
import { Card, Deck } from '../actors';
import { ServerActorBuilder } from '../serverActorBuilder';
import { normalizeDeck, returnCards } from './card-deck';

const card = (guid: string): CardState => ({
  type: ActorType.CARD,
  guid,
  name: guid,
  faceURL: `${guid}.png`,
  backURL: 'back.png',
  cols: 2,
  rows: 2,
  sequence: 1,
});
const fixtures = useActorFixtures();
const single = (guid: string, y = 0) =>
  new Card({ ...card(guid), transformation: { position: [0, y, 0] } }, CreateBox(guid, { size: 1 }));
const deck = (ids: string[]) =>
  fixtures.deck({
    type: ActorType.DECK,
    guid: `deck-${ids.join('-')}`,
    name: 'Deck',
    cards: ids.map(card),
  });
const flip = (actor: Card | Deck) => {
  actor.rotationQuaternion = Quaternion.RotationAxis(Vector3.Right(), Math.PI);
  actor.computeWorldMatrix(true);
  actor.model.computeWorldMatrix(true);
};

describe('card/deck lifecycle', () => {
  beforeEach(() => {
    vi.spyOn(Loader, 'fetchFile').mockResolvedValue(null);
  });
  it.each([0, 1, 2])('normalizes a deck with %s cards', async count => {
    const source = deck(['bottom', 'top'].slice(0, count));
    const before = structuredClone(source.toState());
    await normalizeDeck(source);
    expect(source.isDisposed()).toBe(count < 2);
    const actors = source.scene.actors;
    if (count === 0) expect(actors).toHaveLength(0);
    if (count === 1) {
      expect(actors).toHaveLength(1);
      expect(actors[0]).toBeInstanceOf(Card);
      expect(actors[0].toState()).toMatchObject({
        ...card('bottom'),
        transformation: { position: before.transformation?.position, scale: before.transformation?.scale },
      });
      actors[0].transformation.rotation.forEach(value => expect(value).toBeCloseTo(0));
      expect(actors[0].model.scaling.y).toBe(1);
    }
    if (count === 2) expect(actors).toEqual([source]);
  });

  it('preserves the remaining card data, deck transform, and lock with a unique live identity', async () => {
    const existing = single('same');
    const source = deck(['same']);
    source.position.set(4, 2, -3);
    source.scaling.set(2, 1, 3);
    source.__state.locked = true;
    flip(source);
    await normalizeDeck(source);
    const remainder = source.scene.actors.find(actor => actor !== existing)!;
    expect(remainder.guid).not.toBe(existing.guid);
    expect(remainder.toState()).toMatchObject({
      locked: true,
      faceURL: 'same.png',
      sequence: 1,
      transformation: { position: [4, 2, -3], scale: [2, 1, 3] },
    });
    remainder.computeWorldMatrix(true);
    expect(
      Math.abs(Quaternion.Dot(remainder.absoluteRotationQuaternion, source.absoluteRotationQuaternion)),
    ).toBeCloseTo(1);
    expect(remainder.pickable).toBe(false);
  });

  it('creates only one remainder when normalizations overlap during metadata loading', async () => {
    const source = deck(['last']);
    let finishMetadata!: (value: null) => void;
    vi.mocked(Loader.fetchFile).mockReturnValue(new Promise(resolve => (finishMetadata = resolve)));
    const first = normalizeDeck(source);
    const second = normalizeDeck(source);
    expect(source.isDisposed()).toBe(false);
    finishMetadata(null);
    const results = await Promise.all([first, second]);
    expect(results.filter(result => result instanceof Card)).toHaveLength(1);
    expect(source.scene.actors).toHaveLength(1);
  });

  it.each(['normalize', 'merge'])('continues an active hover lift through %s', async operation => {
    const target = deck(operation === 'normalize' ? ['a'] : ['a', 'b']);
    target.flip();
    target.scene.onAfterPhysicsObservable.notifyObservers(target.scene);
    const anchor = target.__hoverAnchor!.clone();
    target.position.copyFrom(anchor);
    const replacement =
      operation === 'normalize' ? await normalizeDeck(target) : returnCards(single('source', anchor.y + 3));
    expect(replacement?.__hoverAnchor).toEqual(anchor);
    expect(replacement?.body.shape?.isTrigger).toBe(true);
  });

  it('preserves pending movement and rotation when replacing a held deck', async () => {
    const source = deck(['last']);
    source.pick('owner', 3);
    source.move(2, -4);
    source.flip();
    source.rotateCW(Math.PI / 2);
    const position = source.__targetPosition!.clone();
    const rotation = source.__targetRotation!.clone();

    const remainder = await normalizeDeck(source);

    expect(remainder).toBeInstanceOf(Card);
    expect(remainder!.picked).toBe('owner');
    expect(remainder!.pickHeight).toBe(3);
    expect(remainder!.__targetPosition).toEqual(position);
    expect(remainder!.__targetRotation).toEqual(rotation);
    expect(remainder!.flipped).toBe(true);
    expect(remainder!.body.shape!.isTrigger).toBe(true);
    expect(source.isDisposed()).toBe(true);
  });

  it('does not recreate a remainder drawn while its metadata was loading', async () => {
    const source = deck(['last']);
    let finishMetadata!: (value: null) => void;
    vi.mocked(Loader.fetchFile).mockReturnValue(new Promise(resolve => (finishMetadata = resolve)));
    const normalizing = normalizeDeck(source);
    vi.spyOn(ServerActorBuilder, 'build').mockImplementation(state => Promise.resolve(single(state.guid, 2)));
    const drawn = await source.pickItem('player', 1);
    finishMetadata(null);
    await expect(normalizing).resolves.toBeNull();
    expect(source.scene.actors).toEqual([drawn]);
  });

  it.each(['card/card', 'card/deck', 'deck/card', 'deck/deck'])('groups %s without losing card data', pair => {
    const [sourceKind, targetKind] = pair.split('/');
    const target = targetKind === 'card' ? single('target') : deck(['a', 'b']);
    const source = sourceKind === 'card' ? single('source', 2) : deck(['c', 'd']);
    source.position.y = 2;
    const expected = [
      ...(targetKind === 'card' ? ['target'] : ['a', 'b']),
      ...(sourceKind === 'card' ? ['source'] : ['c', 'd']),
    ];
    const result = returnCards(source)!;
    expect(result).toBeInstanceOf(Deck);
    expect(result.toState().cards.map(card => card.guid)).toEqual(expected);
    expect(result.toState().cards.every(card => card.sequence === 1 && card.backURL === 'back.png')).toBe(true);
    expect(result.model.scaling.y).toBe(expected.length);
    expect(target.isDisposed()).toBe(true);
    expect(source.isDisposed()).toBe(true);
    expect(result.scene.actors).toEqual([result]);
    expect(result.guid).not.toBe(target.guid);
    expect(result.guid).not.toBe(source.guid);
  });

  it.each(['normalize', 'group'] as const)(
    'keeps the model centered on its actor away from the origin during %s',
    async operation => {
      const target = deck(operation === 'normalize' ? ['a'] : ['a', 'b']);
      target.position.set(6, 1, -8);
      target.computeWorldMatrix(true);
      target.model.computeWorldMatrix(true);
      const source = single('source', 2);
      source.position.set(6, 2, -8);
      const result = operation === 'normalize' ? await normalizeDeck(target) : returnCards(source);
      expect(result).not.toBeNull();
      result!.computeWorldMatrix(true);
      result!.model.computeWorldMatrix(true);
      const center = result!.model.getBoundingInfo().boundingBox.centerWorld;
      expect(center.x).toBeCloseTo(6);
      expect(center.z).toBeCloseTo(-8);
      expect(result!.model.position.length()).toBeCloseTo(0);
    },
  );

  it('releases both original Havok shapes when merging a card into a deck', () => {
    const target = deck(['a', 'b']);
    const source = single('source', 2);
    const sourceShape = source.body.shape!;
    const targetShape = target.body.shape!;
    const dispose = vi.spyOn(source.hk, 'disposeShape');

    const grouped = returnCards(source)!;

    expect(grouped).toBeInstanceOf(Deck);
    const released = dispose.mock.calls.map(([shape]) => shape);
    expect.soft(released.filter(shape => shape === sourceShape)).toHaveLength(1);
    expect.soft(released.filter(shape => shape === targetShape)).toHaveLength(1);
    expect(released.includes(grouped.body.shape!)).toBe(false);
  });

  it.each([1, 2])('releases the final deck shape when the draw count is %i for a two-card deck', async count => {
    const source = deck(['a', 'b']);
    vi.spyOn(ServerActorBuilder, 'build').mockImplementation(state => Promise.resolve(single(state.guid, 2)));
    const draws = Array.from({ length: count }, (_, index) => source.pickItem(String(index), 1));
    // Draws resize the deck before awaiting the spawned cards. Track the shape
    // still owned by the deck, separately from any shape replaced by resizing.
    const dispose = vi.spyOn(source.body.shape!, 'dispose');

    await Promise.all(draws);

    expect(source.isDisposed()).toBe(true);
    expect(source.scene.actors).toHaveLength(2);
    expect(source.scene.actors.every(actor => actor instanceof Card)).toBe(true);
    expect(dispose).toHaveBeenCalledOnce();
  });

  it('detaches physics observers when grouping disposes the original actors', async () => {
    const target = deck(['a', 'b']);
    const source = single('source', 2);
    const physicsObservers = source.scene.onAfterPhysicsObservable;
    const before = physicsObservers.observers.length;
    const grouped = returnCards(source)!;
    await new Promise<void>(resolve => setTimeout(resolve, 0));
    // Each replacement registers one transform callback and one first-step callback.
    // The originals' transform callbacks must be removed immediately.
    expect(physicsObservers.observers.length).toBe(before);
    expect(target.isDisposed()).toBe(true);
    expect(grouped.isDisposed()).toBe(false);
  });

  it('puts a same-height card at the physical bottom', () => {
    deck(['a', 'b']);
    expect(
      returnCards(single('c'))!
        .toState()
        .cards.map(card => card.guid),
    ).toEqual(['c', 'a', 'b']);
  });

  it('puts a card above a face-down deck at the physical top', () => {
    const target = deck(['a', 'b']);
    flip(target);
    const source = single('c', 2);
    flip(source);
    expect(
      returnCards(source)!
        .toState()
        .cards.map(card => card.guid),
    ).toEqual(['c', 'a', 'b']);
  });

  it('preserves physical top when both decks face up at opposite tilts', () => {
    const target = deck(['a', 'b']);
    const source = deck(['c', 'd']);
    source.position.y = 2;
    source.rotationQuaternion = Quaternion.RotationAxis(Vector3.Right(), Math.PI / 3);
    target.rotationQuaternion = Quaternion.RotationAxis(Vector3.Right(), -Math.PI / 3);
    expect(
      returnCards(source)
        ?.toState()
        .cards.map(item => item.guid),
    ).toEqual(['a', 'b', 'c', 'd']);
  });

  it('reverses incoming order when deck orientations differ', () => {
    deck(['a', 'b']);
    const source = deck(['c', 'd']);
    source.position.y = 2;
    flip(source);
    expect(
      returnCards(source)!
        .toState()
        .cards.map(card => card.guid),
    ).toEqual(['a', 'b', 'd', 'c']);
  });

  it.each(['far', 'below', 'locked target', 'locked source', 'held target', 'non-card'])('ignores %s', reason => {
    const target = reason === 'non-card' ? fixtures.actor() : single('target');
    const source = single('source', 2);
    if (reason === 'far') source.position.x = 5;
    if (reason === 'below') source.position.y = -2;
    if (reason === 'locked target') target.__state.locked = true;
    if (reason === 'locked source') source.__state.locked = true;
    if (reason === 'held target') target.picked = 'other';
    expect(returnCards(source)).toBeNull();
    expect(source.scene.actors).toHaveLength(2);
  });

  it('chooses the highest overlapping target', () => {
    single('low');
    single('high', 1);
    const result = returnCards(single('source', 2))!;
    expect(result.toState().cards.map(card => card.guid)).toEqual(['high', 'source']);
  });

  it.each(['card', 'deck'] as const)('does not merge beside a rotated %s inside its enclosing bounds', kind => {
    const target = kind === 'card' ? single('target') : deck(['a', 'b']);
    target.rotationQuaternion = Quaternion.RotationAxis(Vector3.Up(), Math.PI / 4);
    target.model.computeWorldMatrix(true);
    const source = single('source', 2);
    source.position.set(0.65, 2, 0.65);
    source.scaling.setAll(0.05);

    // The target's world bounds reach +/-0.707 on X and Z, but its rotated
    // footprint ends at X + Z = 0.707. Even this small source is wholly outside.
    const bounds = target.model.getBoundingInfo().boundingBox;
    expect(source.position.x).toBeLessThan(bounds.maximumWorld.x);
    expect(source.position.z).toBeLessThan(bounds.maximumWorld.z);

    expect(returnCards(source) === null).toBe(true);
    expect(source.isDisposed()).toBe(false);
    expect(target.isDisposed()).toBe(false);
    expect(source.scene.actors).toHaveLength(2);
  });

  it.each(['card', 'deck'] as const)('merges above the center of a rotated %s', kind => {
    const target = kind === 'card' ? single('target') : deck(['a', 'b']);
    target.rotationQuaternion = Quaternion.RotationAxis(Vector3.Up(), Math.PI / 4);
    const source = single('source', 2);
    source.scaling.setAll(0.05);

    const grouped = returnCards(source);

    expect(grouped).toBeInstanceOf(Deck);
    expect(grouped!.toState().cards.map(card => card.guid)).toEqual(
      kind === 'card' ? ['target', 'source'] : ['a', 'b', 'source'],
    );
    expect(source.scene.actors).toEqual([grouped]);
  });

  it('waits for all overlapping draws before normalizing, including a failed draw', async () => {
    const source = deck(['a', 'b', 'c']);
    const pending: ((actor: null) => void)[] = [];
    vi.spyOn(ServerActorBuilder, 'build').mockImplementation(() => new Promise(resolve => pending.push(resolve)));
    const first = source.pickItem('one', 1);
    const second = source.pickItem('two', 1);
    expect(source.toState().cards).toHaveLength(1);
    await normalizeDeck(source);
    expect(source.isDisposed()).toBe(false);
    expect(returnCards(single('incoming', 2))).toBeNull();
    pending[1](null);
    await second;
    pending[0](null);
    await first;
    expect(source.toState().cards.map(card => card.guid)).toEqual(['a', 'b', 'c']);
    expect(source.isDisposed()).toBe(false);
  });

  it('removes an empty deck after overlapping successful draws and ignores stale draws', async () => {
    const source = deck(['a', 'b']);
    vi.spyOn(ServerActorBuilder, 'build').mockImplementation(state => Promise.resolve(single(state.guid, 2)));
    const drawn = await Promise.all([source.pickItem('one', 1), source.pickItem('two', 1)]);
    expect(source.isDisposed()).toBe(true);
    expect(drawn.map(card => card?.guid).sort()).toEqual(['a', 'b']);
    expect(source.scene.actors).toHaveLength(2);
    await expect(source.pickItem('one', 1)).resolves.toBeNull();
  });
});
