import { CreateBox } from '@babylonjs/core';
import { Loader } from '@tt/loader';
import { MimeType } from '@tt/mime-resolver';
import { ActorType, type CardState } from '@tt/states';
import { useActorFixtures } from '../../../test/actor-fixtures';
import { Card, Deck } from '../actors';
import { returnCards } from './card-deck';

const fixtures = useActorFixtures();
const cardState = (guid: string, cols = 1): CardState => ({
  type: ActorType.CARD,
  guid,
  name: guid,
  faceURL: 'face.png',
  backURL: 'back.png',
  cols,
  rows: 1,
  sequence: 0,
});
const card = (guid: string, y: number) =>
  new Card({ ...cardState(guid), transformation: { position: [0, y, 0] } }, CreateBox(guid, { size: 1 }));
const deck = (guid: string, y: number) =>
  fixtures.deck({
    type: ActorType.DECK,
    guid,
    name: guid,
    cards: [cardState(`${guid}-bottom`), cardState(`${guid}-top`)],
    transformation: { position: [0, y, 0] },
  });

describe('card/deck drop blockers', () => {
  it.each(['solid actor', 'locked card', 'locked deck'] as const)('does not merge through a %s', kind => {
    const target = deck('target', 1);
    const blocker =
      kind === 'solid actor' ? fixtures.actor() : kind === 'locked card' ? card('blocker', 3) : deck('blocker', 3);
    blocker.position.y = 3;
    if (kind !== 'solid actor') {
      blocker.__state.locked = true;
      blocker.lock();
    }
    const source = card('source', 5);
    const before = source.scene.actors.map(actor => actor.toState());

    expect(returnCards(source) === null).toBe(true);
    expect(source.scene.actors.map(actor => actor.toState())).toEqual(before);
    expect([source, target, blocker].every(actor => !actor.isDisposed())).toBe(true);
  });

  it('does not merge into a deck beneath a card held by another player', () => {
    const target = deck('target', 1);
    const blocker = card('held', 3);
    blocker.pick('other', 1);
    const source = card('source', 5);
    const scene = source.scene;
    const before = scene.actors.map(actor => actor.toState());

    const grouped = returnCards(source);

    expect(grouped === null).toBe(true);
    expect(blocker.picked).toBe('other');
    expect(scene.actors.map(actor => actor.toState())).toEqual(before);
    expect([source, blocker, target].every(actor => !actor.isDisposed())).toBe(true);
  });

  it('ignores a held card entirely above a pending drag', () => {
    deck('target', 1);
    const overhead = card('held', 5);
    overhead.pick('other', 1);
    const source = card('source', 1);

    const grouped = returnCards(source, 2);

    expect(grouped?.toState().cards.map(item => item.guid)).toEqual(['target-bottom', 'target-top', 'source']);
    expect(overhead.picked).toBe('other');
  });

  it('still merges when a solid object is beside the drop path', () => {
    const target = deck('target', 1);
    const blocker = fixtures.actor();
    blocker.position.set(2, 3, 0);
    const source = card('source', 5);

    const grouped = returnCards(source);

    expect(grouped?.toState().cards.map(card => card.guid)).toEqual(['target-bottom', 'target-top', 'source']);
    expect(target.isDisposed()).toBe(true);
    expect(source.isDisposed()).toBe(true);
    expect(blocker.isDisposed()).toBe(false);
  });

  it('does not merge through the table into a card below it', () => {
    const target = card('under-table', -2);
    const source = card('source', 2);

    // The fixture table is a #ground actor, excluded from scene.actors.
    expect(returnCards(source) === null).toBe(true);
    expect(source.isDisposed()).toBe(false);
    expect(target.isDisposed()).toBe(false);
  });
});

describe.each(['card', 'deck'] as const)('rendered %s drop footprint', kind => {
  beforeEach(() => {
    vi.spyOn(Loader, 'loadMesh').mockImplementation(() => Promise.resolve(CreateBox('card-model', { size: 1 })));
    vi.spyOn(Loader, 'fetchFile').mockResolvedValue({
      mime: MimeType.PNG,
      // Square image. Two atlas columns produce face cells with aspect ratio 0.5.
      url: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aD1sAAAAASUVORK5CYII=',
    });
  });

  it.each([
    { shape: 'square', cols: 1, x: 0.7, halfWidth: 0.8, shouldMerge: true },
    { shape: 'narrow', cols: 2, x: 0.45, halfWidth: 0.4, shouldMerge: false },
  ])('uses the visible width of a $shape face', async ({ cols, x, halfWidth, shouldMerge }) => {
    const state = { ...cardState('target', cols), transformation: { position: [0, 1, 0] as [number, number, number] } };
    const target =
      kind === 'card'
        ? await Card.fromState(state)
        : await Deck.fromState({
            ...state,
            type: ActorType.DECK,
            cards: [cardState('bottom', cols), cardState('top', cols)],
          });
    expect(target).not.toBeNull();
    const source = card('source', 3);
    source.position.x = x;
    source.scaling.setAll(0.01);
    // Client Card.getCardModel renders a unit mesh at width 1.6 * face aspect.
    // Keep the entire small source inside/outside that footprint, away from its edge.
    expect(x + (shouldMerge ? 0.005 : -0.005) < halfWidth).toBe(shouldMerge);

    const grouped = returnCards(source);

    if (shouldMerge) {
      expect(grouped).toBeInstanceOf(Deck);
      expect(grouped!.toState().cards.map(card => card.guid)).toEqual(
        kind === 'card' ? ['target', 'source'] : ['bottom', 'top', 'source'],
      );
      expect(source.isDisposed()).toBe(true);
      expect(target!.isDisposed()).toBe(true);
    } else {
      expect(grouped === null).toBe(true);
      expect(source.isDisposed()).toBe(false);
      expect(target!.isDisposed()).toBe(false);
    }
  });

  if (kind === 'deck') {
    it.each(['draw', 'shuffle'] as const)(
      'updates the drop footprint after a %s changes the top face',
      async operation => {
        const target = await Deck.fromState({
          type: ActorType.DECK,
          guid: 'target',
          name: 'Target',
          cards: [cardState('bottom', 2), cardState('middle', 2), cardState('top')],
          transformation: { position: [0, 1, 0] },
        });
        expect(target).not.toBeNull();
        const source = card('source', 5);
        source.position.x = 0.45;
        source.scaling.setAll(0.01);
        target!.model.computeWorldMatrix(true);
        expect(target!.model.getBoundingInfo().boundingBox.maximumWorld.x).toBeCloseTo(0.8);

        if (operation === 'draw') {
          const drawn = await target!.pickItem('drawer', 1);
          expect(drawn).toBeInstanceOf(Card);
          drawn!.position.x = 5;
        } else {
          vi.spyOn(Math, 'random').mockReturnValue(0);
          target!.shuffle();
        }

        target!.model.computeWorldMatrix(true);
        expect(target!.model.getBoundingInfo().boundingBox.maximumWorld.x).toBeCloseTo(0.4);
        expect(returnCards(source) === null).toBe(true);
        expect(target!.isDisposed()).toBe(false);
        expect(source.isDisposed()).toBe(false);
      },
    );
  }
});
