import {
  CreateBox,
  InternalTexture,
  InternalTextureSource,
  NullEngine,
  PickingInfo,
  PointerEventTypes,
  PointerInfo,
  Texture,
} from '@babylonjs/core';
import { Loader } from '@tt/loader';
import { MimeType } from '@tt/mime-resolver';
import { SimulationSceneBase } from '@tt/simulation';
import {
  ActorType,
  TileType,
  type BagState,
  type CardState,
  type DeckState,
  type TileStackState,
  type TileState,
} from '@tt/states';
import { Card, ClientBase, Deck, TileStack } from './actors';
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
    vi.useRealTimers();
    vi.restoreAllMocks();
    scene.dispose();
    engine.dispose();
  });

  it.each([card, state])('does not block scene startup when $guid is missing its back', async snapshot => {
    vi.useFakeTimers();
    vi.spyOn(Loader, 'loadMesh').mockResolvedValue(CreateBox('model', {}, scene));
    const face = new Texture(null, scene);
    face.isBlocking = false;
    vi.spyOn(Loader, 'loadTexture').mockImplementation(url => Promise.resolve(url === card.faceURL ? face : null));
    await sim.handleSpawnActor(snapshot);
    const textures = scene.actors[0].model.material!.getActiveTextures();
    expect(textures.length).toBeGreaterThan(0);
    expect(textures.every(texture => texture.isReadyOrNotBlocking())).toBe(true);
  });

  it('keeps recovering a missing card face across duplicate reveal messages', async () => {
    vi.useFakeTimers();
    vi.spyOn(Loader, 'loadMesh').mockResolvedValue(CreateBox('model', {}, scene));
    const face = new Texture(null, scene);
    let recovered = false;
    vi.spyOn(Loader, 'loadTexture').mockImplementation(url => {
      if (url === card.faceURL) return Promise.resolve(recovered ? face : null);
      return Promise.resolve(new Texture(null, scene));
    });
    const actor = (await Card.fromState(card, scene))!;
    await vi.advanceTimersByTimeAsync(0);
    await actor.rerenderCard(card);
    recovered = true;
    await vi.advanceTimersByTimeAsync(5000);
    expect(actor.model.material!.getActiveTextures().includes(face)).toBe(true);
  });

  it.each([card, state])('keeps $guid pickable with one valid texture and recovers in place', async snapshot => {
    vi.useFakeTimers();
    let recovered = false;
    const mesh = vi.spyOn(Loader, 'loadMesh').mockImplementation(() => Promise.resolve(CreateBox('model', {}, scene)));
    vi.spyOn(Loader, 'loadTexture').mockImplementation(url =>
      Promise.resolve(!recovered && url === card.faceURL ? null : new Texture(null, scene)),
    );
    await sim.handleSpawnActor(snapshot);
    const actor = scene.actors.find(item => item.guid === snapshot.guid);
    expect(actor?.pickable).toBe(true);
    const material = actor!.model.material!;
    const original = material.getActiveTextures();
    recovered = true;
    await vi.advanceTimersByTimeAsync(5000);
    expect(scene.actors[0] === actor).toBe(true);
    expect(material.getActiveTextures().some(texture => !original.includes(texture))).toBe(true);
    expect(mesh).toHaveBeenCalledOnce();
  });

  it.each([
    ['card', card],
    ['deck', state],
  ])('keeps a %s visible and pickable when neither downloaded image can be decoded', async (_name, snapshot) => {
    vi.useFakeTimers();
    vi.spyOn(Loader, 'loadMesh').mockImplementation(() => Promise.resolve(CreateBox('model', {}, scene)));
    const previous = Loader.fetchFile;
    Loader.registerFileFetcher(
      Loader.cachedFileFetcher(url => Promise.resolve({ url: `data:invalid,${url}`, mime: MimeType.PNG })),
    );
    Loader.bindScene(scene);
    vi.spyOn(engine, 'createTexture').mockImplementation((...args) => {
      const onError = args[6];
      queueMicrotask(() => onError?.('invalid image', new Error('decode')));
      return new InternalTexture(engine, InternalTextureSource.Url);
    });
    try {
      await sim.handleSpawnActor(snapshot);
      expect(scene.actors).toHaveLength(1);
      const textures = scene.actors[0].model.material!.getActiveTextures();
      expect(textures.every(texture => texture.isReadyOrNotBlocking())).toBe(true);
    } finally {
      Loader.registerFileFetcher(previous);
    }
  });

  it('retries a missing deck using the current top card after a draw', async () => {
    vi.useFakeTimers();
    const missing = { ...card, guid: 'missing', faceURL: 'missing.png' };
    vi.spyOn(Loader, 'loadMesh').mockImplementation(() => Promise.resolve(CreateBox('model', {}, scene)));
    vi.spyOn(Loader, 'loadTexture').mockImplementation(url =>
      Promise.resolve(url === missing.faceURL ? null : new Texture(null, scene)),
    );
    await sim.handleSpawnActor({ ...state, cards: [...state.cards, missing] });
    sim.handleDeckRerender(state.guid, card, state.cards.length, state.cards);
    await vi.advanceTimersByTimeAsync(5000);
    expect(scene.actors.find(actor => actor.guid === state.guid)?.toState()).toMatchObject({ cards: state.cards });
  });

  it('releases the intermediate mesh when its clone is disposed', async () => {
    const before = scene.meshes.length;
    vi.spyOn(Loader, '_loadMesh').mockResolvedValue(CreateBox('source', {}, scene));
    const clone = await Loader.loadMesh('card.obj');
    expect(clone?.isDisposed()).toBe(false);
    clone?.dispose();
    expect(scene.meshes).toHaveLength(before);
  });

  it('does not accumulate source meshes when deck textures remain unavailable', async () => {
    vi.useFakeTimers();
    vi.spyOn(Loader, '_loadMesh').mockImplementation(() => Promise.resolve(CreateBox('source', {}, scene)));
    vi.spyOn(Loader, 'loadTexture').mockResolvedValue(null);
    const before = scene.meshes.length;
    await sim.handleSpawnActor(state);
    await vi.advanceTimersByTimeAsync(5000);
    expect(scene.meshes).toHaveLength(before);
  });

  it('recovers a failed deck in the join snapshot without a duplicate spawn', async () => {
    vi.useFakeTimers();
    vi.spyOn(ClientActorBuilder, 'build').mockResolvedValueOnce(null);
    const joined = await Simulation.init(undefined, { actorStates: [state] }, {} as SimulationCallbacks);
    try {
      vi.spyOn(Loader, 'loadMesh').mockResolvedValue(CreateBox('model', {}, joined.scene));
      vi.spyOn(Loader, 'loadTexture').mockImplementation(() => Promise.resolve(new Texture(null, joined.scene)));
      await vi.advanceTimersByTimeAsync(5000);
      expect(joined.actors.map(actor => actor.guid)).toEqual([state.guid]);
    } finally {
      joined.dispose();
    }
  });

  it('avoids repeated model imports for a persistently missing texture', async () => {
    vi.useFakeTimers();
    const imports = vi
      .spyOn(Loader, '_loadMesh')
      .mockImplementation(() => Promise.resolve(CreateBox('model', {}, scene)));
    vi.spyOn(Loader, 'loadTexture').mockResolvedValue(null);
    await sim.handleSpawnActor(state);
    await vi.advanceTimersByTimeAsync(5000);
    expect(imports.mock.calls.length).toBeLessThanOrEqual(1);
  });

  it('applies queued rotation before waiting for a slow deck rerender', async () => {
    vi.useFakeTimers();
    const { spawning, complete } = startDeckSpawn();
    sim.handleRotateActor(state.guid, [0, 0, Math.PI]);
    sim.handleDeckRerender(state.guid, card, 2, state.cards);
    const actor = new Deck({ ...state, cards: [] }, CreateBox('model', {}, scene), null, null);
    let finish!: () => void;
    const slow = new Promise<void>(resolve => (finish = resolve));
    vi.spyOn(actor, 'rerenderDeck').mockReturnValue(slow);
    complete(actor);
    await vi.advanceTimersByTimeAsync(0);
    const rotation = actor.rotation.z;
    finish();
    await spawning;
    expect(rotation).toBeCloseTo(Math.PI);
  });

  it('keeps a retry in its original scene and asset session', async () => {
    vi.useFakeTimers();
    const original = Loader.fetchFile;
    const model = 'data:o triangle\nv 0 0 0\nv 1 0 0\nv 0 1 0\nf 1 2 3';
    Loader.registerFileFetcher(() => Promise.resolve({ url: model, mime: MimeType.OBJ }));
    const first = new Simulation(scene, {} as SimulationCallbacks);
    vi.spyOn(Loader, 'loadTexture')
      .mockResolvedValueOnce(null)
      .mockImplementation(() => Promise.resolve(new Texture(null, scene)));
    await first.handleSpawnActor(card);
    const second = new SimulationSceneBase(engine);
    const otherFetch = vi.fn().mockResolvedValue({ url: model, mime: MimeType.OBJ });
    Loader.registerFileFetcher(otherFetch);
    try {
      await vi.advanceTimersByTimeAsync(5000);
      expect(otherFetch).not.toHaveBeenCalled();
      expect(second.actors).toHaveLength(0);
      expect(first.actors.map(actor => actor.guid)).toEqual([card.guid]);
      expect(first.actors[0].model.material?.getScene() === scene).toBe(true);
    } finally {
      Loader.registerFileFetcher(original);
      second.dispose();
    }
  });

  it('clears scheduled retries when an in-progress join is aborted', async () => {
    vi.useFakeTimers();
    const controller = new AbortController();
    const dispose = vi.spyOn(Simulation.prototype, 'dispose');
    vi.spyOn(ClientActorBuilder, 'build').mockImplementationOnce(() => {
      controller.abort();
      return Promise.resolve(null);
    });
    const joining = Simulation.init(undefined, { actorStates: [state] }, {} as SimulationCallbacks, controller.signal);
    await expect(joining).rejects.toMatchObject({ name: 'AbortError' });
    expect(dispose).toHaveBeenCalledOnce();
  });

  function startDeckSpawn() {
    let complete!: (actor: Deck) => void;
    const building = new Promise<Deck>(resolve => {
      complete = resolve;
    });
    vi.spyOn(ClientActorBuilder, 'build').mockReturnValueOnce(building);
    const spawning = sim.handleSpawnActor(state);
    return { spawning, complete };
  }

  it.each(['before removal', 'after transfer'])(
    'releases a picked deck replaced before its mesh loads when pointer-up arrives %s',
    async timing => {
      const release = vi.fn();
      sim.cbs.onReleaseActor = release;
      vi.spyOn(sim, 'getCursor').mockReturnValue([0, 0]);
      // eslint-disable-next-line @typescript-eslint/dot-notation
      sim['_handlePick']();
      const pointerUp = () =>
        scene.onPointerObservable.notifyObservers(
          new PointerInfo(PointerEventTypes.POINTERUP, {} as PointerEvent, null),
        );
      let finish!: (actor: Deck) => void;
      const loading = new Promise<Deck>(resolve => (finish = resolve));
      const build = vi.spyOn(ClientActorBuilder, 'build').mockReturnValueOnce(loading);
      const spawning = sim.handleSpawnPickedActor(state);
      if (timing === 'before removal') pointerUp();
      sim.handleRemoveActor(state.guid);
      build.mockResolvedValueOnce(new ClientBase(card, CreateBox('card', {}, scene)));
      await sim.handleSpawnPickedActor(card, state.guid);
      const stale = new Deck({ ...state, cards: [] }, CreateBox('deck', {}, scene), null, null);
      finish(stale);
      await spawning;
      pointerUp();

      expect(stale.isDisposed()).toBe(true);
      expect(release).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ guid: timing === 'before removal' ? state.guid : card.guid }),
      );
    },
  );

  it.each([
    card,
    { guid: 'other', name: 'Other', type: ActorType.BAG, containedObjects: [] } satisfies BagState,
    { guid: 'bag', name: 'Source', type: ActorType.BAG, containedObjects: [state] } satisfies BagState,
  ])('keeps a newer drag of $guid when a delayed bag draw arrives', async active => {
    const picked = '_pickedActor';
    const current = new ClientBase(active, CreateBox(active.guid, {}, scene));
    sim[picked] = current;
    const release = vi.fn<(actor: Pick<ClientBase, 'guid'>) => void>();
    sim.cbs.onReleaseActor = release;
    vi.spyOn(sim, 'getCursor').mockReturnValue([0, 0]);
    vi.spyOn(ClientActorBuilder, 'build').mockResolvedValueOnce(new ClientBase(state, CreateBox('deck', {}, scene)));

    await sim.handleSpawnPickedActor(state, undefined, 'bag');

    expect(release.mock.calls.map(([actor]) => actor.guid)).toEqual([state.guid]);
    expect(sim[picked] === current).toBe(true);
  });

  it.each(['deck', 'bag', 'singleton'] as const)(
    'does not let an earlier %s response take over a second drag of the same source',
    async kind => {
      const source =
        kind === 'deck'
          ? { ...state, cards: [card, card, card] }
          : ({
              guid: 'bag',
              name: 'Bag',
              type: ActorType.BAG,
              containedObjects: [state],
              infinite: true,
            } satisfies BagState);
      const current = new ClientBase(source, CreateBox(source.guid, {}, scene));
      const release = vi.fn<(actor: Pick<ClientBase, 'guid'>) => void>();
      const grab = vi.fn<SimulationCallbacks['onPickActor']>();
      sim.cbs.onReleaseActor = release;
      sim.cbs.onPickActor = grab;
      sim.cbs.onPickItem = vi.fn();
      vi.spyOn(sim, 'getCursor').mockReturnValue([0, 0]);
      const picking = new PickingInfo();
      picking.pickedMesh = current.__model;
      vi.spyOn(scene, 'pick').mockReturnValue(picking);
      const bindPick = '_handlePick';
      const pickItem = '_pickItem';
      sim[bindPick]();
      const pointer = (type: number) =>
        scene.onPointerObservable.notifyObservers(new PointerInfo(type, { button: 0 } as PointerEvent, null));
      pointer(PointerEventTypes.POINTERDOWN);
      sim[pickItem](current);
      pointer(PointerEventTypes.POINTERUP);
      pointer(PointerEventTypes.POINTERDOWN);
      if (kind !== 'deck') sim[pickItem](current);
      const first = kind === 'bag' ? state : card;
      let finish!: (actor: ClientBase) => void;
      const build = vi
        .spyOn(ClientActorBuilder, 'build')
        .mockReturnValueOnce(new Promise(resolve => (finish = resolve)));
      const stale = sim.handleSpawnPickedActor(
        first,
        kind === 'deck' ? source.guid : undefined,
        kind === 'deck' ? undefined : source.guid,
        grab.mock.calls[0][1],
      );
      if (kind === 'deck') pointer(PointerEventTypes.POINTERUP);
      finish(new ClientBase(first, CreateBox(first.guid, {}, scene)));
      await stale;
      if (kind !== 'deck') {
        const second = { ...state, guid: 'second' };
        build.mockResolvedValueOnce(new ClientBase(second, CreateBox(second.guid, {}, scene)));
        await sim.handleSpawnPickedActor(second, undefined, source.guid, grab.mock.calls[1][1]);
        pointer(PointerEventTypes.POINTERUP);
      }
      expect(release.mock.calls.map(([actor]) => actor.guid)).toEqual(
        kind === 'deck' ? [source.guid, source.guid] : [source.guid, first.guid, source.guid, 'second'],
      );
      expect(grab.mock.calls[0][1]).not.toBe(grab.mock.calls[1][1]);
    },
  );

  it('renders a bag draw from another tab of the same player without releasing it', async () => {
    const draw = vi.fn<SimulationCallbacks['onPickItem']>();
    const other = new Simulation(scene, { onPickItem: draw } as unknown as SimulationCallbacks);
    const bag = new ClientBase<BagState>(
      { type: ActorType.BAG, guid: 'bag', name: 'Bag', containedObjects: [state] },
      CreateBox('bag', {}, scene),
    );
    const pickItem = '_pickItem';
    other[pickItem](bag);
    const release = vi.fn();
    sim.cbs.onReleaseActor = release;
    const build = vi
      .spyOn(ClientActorBuilder, 'build')
      .mockResolvedValueOnce(new ClientBase(state, CreateBox('deck', {}, scene)));
    await sim.handleSpawnPickedActor(state, undefined, bag.guid, draw.mock.calls[0][1]);
    expect(build).toHaveBeenCalledWith(state, scene);
    expect(release).not.toHaveBeenCalled();
    const picked = '_pickedActor';
    expect(sim[picked]).toBeNull();
  });

  it('accepts a successful hover draw when the next draw receives no response', async () => {
    const source = new ClientBase<BagState>(
      { type: ActorType.BAG, guid: 'bag', name: 'Bag', containedObjects: [card] },
      CreateBox('bag', {}, scene),
    );
    const draw = vi.fn<SimulationCallbacks['onPickItem']>();
    const release = vi.fn();
    sim.cbs.onPickItem = draw;
    sim.cbs.onReleaseActor = release;
    vi.spyOn(sim, 'getCursor').mockReturnValue([0, 0]);
    const pickItem = '_pickItem';
    sim[pickItem](source);
    sim[pickItem](source);
    const drawn = new ClientBase(card, CreateBox('drawn', {}, scene));
    vi.spyOn(ClientActorBuilder, 'build').mockResolvedValueOnce(drawn);
    await sim.handleSpawnPickedActor(card, undefined, source.guid, draw.mock.calls[0][1]);
    expect(release).not.toHaveBeenCalled();
    const picked = '_pickedActor';
    expect(sim[picked]).toBe(drawn);
  });

  it.each([
    { source: { ...state, locked: true }, requests: 1 },
    { source: { type: ActorType.BAG, guid: 'empty bag', name: 'Bag', containedObjects: [] } as BagState, requests: 1 },
    { source: card, requests: 0 },
  ])('sends $requests draw requests for $source.guid', ({ source, requests }) => {
    const draw = vi.fn<SimulationCallbacks['onPickItem']>();
    sim.cbs.onPickItem = draw;
    const pickItem = '_pickItem';
    sim[pickItem](new ClientBase<BagState | CardState | DeckState>(source, CreateBox('source', {}, scene)));
    expect(draw).toHaveBeenCalledTimes(requests);
  });

  it('cancels the extra hover hold when the first card loads before the second response', async () => {
    const source = new ClientBase(state, CreateBox('source', {}, scene));
    const draw = vi.fn<SimulationCallbacks['onPickItem']>();
    const release = vi.fn();
    sim.cbs.onPickItem = draw;
    sim.cbs.onReleaseActor = release;
    vi.spyOn(sim, 'getCursor').mockReturnValue([0, 0]);
    let finish!: (actor: ClientBase) => void;
    const second = { ...card, guid: 'second' };
    vi.spyOn(ClientActorBuilder, 'build')
      .mockReturnValueOnce(new Promise(resolve => (finish = resolve)))
      .mockResolvedValueOnce(new ClientBase(second, CreateBox('second', {}, scene)));
    const pickItem = '_pickItem';
    sim[pickItem](source);
    const loading = sim.handleSpawnPickedActor(card, undefined, undefined, draw.mock.calls[0][1]);
    sim[pickItem](source);
    const first = new ClientBase(card, CreateBox('first', {}, scene));
    finish(first);
    await loading;
    await sim.handleSpawnPickedActor(second, undefined, undefined, draw.mock.calls[1][1]);
    expect(release).toHaveBeenCalledWith({ guid: second.guid, cancel: true });
    const picked = '_pickedActor';
    expect(sim[picked]).toBe(first);
  });

  it('resizes the pickable deck immediately when the next face cannot load', async () => {
    vi.useFakeTimers();
    vi.spyOn(Loader, 'loadTexture').mockResolvedValue(null);
    const top = { ...card, faceAspectRatio: 0.5 };
    const deck = new Deck(
      { ...state, cards: [card, top, card] },
      CreateBox('deck', {}, scene),
      new Texture(null, scene),
      new Texture(null, scene),
    );
    const loading = deck.rerenderDeck(top, 2, [card, top]);
    expect(deck.model.scaling.x).toBeCloseTo(0.8);
    expect(deck.model.scaling.y).toBe(2);
    await loading;
    expect(deck.model.scaling.x).toBeCloseTo(0.8);
  });

  it('keeps a loading hover card when a later request is rejected', async () => {
    const source = new ClientBase(state, CreateBox('source', {}, scene));
    const draw = vi.fn<SimulationCallbacks['onPickItem']>();
    const release = vi.fn();
    sim.cbs.onPickItem = draw;
    sim.cbs.onReleaseActor = release;
    vi.spyOn(sim, 'getCursor').mockReturnValue([0, 0]);
    let finish!: (actor: ClientBase) => void;
    vi.spyOn(ClientActorBuilder, 'build').mockReturnValueOnce(new Promise(resolve => (finish = resolve)));
    const pickItem = '_pickItem';
    sim[pickItem](source);
    const loading = sim.handleSpawnPickedActor(card, undefined, undefined, draw.mock.calls[0][1]);
    sim[pickItem](source);
    const drawn = new ClientBase(card, CreateBox('card', {}, scene));
    finish(drawn);
    await loading;
    expect(release).not.toHaveBeenCalled();
    const picked = '_pickedActor';
    expect(sim[picked]).toBe(drawn);
  });

  it('keeps a pending bag deck when an earlier loose card finishes loading', async () => {
    const source = new ClientBase(state, CreateBox('source', {}, scene));
    const bag = new ClientBase<BagState>(
      { type: ActorType.BAG, guid: 'bag', name: 'Bag', containedObjects: [state] },
      CreateBox('bag', {}, scene),
    );
    const release = vi.fn<(actor: Pick<ClientBase, 'guid'>) => void>();
    const draw = vi.fn<SimulationCallbacks['onPickItem']>();
    sim.cbs.onReleaseActor = release;
    sim.cbs.onPickItem = draw;
    vi.spyOn(sim, 'getCursor').mockReturnValue([0, 0]);
    const bindPick = '_handlePick';
    const pickItem = '_pickItem';
    sim[bindPick]();
    let finishCard!: (actor: ClientBase) => void;
    let finishDeck!: (actor: ClientBase) => void;
    vi.spyOn(ClientActorBuilder, 'build')
      .mockReturnValueOnce(new Promise(resolve => (finishCard = resolve)))
      .mockReturnValueOnce(new Promise(resolve => (finishDeck = resolve)));
    sim[pickItem](source);
    const first = sim.handleSpawnPickedActor(card, undefined, undefined, draw.mock.calls[0][1]);
    sim[pickItem](bag);
    const drawn = { ...state, guid: 'new-deck' };
    const second = sim.handleSpawnPickedActor(drawn, undefined, bag.guid, draw.mock.calls[1][1]);
    finishCard(new ClientBase(card, CreateBox(card.guid, {}, scene)));
    await first;
    scene.onPointerObservable.notifyObservers(new PointerInfo(PointerEventTypes.POINTERUP, {} as PointerEvent, null));
    finishDeck(new ClientBase(drawn, CreateBox(drawn.guid, {}, scene)));
    await second;
    expect(release.mock.calls.map(([actor]) => actor.guid)).toEqual([card.guid, drawn.guid]);
  });

  it.each(['pending', 'loaded'] as const)(
    'keeps the first bag deck %s when a loose item from the same drag arrives without a bag GUID',
    async phase => {
      const bag = new ClientBase<BagState>(
        { type: ActorType.BAG, guid: 'bag', name: 'Bag', containedObjects: [card, state] },
        CreateBox('bag', {}, scene),
      );
      const release = vi.fn<(actor: Pick<ClientBase, 'guid'>) => void>();
      const draw = vi.fn<SimulationCallbacks['onPickItem']>();
      sim.cbs.onReleaseActor = release;
      sim.cbs.onPickItem = draw;
      vi.spyOn(sim, 'getCursor').mockReturnValue([0, 0]);
      const bindPick = '_handlePick';
      const pickItem = '_pickItem';
      const picked = '_pickedActor';
      sim[bindPick]();
      sim[picked] = bag;
      sim[pickItem](bag);
      sim[pickItem](bag);
      let finish!: (actor: ClientBase) => void;
      vi.spyOn(ClientActorBuilder, 'build')
        .mockReturnValueOnce(new Promise(resolve => (finish = resolve)))
        .mockResolvedValueOnce(new ClientBase(card, CreateBox(card.guid, {}, scene)));
      const loading = sim.handleSpawnPickedActor(state, undefined, bag.guid, draw.mock.calls[0][1]);
      const complete = () => finish(new ClientBase(state, CreateBox(state.guid, {}, scene)));
      if (phase === 'loaded') {
        complete();
        await loading;
      }
      await sim.handleSpawnPickedActor(card, undefined, undefined, draw.mock.calls[1][1]);
      scene.onPointerObservable.notifyObservers(new PointerInfo(PointerEventTypes.POINTERUP, {} as PointerEvent, null));
      if (phase === 'pending') complete();
      await loading;
      expect(release.mock.calls.map(([actor]) => actor.guid)).toEqual([bag.guid, card.guid, state.guid]);
      expect(sim[picked]).toBeNull();
    },
  );

  it.each(['pending', 'loaded'] as const)('hands a %s stack drawn from a held bag to its tile', async phase => {
    const stack: TileStackState = {
      type: ActorType.TILE_STACK,
      guid: 'stack',
      name: 'Stack',
      tileType: TileType.HEX,
      faceURL: 'face',
      size: 3,
    };
    const tile: TileState = { ...stack, type: ActorType.TILE, guid: 'tile' };
    const bag = new ClientBase<BagState>(
      { type: ActorType.BAG, guid: 'bag', name: 'Bag', containedObjects: [stack] },
      CreateBox('bag', {}, scene),
    );
    const release = vi.fn<(actor: Pick<ClientBase, 'guid'>) => void>();
    const draw = vi.fn<SimulationCallbacks['onPickItem']>();
    sim.cbs.onReleaseActor = release;
    sim.cbs.onPickItem = draw;
    vi.spyOn(sim, 'getCursor').mockReturnValue([0, 0]);
    const bindPick = '_handlePick';
    const pickItem = '_pickItem';
    const picked = '_pickedActor';
    const pending = '_pendingHold';
    sim[bindPick]();
    sim[picked] = bag;
    sim[pickItem](bag);
    let finish!: (actor: ClientBase) => void;
    vi.spyOn(ClientActorBuilder, 'build')
      .mockReturnValueOnce(new Promise(resolve => (finish = resolve)))
      .mockResolvedValueOnce(new ClientBase(tile, CreateBox(tile.guid, {}, scene)));
    const loading = sim.handleSpawnPickedActor(stack, undefined, bag.guid, draw.mock.calls[0][1]);
    function complete(): TileStack {
      const actor = new TileStack(stack, CreateBox(stack.guid, {}, scene));
      finish(actor);
      return actor;
    }
    let actor: TileStack | undefined;
    if (phase === 'loaded') {
      actor = complete();
      await loading;
      sim[pickItem](actor);
    } else {
      sim[pickItem](sim[pending]!);
    }
    sim.handleTileStackRerender(stack.guid, 2);
    await sim.handleSpawnPickedActor(tile, undefined, undefined, draw.mock.calls[1][1]);
    if (phase === 'pending') actor = complete();
    await loading;
    expect(actor?.size).toBe(2);
    expect(sim[picked]?.guid).toBe(tile.guid);
    scene.onPointerObservable.notifyObservers(new PointerInfo(PointerEventTypes.POINTERUP, {} as PointerEvent, null));
    expect(release.mock.calls.map(([item]) => item.guid)).toEqual([bag.guid, stack.guid, tile.guid]);
  });

  it('transfers a pending nested bag to its deck before the bag mesh loads', async () => {
    const inner: BagState = { type: ActorType.BAG, guid: 'inner', name: 'Inner', containedObjects: [state] };
    const release = vi.fn<(actor: Pick<ClientBase, 'guid'>) => void>();
    sim.cbs.onReleaseActor = release;
    sim.cbs.onPickItem = vi.fn();
    vi.spyOn(sim, 'getCursor').mockReturnValue([0, 0]);
    const bindPick = '_handlePick';
    const pickItem = '_pickItem';
    const pending = '_pendingHold';
    const picked = '_pickedActor';
    sim[bindPick]();
    let finish!: (actor: ClientBase) => void;
    vi.spyOn(ClientActorBuilder, 'build')
      .mockReturnValueOnce(new Promise(resolve => (finish = resolve)))
      .mockResolvedValueOnce(new ClientBase(state, CreateBox(state.guid, {}, scene)));
    const loading = sim.handleSpawnPickedActor(inner, undefined, 'outer');
    sim[pickItem](sim[pending]!);
    await sim.handleSpawnPickedActor(state, undefined, inner.guid);
    finish(new ClientBase(inner, CreateBox(inner.guid, {}, scene)));
    await loading;
    expect(sim[picked]?.guid).toBe(state.guid);
    scene.onPointerObservable.notifyObservers(new PointerInfo(PointerEventTypes.POINTERUP, {} as PointerEvent, null));
    expect(release.mock.calls.map(([actor]) => actor.guid)).toEqual([inner.guid, state.guid]);
  });

  it.each([false, true])(
    'releases a delayed outer draw after the nested bag drag has ended (depleted=%s)',
    async depleted => {
      const inner: BagState = { type: ActorType.BAG, guid: 'inner', name: 'Inner', containedObjects: [state] };
      const outer = new ClientBase<BagState>(
        { type: ActorType.BAG, guid: 'outer', name: 'Outer', containedObjects: [card, inner] },
        CreateBox('outer', {}, scene),
      );
      const draw = vi.fn<SimulationCallbacks['onPickItem']>();
      const release = vi.fn<(actor: Pick<ClientBase, 'guid'>) => void>();
      sim.cbs.onPickItem = draw;
      sim.cbs.onReleaseActor = release;
      vi.spyOn(sim, 'getCursor').mockReturnValue([0, 0]);
      vi.spyOn(ClientActorBuilder, 'build').mockImplementation(actor =>
        Promise.resolve(new ClientBase(actor, CreateBox(actor.guid, {}, scene))),
      );
      const bindPick = '_handlePick';
      const pickItem = '_pickItem';
      const picked = '_pickedActor';
      sim[bindPick]();
      sim[picked] = outer;
      sim[pickItem](outer);
      sim[pickItem](outer);
      await sim.handleSpawnPickedActor(inner, undefined, outer.guid, draw.mock.calls[0][1]);
      sim[pickItem](sim[picked]);
      await sim.handleSpawnPickedActor(state, undefined, inner.guid, draw.mock.calls[2][1]);
      if (depleted) sim.handleRemoveActor(state.guid);
      scene.onPointerObservable.notifyObservers(new PointerInfo(PointerEventTypes.POINTERUP, {} as PointerEvent, null));
      await sim.handleSpawnPickedActor(card, undefined, outer.guid, draw.mock.calls[1][1]);
      const expected = depleted ? [outer.guid, inner.guid, card.guid] : [outer.guid, inner.guid, state.guid, card.guid];
      expect(release.mock.calls.map(([actor]) => actor.guid)).toEqual(expected);
      expect(sim[picked]).toBeNull();
    },
  );

  it('keeps a second grab of the same bag after releasing the drag that requested a deck', async () => {
    const bag: BagState = { guid: 'bag', name: 'Bag', type: ActorType.BAG, containedObjects: [state] };
    const current = new ClientBase(bag, CreateBox('bag', {}, scene));
    const release = vi.fn<(actor: Pick<ClientBase, 'guid'>) => void>();
    sim.cbs.onReleaseActor = release;
    sim.cbs.onPickActor = vi.fn();
    sim.cbs.onPickItem = vi.fn();
    vi.spyOn(sim, 'getCursor').mockReturnValue([0, 0]);
    vi.spyOn(ClientActorBuilder, 'build').mockResolvedValueOnce(new ClientBase(state, CreateBox('deck', {}, scene)));
    const bindPick = '_handlePick';
    const pickItem = '_pickItem';
    const picked = '_pickedActor';
    sim[bindPick]();
    sim[picked] = current;
    sim[pickItem](current);
    scene.onPointerObservable.notifyObservers(new PointerInfo(PointerEventTypes.POINTERUP, {} as PointerEvent, null));
    const picking = new PickingInfo();
    picking.pickedMesh = current.__model;
    vi.spyOn(scene, 'pick').mockReturnValue(picking);
    scene.onPointerObservable.notifyObservers(
      new PointerInfo(PointerEventTypes.POINTERDOWN, { button: 0 } as PointerEvent, null),
    );

    await sim.handleSpawnPickedActor(state, undefined, bag.guid);

    expect(release.mock.calls.map(([actor]) => actor.guid)).toEqual([bag.guid, state.guid]);
    expect(sim[picked] === current).toBe(true);
  });

  it.each([
    { drawn: card, beforeSpawn: true },
    { drawn: state, beforeSpawn: true },
    { drawn: card, beforeSpawn: false },
    { drawn: state, beforeSpawn: false },
  ])(
    'releases the bag and drawn $drawn.guid on pointer-up (before spawn: $beforeSpawn)',
    async ({ drawn, beforeSpawn }) => {
      const bag: BagState = { guid: 'bag', name: 'Bag', type: ActorType.BAG, containedObjects: [state] };
      const picked = '_pickedActor';
      sim[picked] = new ClientBase(bag, CreateBox('bag', {}, scene));
      const pickItem = '_pickItem';
      sim[pickItem](sim[picked]);
      const release = vi.fn<(actor: Pick<ClientBase, 'guid'>) => void>();
      sim.cbs.onReleaseActor = release;
      vi.spyOn(sim, 'getCursor').mockReturnValue([0, 0]);
      const bindPick = '_handlePick';
      sim[bindPick]();
      vi.spyOn(ClientActorBuilder, 'build').mockResolvedValueOnce(
        new ClientBase(drawn, CreateBox(drawn.guid, {}, scene)),
      );
      const pointerUp = () =>
        scene.onPointerObservable.notifyObservers(
          new PointerInfo(PointerEventTypes.POINTERUP, {} as PointerEvent, null),
        );
      if (beforeSpawn) pointerUp();
      const spawning = sim.handleSpawnPickedActor(drawn, undefined, bag.guid);
      if (!beforeSpawn) pointerUp();
      await spawning;
      expect(release.mock.calls.map(([actor]) => actor.guid)).toEqual([bag.guid, drawn.guid]);
      expect(sim[picked] === null).toBe(true);
    },
  );

  it('releases every delayed draw from a bag when the player lets go before either spawn', async () => {
    const bag: BagState = { guid: 'bag', name: 'Bag', type: ActorType.BAG, containedObjects: [state], infinite: true };
    const picked = '_pickedActor';
    const pickItem = '_pickItem';
    const bindPick = '_handlePick';
    sim[bindPick]();
    sim[picked] = new ClientBase(bag, CreateBox('bag', {}, scene));
    const release = vi.fn<(actor: Pick<ClientBase, 'guid'>) => void>();
    sim.cbs.onReleaseActor = release;
    sim.cbs.onPickItem = vi.fn();
    vi.spyOn(sim, 'getCursor').mockReturnValue([0, 0]);
    const build = vi.spyOn(ClientActorBuilder, 'build');
    sim[pickItem](sim[picked]);
    sim[pickItem](sim[picked]);
    scene.onPointerObservable.notifyObservers(new PointerInfo(PointerEventTypes.POINTERUP, {} as PointerEvent, null));

    for (const guid of ['first', 'second']) {
      const drawn = { ...state, guid };
      build.mockResolvedValueOnce(new ClientBase(drawn, CreateBox(guid, {}, scene)));
      await sim.handleSpawnPickedActor(drawn, undefined, bag.guid);
    }

    expect(release.mock.calls.map(([actor]) => actor.guid)).toEqual([bag.guid, 'first', 'second']);
    expect(sim[picked] === null).toBe(true);
  });

  it('keeps the newest deck size when a queued texture finishes last', async () => {
    let finish!: (texture: Texture) => void;
    let signal!: () => void;
    const loading = new Promise<Texture>(resolve => (finish = resolve));
    const started = new Promise<void>(resolve => (signal = resolve));
    vi.spyOn(Loader, 'loadTexture').mockImplementation(url => {
      if (url !== 'slow') return Promise.resolve(new Texture(null, scene));
      signal();
      return loading;
    });
    vi.spyOn(Card, 'getCardModel').mockImplementation(model => model);
    const { spawning, complete } = startDeckSpawn();
    const slow = { ...card, faceURL: 'slow' };
    sim.handleDeckRerender(state.guid, slow, 3, [...state.cards, slow]);
    const actor = new Deck({ ...state, cards: [] }, CreateBox('deck', {}, scene), null, null);
    const render = vi.spyOn(actor, 'rerenderDeck');
    complete(actor);
    await started;
    sim.handleDeckRerender(state.guid, card, 2, state.cards);
    await render.mock.results.at(-1)!.value;
    expect(actor.model.scaling.y).toBe(2);

    finish(new Texture(null, scene));
    await spawning;
    expect(actor.toState().cards).toEqual(state.cards);
    expect(actor.model.scaling.y).toBe(2);
  });

  it('applies the latest absolute position received before the deck finishes loading', async () => {
    const { spawning, complete } = startDeckSpawn();
    sim.handleMoveActor(state.guid, [3, 5, 7]);
    sim.handleMoveActor(state.guid, [-2, 1, 4]);

    const actor = new Deck({ ...state, cards: [] }, CreateBox('deck', {}, scene), null, null);
    complete(actor);
    await spawning;

    expect(actor.position.asArray()).toEqual([-2, 1, 4]);
  });

  it('applies the latest queued contents to the spawned deck', async () => {
    const { spawning, complete } = startDeckSpawn();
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
    const { spawning, complete } = startDeckSpawn();
    sim.handleRemoveActor('deck');
    const actor = new Deck({ ...state, cards: [] }, CreateBox('deck', {}, scene), null, null);
    complete(actor);
    await spawning;
    expect(actor.isDisposed()).toBe(true);
    expect(scene.actors).toEqual([]);
  });
});
