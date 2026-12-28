import { CreateBox, NullEngine, Scene, Texture } from '@babylonjs/core';
import { Loader } from '@tt/loader';
import { ActorType, type DeckState } from '@tt/states';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Deck } from './Deck';

const card = {
  guid: 'card',
  name: 'Card',
  type: ActorType.CARD as const,
  faceURL: 'face.png',
  backURL: 'back.png',
  cols: 1,
  rows: 1,
  sequence: 0,
};

describe('client deck snapshots', () => {
  let engine: NullEngine;
  let scene: Scene;

  beforeEach(() => {
    engine = new NullEngine();
    scene = new Scene(engine);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    scene.dispose();
    engine.dispose();
  });

  it('loads an empty deck without requesting nonexistent card textures', async () => {
    const state: DeckState = { guid: 'deck', name: 'Deck', type: ActorType.DECK, cards: [] };
    vi.spyOn(Loader, 'loadMesh').mockResolvedValue(CreateBox('deck', {}, scene));
    const loadTexture = vi.spyOn(Loader, 'loadTexture').mockResolvedValue(null);

    const deck = await Deck.fromState(state);

    expect(deck).toBeInstanceOf(Deck);
    expect(deck?.isEnabled()).toBe(false);
    expect(loadTexture).not.toHaveBeenCalled();
  });

  it('hides a depleted deck without loading another pair of textures', async () => {
    const state: DeckState = { guid: 'deck', name: 'Deck', type: ActorType.DECK, cards: [card] };
    const texture = new Texture(null, scene);
    const deck = new Deck(state, CreateBox('deck', {}, scene), texture, texture);
    const loadTexture = vi.spyOn(Loader, 'loadTexture').mockResolvedValue(null);

    await deck.rerenderDeck(card, 0, []);

    expect(deck.isEnabled()).toBe(false);
    expect(loadTexture).not.toHaveBeenCalled();
    expect(deck.toState().cards).toEqual([]);
  });

  it('keeps rendering resources bounded through flips and releases them on removal', async () => {
    const cards = [card, { ...card, guid: 'top' }];
    const state: DeckState = { guid: 'deck', name: 'Deck', type: ActorType.DECK, cards };
    const model = CreateBox('deck', {}, scene);
    model.material = scene.defaultMaterial;
    const resources = () => [scene.multiMaterials.length, scene.materials.length, scene.textures.length];
    const before = resources();
    const deck = new Deck(state, model, new Texture(null, scene), new Texture(null, scene));
    const loaded = resources();
    const surfaces = model.subMeshes.length;
    vi.spyOn(Loader, 'loadTexture').mockImplementation(() => Promise.resolve(new Texture(null, scene)));

    await deck.rerenderDeck({ ...card, faceURL: card.backURL }, cards.length, cards);
    await deck.rerenderDeck(card, cards.length, cards);

    expect(model.subMeshes).toHaveLength(surfaces);
    expect(resources()).toEqual(loaded);
    deck.dispose();
    expect(resources()).toEqual(before);
  });

  it('adopts the delivered card order into its serialized state', async () => {
    const state: DeckState = { guid: 'deck', name: 'Deck', type: ActorType.DECK, cards: [card] };
    const texture = new Texture(null, scene);
    const deck = new Deck(state, CreateBox('deck', {}, scene), texture, texture);
    vi.spyOn(Loader, 'loadTexture').mockResolvedValue(texture);
    const nextTop = { ...card, guid: 'next-top', faceURL: 'next-face.png' };

    await deck.rerenderDeck(nextTop, 1, [nextTop]);

    expect(deck.toState().cards.map(loaded => loaded.guid)).toEqual(['next-top']);
    expect(deck.model.scaling.y).toBe(1);
  });

  it('updates its snapshot before textures finish loading', async () => {
    const cards = ['bottom', 'middle-a', 'middle-b', 'top'].map(guid => ({ ...card, guid }));
    const state: DeckState = { guid: 'deck', name: 'Deck', type: ActorType.DECK, cards };
    const texture = new Texture(null, scene);
    const deck = new Deck(state, CreateBox('deck', {}, scene), texture, texture);
    let finishLoading!: (texture: Texture | null) => void;
    vi.spyOn(Loader, 'loadTexture').mockReturnValue(new Promise(resolve => (finishLoading = resolve)));
    const shuffled = [cards[0], cards[2], cards[1], cards[3]];

    const rendering = deck.rerenderDeck(card, shuffled.length, shuffled);

    expect(deck.toState().cards).toEqual(shuffled);
    finishLoading(null);
    await rendering;
    expect(deck.toState().cards).toEqual(shuffled);
  });

  it.each(['face', 'back'])('updates the visible side when the opposite %s fails', async missing => {
    vi.useFakeTimers();
    const state: DeckState = { guid: 'deck', name: 'Deck', type: ActorType.DECK, cards: [card, card, card] };
    const previous = new Texture(null, scene);
    const deck = new Deck(state, CreateBox('deck', {}, scene), previous, previous);
    const next = { ...card, faceURL: 'new-face', backURL: 'new-back' };
    const valid = new Texture(null, scene);
    const load = vi
      .spyOn(Loader, 'loadTexture')
      .mockImplementation(url => Promise.resolve(url === 'new-' + missing ? null : valid));
    await deck.rerenderDeck(next, 2, [next, next]);
    const textures = () => deck.model.material!.getActiveTextures();
    expect(textures().includes(valid)).toBe(true);
    expect(textures().includes(previous)).toBe(false);
    const recovered = new Texture(null, scene);
    load.mockClear().mockResolvedValue(recovered);
    await vi.advanceTimersByTimeAsync(5000);
    expect(load).toHaveBeenCalledOnce();
    expect(textures().includes(valid)).toBe(true);
    expect(textures().includes(recovered)).toBe(true);
  });

  it('recovers a failed deck reveal and retains the successful texture', async () => {
    vi.useFakeTimers();
    const hidden = { ...card, faceURL: card.backURL };
    const state: DeckState = { guid: 'deck', name: 'Deck', type: ActorType.DECK, cards: [hidden] };
    const back = new Texture(null, scene);
    const deck = new Deck(state, CreateBox('deck', {}, scene), back, back);
    const incomplete = new Texture(null, scene);
    const dispose = vi.spyOn(incomplete, 'dispose');
    vi.spyOn(Loader, 'loadTexture')
      .mockResolvedValueOnce(incomplete)
      .mockRejectedValueOnce(new Error('offline'))
      .mockImplementation(() => Promise.resolve(new Texture(null, scene)));
    const render = vi.spyOn(deck, 'renderDeck');

    await deck.rerenderDeck(card, 1, [card]);
    expect(dispose).not.toHaveBeenCalled();
    expect(render).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(5000);
    expect(render).toHaveBeenCalledTimes(2);
    expect(render).toHaveBeenLastCalledWith(incomplete, expect.any(Texture), card, 1);
    expect(dispose).not.toHaveBeenCalled();
    deck.dispose();
    expect(dispose).toHaveBeenCalledOnce();
  });

  it('cancels a failed reveal when the deck becomes empty', async () => {
    vi.useFakeTimers();
    const state: DeckState = { guid: 'deck', name: 'Deck', type: ActorType.DECK, cards: [card] };
    const back = new Texture(null, scene);
    const deck = new Deck(state, CreateBox('deck', {}, scene), back, back);
    const load = vi.spyOn(Loader, 'loadTexture').mockResolvedValue(null);
    await deck.rerenderDeck(card, 1, [card]);
    await deck.rerenderDeck(card, 0, []);
    load.mockClear();
    await vi.advanceTimersByTimeAsync(5000);
    expect(load).not.toHaveBeenCalled();
    expect(deck.isEnabled()).toBe(false);
  });
});
