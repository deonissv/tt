import { CreateBox, NullEngine } from '@babylonjs/core';
import { SimulationSceneBase } from '@tt/simulation';
import { ActorType, type CardState, type DeckState } from '@tt/states';
import { Deck } from './actors';
import { ClientActorBuilder } from './ClientActorBuilder';
import { Simulation, type SimulationCallbacks } from './Simulation';

const card: CardState = {
  type: ActorType.CARD,
  guid: 'card',
  name: 'Card',
  faceURL: 'face',
  backURL: 'back',
  cols: 1,
  rows: 1,
  sequence: 0,
};
const state: DeckState = { type: ActorType.DECK, guid: 'deck', name: 'Deck', cards: [card, card] };

describe('deck updates while a grouped deck is loading', () => {
  let engine: NullEngine;
  let scene: SimulationSceneBase;
  let sim: Simulation;
  beforeEach(() => {
    engine = new NullEngine();
    scene = new SimulationSceneBase(engine);
    sim = new Simulation(scene, {} as SimulationCallbacks);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    scene.dispose();
    engine.dispose();
  });

  it('applies the latest queued contents to the spawned deck', async () => {
    let complete!: (actor: Deck) => void;
    vi.spyOn(ClientActorBuilder, 'build').mockImplementation(
      () =>
        new Promise(resolve => {
          complete = resolve;
        }),
    );
    const spawning = sim.handleSpawnActor(state);
    sim.handleDeckRerender('deck', card, 3, [card, card, card]);
    sim.handleDeckRerender('deck', card, 2, [card, { ...card, guid: 'latest' }]);
    const actor = new Deck({ ...state, cards: [] }, CreateBox('deck', {}, scene), null, null);
    const rerender = vi.spyOn(actor, 'rerenderDeck').mockImplementation((_grid, _size, cards) => {
      actor.updateState({ guid: actor.guid, cards });
      return Promise.resolve();
    });
    complete(actor);
    await spawning;
    expect(rerender).toHaveBeenCalledOnce();
    expect(actor.toState().cards.map(card => card.guid)).toEqual(['card', 'latest']);
  });

  it('disposes a pending grouped deck removed before its model finishes loading', async () => {
    let complete!: (actor: Deck) => void;
    vi.spyOn(ClientActorBuilder, 'build').mockImplementation(
      () =>
        new Promise(resolve => {
          complete = resolve;
        }),
    );
    const spawning = sim.handleSpawnActor(state);
    sim.handleRemoveActor('deck');
    const actor = new Deck({ ...state, cards: [] }, CreateBox('deck', {}, scene), null, null);
    complete(actor);
    await spawning;
    expect(actor.isDisposed()).toBe(true);
    expect(scene.actors).toEqual([]);
  });
});
