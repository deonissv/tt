import { CreateBox } from '@babylonjs/core';
import { ActorType, type CardState } from '@tt/states';
import { useActorFixtures } from '../../../test/actor-fixtures';
import { ServerActorBuilder } from '../serverActorBuilder';
import { Card } from './card';
import { Deck } from './deck';

const fixtures = useActorFixtures();

function card(guid: string, faceAspectRatio: number): CardState {
  return {
    type: ActorType.CARD,
    guid,
    name: guid,
    faceURL: 'face.png',
    backURL: 'back.png',
    rows: 1,
    cols: 1,
    sequence: 0,
    faceAspectRatio,
  };
}

it.each([
  { change: 'narrows', initialRatio: 1, nextRatio: 0.5 },
  { change: 'widens', initialRatio: 0.5, nextRatio: 1 },
])('keeps the physics collider aligned when a shuffle $change the deck', ({ initialRatio, nextRatio }) => {
  const deck = fixtures.deck({
    type: ActorType.DECK,
    guid: 'deck',
    name: 'Deck',
    cards: [card('next-top', nextRatio), card('initial-top', initialRatio)],
  });
  vi.spyOn(Math, 'random').mockReturnValue(0);
  deck.pick('owner', 1);
  const previousShape = deck.body.shape!;
  const dispose = vi.spyOn(previousShape, 'dispose');

  // Havok quantizes mesh bounds, so allow its small rounding margin.
  expect(deck.body.shape!.getBoundingBox().extendSize.x * 2).toBeCloseTo(1.6 * initialRatio, 2);

  deck.shuffle();
  deck.model.computeWorldMatrix(true);

  expect(deck.toState().cards.at(-1)?.guid).toBe('next-top');
  const visibleWidth = deck.model.getBoundingInfo().boundingBox.extendSizeWorld.x * 2;
  expect(visibleWidth).toBeCloseTo(1.6 * nextRatio, 2);
  expect(deck.body.shape!.getBoundingBox().extendSize.x * 2).toBeCloseTo(visibleWidth, 2);
  expect(deck.body.shape!.isTrigger).toBe(true);
  expect(deck.body.shape!.material).toEqual(previousShape.material);
  expect(deck.picked).toBe('owner');
  expect(dispose).toHaveBeenCalledOnce();
});

it.each([true, false])('updates the collider when a draw succeeds: %s', async succeeds => {
  const model = CreateBox('deck-model', { width: 1, height: 0.01, depth: 1 });
  model.scaling.y = 3;
  const deck = new Deck(
    {
      type: ActorType.DECK,
      guid: 'deck',
      name: 'Deck',
      cards: [card('bottom', 0.5), card('middle', 0.5), card('top', 1)],
    },
    model,
  );
  vi.spyOn(ServerActorBuilder, 'build').mockImplementation(state => {
    // The collider must shrink before the asynchronous card build completes.
    expect(deck.body.shape!.getBoundingBox().extendSize.x * 2).toBeCloseTo(0.8, 2);
    expect(deck.body.shape!.getBoundingBox().extendSize.y * 2).toBeCloseTo(0.02, 2);
    if (state.type !== ActorType.CARD) throw new Error('Expected a drawn card');
    return Promise.resolve(succeeds ? new Card(state, CreateBox('drawn-card', { size: 1 })) : null);
  });

  const drawn = await deck.pickItem('drawer', 1);
  deck.model.computeWorldMatrix(true);

  expect(drawn === null).toBe(!succeeds);
  expect(deck.size).toBe(succeeds ? 2 : 3);
  const bounds = deck.model.getBoundingInfo().boundingBox;
  const collider = deck.body.shape!.getBoundingBox();
  expect(bounds.extendSizeWorld.x * 2).toBeCloseTo(succeeds ? 0.8 : 1.6, 2);
  expect(collider.extendSize.x).toBeCloseTo(bounds.extendSizeWorld.x, 2);
  // Thin meshes can gain up to one Havok quantization step in their bounds.
  expect(Math.abs(collider.extendSize.y - bounds.extendSizeWorld.y)).toBeLessThan(0.001);
  expect(deck.defaultY).toBeCloseTo(collider.extendSize.y, 3);
  expect(deck.body.shape!.isTrigger).toBe(false);
});
