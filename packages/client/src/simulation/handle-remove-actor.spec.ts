import { CreateBox, NullEngine, PickingInfo, PointerEventTypes, PointerInfo } from '@babylonjs/core';
import { SimulationSceneBase } from '@tt/simulation';
import { ActorType, type ActorState, type CardState } from '@tt/states';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ClientBase } from './actors';
import { ClientActorBuilder } from './ClientActorBuilder';
import { Simulation, type SimulationCallbacks } from './Simulation';

describe('handleRemoveActor', () => {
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

  function addActor(guid: string): ClientBase<ActorState> {
    const state: ActorState = {
      guid,
      name: guid,
      type: ActorType.ACTOR,
      model: { meshURL: 'box.obj' },
      transformation: { position: [0, 1, 0], rotation: [0, 0, 0], scale: [1, 1, 1] },
    };
    return new ClientBase(state, CreateBox(guid, {}, scene));
  }

  it('disposes the actor and drops it from the scene', () => {
    const actor = addActor('box');

    expect(scene.actors).toHaveLength(1);

    sim.handleRemoveActor('box');

    expect(actor.isDisposed()).toBe(true);
    expect(scene.actors).toHaveLength(0);
  });

  it('clears the local pick reference when the held actor is removed', () => {
    const actor = addActor('box');
    const pickedActorKey = '_pickedActor';
    sim[pickedActorKey] = actor;

    sim.handleRemoveActor('box');

    expect(sim[pickedActorKey]).toBeNull();
  });

  it('ignores unknown guids', () => {
    addActor('box');

    expect(() => sim.handleRemoveActor('ghost')).not.toThrow();
    expect(scene.actors).toHaveLength(1);
  });

  function startHeldReplacement(previous?: ClientBase) {
    const release = vi.fn();
    const move = vi.fn();
    sim.cbs.onReleaseActor = release;
    sim.cbs.onMoveActor = move;
    const cursor = vi.spyOn(sim, 'getCursor').mockReturnValue([0, 0]);
    // eslint-disable-next-line @typescript-eslint/dot-notation
    sim['_handlePick']();
    const pointer = (type: number) =>
      scene.onPointerObservable.notifyObservers(new PointerInfo(type, {} as PointerEvent, null));
    const deck = addActor('deck');
    const picked = '_pickedActor';
    sim[picked] = deck;
    if (previous) sim.handleRemoveActor(previous.guid);
    sim.handleRemoveActor(deck.guid);
    const state: CardState = {
      type: ActorType.CARD,
      guid: previous?.guid ?? 'remainder',
      name: 'Card',
      faceURL: 'face',
      backURL: 'back',
      rows: 1,
      cols: 1,
      sequence: 0,
    };
    let finish!: (actor: ClientBase | null) => void;
    let fail!: (error: Error) => void;
    const build = new Promise<ClientBase | null>((resolve, reject) => {
      finish = resolve;
      fail = reject;
    });
    const builder = vi.spyOn(ClientActorBuilder, 'build').mockReturnValueOnce(build);
    const spawning = sim.handleSpawnPickedActor(state, deck.guid);
    return { release, move, cursor, pointer, state, finish, fail, spawning, builder };
  }

  it('releases the replacement when its GUID belonged to another actor removed before the held deck', async () => {
    const previous = addActor('previous');
    const { release, pointer, state, finish, spawning } = startHeldReplacement(previous);
    expect(previous.isDisposed()).toBe(true);
    const replacement = new ClientBase(state, CreateBox(state.guid, {}, scene));
    finish(replacement);
    await spawning;
    pointer(PointerEventTypes.POINTERUP);

    expect(release).toHaveBeenCalledOnce();
    expect(release.mock.calls[0][0]).toBe(replacement);
    expect(sim).toHaveProperty('_pickedActor', null);
  });

  it.each(['missing mesh', 'rejected load'])('releases the server hold exactly once on %s', async failure => {
    const { release, pointer, state, finish, fail, spawning } = startHeldReplacement();
    if (failure === 'missing mesh') finish(null);
    else fail(new Error('Texture unavailable'));
    await spawning;
    pointer(PointerEventTypes.POINTERUP);

    expect(release).toHaveBeenCalledOnce();
    expect(release).toHaveBeenCalledWith(expect.objectContaining({ guid: state.guid, cancel: true }));
    expect(sim).toHaveProperty('_pickedActor', null);
  });

  it.each([false, true])('recovers a failed replacement unless it was removed (removed=%s)', async removed => {
    vi.useFakeTimers();
    const { release, state, finish, spawning, builder } = startHeldReplacement();
    finish(null);
    await spawning;
    const build = builder.mockImplementation(() => Promise.resolve(addActor(state.guid)));
    sim.handleMoveActor(state.guid, [5, 2, 1]);
    if (removed) sim.handleRemoveActor(state.guid);
    await vi.advanceTimersByTimeAsync(5000);
    expect(release).toHaveBeenCalledOnce();
    expect(sim).toHaveProperty('_pickedActor', null);
    if (removed) {
      expect(build).toHaveBeenCalledTimes(1);
      expect(scene.actors).toHaveLength(0);
    } else {
      expect(scene.actors.find(actor => actor.guid === state.guid)?.position.asArray()).toEqual([5, 2, 1]);
    }
  });

  it('forwards drag deltas before releasing a replacement whose mesh is still loading', async () => {
    const { release, move, cursor, pointer, state, finish, spawning } = startHeldReplacement();
    cursor.mockReturnValue([3, -2]);
    pointer(PointerEventTypes.POINTERMOVE);
    cursor.mockReturnValue([4, 1]);
    pointer(PointerEventTypes.POINTERMOVE);
    pointer(PointerEventTypes.POINTERUP);
    finish(new ClientBase(state, CreateBox(state.guid, {}, scene)));
    await spawning;

    const replacement: unknown = expect.objectContaining({ guid: state.guid });
    expect(move).toHaveBeenNthCalledWith(1, replacement, [3, -2]);
    expect(move).toHaveBeenNthCalledWith(2, replacement, [1, 3]);
    expect(move.mock.invocationCallOrder[1]).toBeLessThan(release.mock.invocationCallOrder[0]);
    expect(release).toHaveBeenCalledExactlyOnceWith(replacement);
    expect(sim).toHaveProperty('_pickedActor', null);
  });

  it('switches to the owner’s drawn card even when the remaining deck stays in play', async () => {
    const release = vi.fn();
    sim.cbs.onReleaseActor = release;
    // eslint-disable-next-line @typescript-eslint/dot-notation
    sim['_handlePick']();
    const deck = addActor('deck');
    const picked = '_pickedActor';
    sim[picked] = deck;
    const drawn = addActor('drawn');
    vi.spyOn(ClientActorBuilder, 'build').mockResolvedValueOnce(drawn);
    await sim.handleSpawnPickedActor(drawn.toState(), deck.guid);
    scene.onPointerObservable.notifyObservers(new PointerInfo(PointerEventTypes.POINTERUP, {} as PointerEvent, null));
    expect(release).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ guid: drawn.guid }));
    expect(deck.isDisposed()).toBe(false);
  });

  it.each(['alone', 'with a loose draw', 'with a bag draw'] as const)(
    'releases a pick that can land on a card reusing the removed GUID (%s)',
    async scenario => {
      const release = vi.fn();
      sim.cbs.onReleaseActor = release;
      sim.cbs.onPickActor = vi.fn();
      vi.spyOn(sim, 'getCursor').mockReturnValue([0, 0]);
      const source = addActor('card');
      vi.spyOn(scene, 'pick').mockReturnValue(Object.assign(new PickingInfo(), { pickedMesh: source.model }));
      // eslint-disable-next-line @typescript-eslint/dot-notation
      sim['_handlePick']();
      const pointer = (type: number) =>
        scene.onPointerObservable.notifyObservers(new PointerInfo(type, { button: 0 } as PointerEvent, null));

      // The pick is in flight while another player merges and redraws the same card.
      pointer(PointerEventTypes.POINTERDOWN);
      sim.handleRemoveActor(source.guid);
      vi.spyOn(ClientActorBuilder, 'build').mockImplementation(state =>
        Promise.resolve(new ClientBase(state, CreateBox(state.guid, {}, scene))),
      );
      await sim.handleSpawnActor(source.toState());
      const drawn = { ...source.toState(), guid: 'drawn' };
      if (scenario === 'with a loose draw') await sim.handleSpawnPickedActor(drawn);
      if (scenario === 'with a bag draw') await sim.handleSpawnPickedActor(drawn, undefined, 'bag');
      pointer(PointerEventTypes.POINTERUP);

      expect(release).toHaveBeenCalledWith({ guid: source.guid, cancel: true });
      if (scenario !== 'alone') expect(release).toHaveBeenCalledWith(expect.objectContaining({ guid: 'drawn' }));
    },
  );

  it.each(['before removal', 'while loading', 'after loading'])(
    'releases the transferred hold exactly once when pointer-up arrives %s',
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
      const deck = addActor('deck');
      const picked = '_pickedActor';
      sim[picked] = deck;
      if (timing === 'before removal') pointerUp();
      sim.handleRemoveActor(deck.guid);
      const card = addActor('card');
      vi.spyOn(ClientActorBuilder, 'build').mockResolvedValueOnce(card);
      const spawning = sim.handleSpawnPickedActor(card.toState(), deck.guid);
      if (timing === 'while loading') pointerUp();
      await spawning;
      if (timing === 'after loading') pointerUp();

      expect(release).toHaveBeenCalledOnce();
      expect(release).toHaveBeenCalledWith(
        expect.objectContaining({ guid: timing === 'before removal' ? 'deck' : 'card' }),
      );
      expect(sim[picked]).toBeNull();
    },
  );

  it.each(['handleSpawnActor', 'handleSpawnPickedActor'] as const)(
    'discards an actor removed while %s is loading',
    async handler => {
      const actor = addActor('box');
      const state = actor.toState();
      actor.dispose();
      let complete!: (actor: ClientBase) => void;
      vi.spyOn(ClientActorBuilder, 'build').mockImplementation(
        () =>
          new Promise<ClientBase>(resolve => {
            complete = resolve;
          }),
      );
      const spawn = sim[handler](state);

      sim.handleRemoveActor('box');
      const loaded = addActor('box');
      complete(loaded);
      await spawn;

      expect(loaded.isDisposed()).toBe(true);
      expect(scene.actors).toHaveLength(0);
      expect(sim).toHaveProperty('_pickedActor', null);
    },
  );

  it('allows a new spawn with the same guid after removal while the old spawn is loading', async () => {
    const actor = addActor('box');
    const state = actor.toState();
    actor.dispose();
    let complete!: (actor: ClientBase) => void;
    const build = vi.spyOn(ClientActorBuilder, 'build').mockImplementationOnce(
      () =>
        new Promise<ClientBase>(resolve => {
          complete = resolve;
        }),
    );
    const staleSpawn = sim.handleSpawnActor(state);
    sim.handleRemoveActor('box');
    const replacement = addActor('box');
    build.mockResolvedValueOnce(replacement);
    await sim.handleSpawnActor(state);
    const staleActor = addActor('box');
    complete(staleActor);
    await staleSpawn;

    expect(staleActor.isDisposed()).toBe(true);
    expect(replacement.isDisposed()).toBe(false);
    expect(scene.actors).toEqual([replacement]);
  });
});
