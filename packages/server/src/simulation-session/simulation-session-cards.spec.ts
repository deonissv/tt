import { CreateBox, Logger, Quaternion } from '@babylonjs/core';
import { Logger as NestLogger } from '@nestjs/common';
import { ClientAction, ServerAction, type ServerActionMsg } from '@tt/actions';
import { Loader } from '@tt/loader';
import {
  ActorType,
  type ActorState,
  type BagState,
  type CardState,
  type DeckState,
  type SimulationStateSave,
  type UnknownActorState,
} from '@tt/states';
import { getPhSim } from '../../test/testUtils';
import { ActionHandler } from '../simulation/action-handler';
import { Card, ServerBase } from '../simulation/actors';
import { Simulation } from '../simulation/simulation';
import { SimulationFactory } from '../simulation/simulation.factory';
import { initHavok } from '../utils';
import { SimulationSession } from './simulation-session';
import type { SimulationSessionRequest } from './simulation-session-protocol';

const TICK_DELAY = 33;
const SAVE_DELAY = 1000;
const ALICE = { userId: 1, username: 'alice', code: 'alice-code', roleId: 0 };
const BOB = { userId: 2, username: 'bob', code: 'bob-code', roleId: 0 };
const FACE_DOWN: [number, number, number] = [Math.PI, 0, 0];
const HIDDEN = { faceURL: 'back.png', cols: 1, rows: 1, sequence: 0 };

const cardState = (guid: string, extra: Partial<CardState> = {}): CardState => ({
  type: ActorType.CARD,
  guid,
  name: guid,
  faceURL: 'private.png',
  backURL: 'back.png',
  cols: 2,
  rows: 2,
  sequence: 3,
  ...extra,
});
const deckState = (cards: CardState[], extra: Partial<DeckState> = {}): DeckState => ({
  type: ActorType.DECK,
  guid: 'deck',
  name: 'Deck',
  cards,
  ...extra,
});
const pawnState = (guid: string): ActorState => ({
  type: ActorType.ACTOR,
  guid,
  name: guid,
  model: { meshURL: 'box' },
});

describe('SimulationSession cards', () => {
  let sim: Simulation;
  let session: SimulationSession;
  let requests: SimulationSessionRequest[];

  beforeAll(async () => {
    Logger.LogLevels = 0;
    NestLogger.overrideLogger(false);
    await initHavok();
  });

  beforeEach(() => {
    vi.useFakeTimers();
    requests = [];
    vi.spyOn(Simulation.prototype, 'start').mockImplementation(() => undefined);
    session = new SimulationSession(
      { roomId: 1, code: 'room', authorId: 1, savingDelay: SAVE_DELAY, stateTickDelay: TICK_DELAY },
      new SimulationFactory(),
      request => {
        requests.push(request);
        if (request.kind === 'save-checkpoint' || request.kind === 'save-progress-update') {
          queueMicrotask(() => session.dispatch({ kind: 'progress-saved', success: true }));
        }
      },
    );
  });

  afterEach(() => {
    session.dispose();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  const add = (state: UnknownActorState) => new ServerBase(state, CreateBox(state.guid, {}, sim.scene));

  /** Starts the session with actors that are already loaded, as if `save` had produced them. */
  async function start(loaded: UnknownActorState[], save?: SimulationStateSave, failed: UnknownActorState[] = []) {
    sim = getPhSim();
    const actors = loaded.map(add);
    vi.spyOn(SimulationFactory.prototype, 'create').mockImplementation((_save, _loaded, _succeeded, onFailed) => {
      failed.forEach(state => onFailed?.(state));
      return Promise.resolve(sim);
    });
    await session.init({ kind: 'init', simSave: save ?? sim.toState() });
    requests.length = 0;
    return actors;
  }

  const join = (joinId: number, client = ALICE) => session.dispatch({ kind: 'client-joined', joinId, client });
  const wait = (ms: number) => vi.advanceTimersByTimeAsync(ms);
  const checkpoints = () => requests.flatMap(request => (request.kind === 'save-checkpoint' ? [request.save] : []));
  const updates = () => requests.flatMap(request => (request.kind === 'save-progress-update' ? [request.update] : []));
  const sentTo = (joinId: number): ServerActionMsg[] =>
    requests.flatMap(request =>
      request.kind === 'send-to' && request.joinId === joinId ? (request.msgs as ServerActionMsg[]) : [],
    );
  const lastState = () => requests.filter(request => request.kind === 'state').at(-1)?.state.actorStates;

  /** Starts a draw that does not finish until the returned callback runs. */
  function stallDraw(): () => void {
    let finish!: () => void;
    vi.spyOn(ActionHandler.prototype, 'handleActions').mockReturnValueOnce(
      new Promise<void>(resolve => (finish = resolve)),
    );
    session.dispatch({
      kind: 'client-message',
      joinId: 1,
      actions: [{ type: ClientAction.PICK_ITEM, payload: 'other' }],
    });
    return finish;
  }

  describe('hidden faces', () => {
    it('hides face-down decks and bag contents from a joining player without changing the saved cards', async () => {
      const deck = deckState([cardState('a'), cardState('b')], { transformation: { rotation: FACE_DOWN } });
      const bag: BagState = { type: ActorType.BAG, guid: 'bag', name: 'Bag', containedObjects: [{ ...deck }] };
      await start([deck, bag]);
      join(1);

      const redacted = { cards: [HIDDEN, HIDDEN] };
      expect(lastState()).toMatchObject([redacted, { containedObjects: [redacted] }]);
      expect(JSON.stringify(lastState())).not.toContain('private.png');
      expect(JSON.stringify(sim.toState())).toContain('private.png');
    });

    it('uses the exposed back for both rendered textures when joining a face-down mixed deck', async () => {
      const cards = [cardState('a'), cardState('b', { backURL: 'missing.png' })];
      await start([deckState(cards, { transformation: { rotation: FACE_DOWN } })]);
      join(1);
      expect(lastState()).toMatchObject([
        { cards: [{ backURL: 'back.png' }, { faceURL: 'back.png', backURL: 'missing.png' }] },
      ]);
    });

    it('isolates a malformed nested deck without exposing faces or losing the saved bag', async () => {
      vi.spyOn(Loader, 'loadMesh').mockImplementation(() => Promise.resolve(CreateBox('model')));
      vi.spyOn(Loader, 'fetchFile').mockResolvedValue(null);
      const deck = deckState([cardState('a'), cardState('b')], { transformation: { rotation: FACE_DOWN } });
      const invalid = { ...deck, cards: [null, deck.cards[0]] } as unknown as DeckState;
      const bag = { type: ActorType.BAG as const, name: 'Bag' };
      const nested: BagState = {
        ...bag,
        guid: 'outer',
        containedObjects: [{ ...bag, guid: 'bag', containedObjects: [invalid] }],
      };
      await session.init({
        kind: 'init',
        simSave: { actorStates: [nested, { ...deck, cards: [deck.cards[1]] }] },
      });

      expect(lastState()).toMatchObject([{ guid: 'b' }]);
      expect(JSON.stringify(lastState())).not.toContain('private.png');
      await wait(SAVE_DELAY);
      expect(checkpoints()[0].actorStates).toContainEqual(nested);
    });

    it('keeps a face-down replacement private to the holding tab', async () => {
      await start([]);
      join(1);
      join(2);
      const card = new Card(
        cardState('a', { transformation: { rotation: FACE_DOWN } }),
        CreateBox('card', {}, sim.scene),
      );
      card.pick(ALICE.code, 1, 'deck', 'tab/1');
      card.holdOwner = session.clients.get(1)!.connectionId;
      await wait(TICK_DELAY);

      expect(sentTo(1)).toMatchObject([
        { type: ServerAction.SPAWN_PICKED_ACTOR, payload: { state: { faceURL: 'private.png' } } },
      ]);
      expect(sentTo(2)).toMatchObject([{ type: ServerAction.SPAWN_ACTOR, payload: HIDDEN }]);
    });

    it('reveals a hidden snapshot card only to its new holding connection', async () => {
      await start([]);
      const card = new Card(
        cardState('a', { transformation: { rotation: FACE_DOWN } }),
        CreateBox('card', {}, sim.scene),
      );
      join(1);
      join(2, BOB);
      join(3);
      requests.length = 0;
      session.dispatch({
        kind: 'client-message',
        joinId: 1,
        actions: [{ type: ClientAction.PICK_ACTOR, payload: card.guid }],
      });
      expect(card.picked).toBe(ALICE.code);
      await wait(TICK_DELAY * 2);

      expect(sentTo(1)).toMatchObject([
        { type: ServerAction.RERENDER_CARD, payload: { guid: card.guid, grid: { faceURL: 'private.png' } } },
      ]);
      expect(sentTo(2)).toEqual([]);
      expect(sentTo(3)).toEqual([]);
    });

    it('reveals a loose card to a player joining just past edge-on within rotation precision', async () => {
      const pitch = Math.PI / 2;
      const [card] = await start([cardState('a', { transformation: { rotation: [pitch - 0.0001, 0, 0] } })]);
      join(1);
      card.rotationQuaternion = Quaternion.FromEulerAngles(pitch + 0.0001, 0, 0);
      join(2, BOB);
      expect(lastState()).toMatchObject([HIDDEN]);

      card.rotationQuaternion = Quaternion.Identity();
      await wait(TICK_DELAY);
      expect(sentTo(2).find(msg => msg.type === ServerAction.RERENDER_CARD)?.payload).toMatchObject({
        guid: 'a',
        grid: { faceURL: 'private.png' },
      });
    });

    it('reveals a deck flipped between the initial snapshot and the first tick', async () => {
      const [deck] = await start([
        deckState([cardState('a'), cardState('b')], { transformation: { rotation: FACE_DOWN } }),
      ]);
      join(1);
      deck.rotationQuaternion = Quaternion.Identity();
      await wait(TICK_DELAY);
      expect(sentTo(1).find(msg => msg.type === ServerAction.RERENDER_DECK)?.payload).toMatchObject({
        grid: { faceURL: 'private.png' },
      });
    });

    it('sends a newly merged deck only once to a player joining before the next tick', async () => {
      await start([]);
      join(1);
      requests.length = 0;
      add(deckState([cardState('a'), cardState('b')]));
      join(2, BOB);
      await wait(TICK_DELAY);

      expect(sentTo(1)).toMatchObject([{ type: ServerAction.SPAWN_ACTOR, payload: { guid: 'deck' } }]);
      expect(lastState()).toMatchObject([{ guid: 'deck' }]);
      expect(sentTo(2)).toEqual([]);
    });
  });

  describe('holds', () => {
    it('releases only the holds of the tab that closed', async () => {
      const [first, second] = await start([pawnState('first'), pawnState('second')]);
      join(1);
      join(2);
      const pick = (joinId: number, guid: string) =>
        session.dispatch({
          kind: 'client-message',
          joinId,
          actions: [{ type: ClientAction.PICK_ACTOR, payload: guid }],
        });
      pick(1, 'first');
      pick(2, 'second');
      session.dispatch({ kind: 'client-left', joinId: 1 });
      expect(first.picked).toBeNull();
      expect(second.picked).toBe(ALICE.code);
    });

    it.each([false, true])('replays a release after a failed close without merging (moved=%s)', async moved => {
      await start([]);
      join(1);
      const card = new Card(cardState('a'), CreateBox('drawn', {}, sim.scene));
      const support = new Card(cardState('b'), CreateBox('support', {}, sim.scene));
      support.position.y = 2;
      card.position.y = 4;
      card.pick(ALICE.code, 1);
      card.holdOwner = session.clients.get(1)!.connectionId;

      session.dispatch({ kind: 'close-room' });
      if (moved) {
        session.dispatch({
          kind: 'client-message',
          joinId: 1,
          actions: [{ type: ClientAction.MOVE_ACTOR, payload: { guid: 'a', position: [8, 0] } }],
        });
      }
      session.dispatch({
        kind: 'client-message',
        joinId: 1,
        actions: [{ type: ClientAction.RELEASE_ACTOR, payload: 'a' }],
      });
      expect(card.picked).toBe(ALICE.code);

      session.dispatch({ kind: 'resume-room' });
      await wait(0);
      expect(card.picked).toBeNull();
      expect(card.isDisposed()).toBe(false);
      expect(support.isDisposed()).toBe(false);
    });
  });

  describe('checkpoints', () => {
    it('saves a normalized single card once, alongside an unrelated actor that failed to load', async () => {
      const missing = pawnState('missing');
      const deck = deckState([cardState('a')]);
      await start([cardState('a')], { actorStates: [deck, missing] }, [missing]);
      join(1);
      await wait(SAVE_DELAY * 2);
      expect(checkpoints()).toEqual([{ ...sim.toState(), actorStates: [...sim.toState().actorStates!, missing] }]);
      expect(lastState()).toHaveLength(1);
    });

    it('saves recovered card geometry once even with the same GUID', async () => {
      await start([cardState('a', { faceAspectRatio: 0.7 })], {
        actorStates: [cardState('a', { faceAspectRatio: 1 })],
      });
      await wait(SAVE_DELAY * 2);
      expect(checkpoints()).toEqual([sim.toState()]);
    });

    it('saves a different card that reuses a GUID between saves', async () => {
      const [original] = await start([cardState('a')]);
      original.dispose();
      add(cardState('a', { sequence: 1 }));
      await wait(SAVE_DELAY);
      expect(checkpoints()).toEqual([sim.toState()]);
    });

    it('does not repeat the full save of an unchanged deck', async () => {
      const [deck] = await start([deckState([cardState('a'), cardState('b')])]);
      deck.position.x = 4;
      await wait(SAVE_DELAY * 2);
      expect(checkpoints()).toEqual([]);
      expect(updates()).toHaveLength(1);
    });

    it('skips redundant saves when a saved deck reloads without face metadata', async () => {
      vi.spyOn(Loader, 'loadMesh').mockImplementation(() => Promise.resolve(CreateBox('deck')));
      vi.spyOn(Loader, 'fetchFile').mockResolvedValue(null);
      const factory = new SimulationFactory();
      sim = await factory.create({ actorStates: [deckState([cardState('a'), cardState('b')])] });
      vi.spyOn(SimulationFactory.prototype, 'create').mockResolvedValue(sim);
      const saved = JSON.parse(JSON.stringify(sim.toState())) as SimulationStateSave;
      expect(saved.actorStates).toHaveLength(1);
      await session.init({ kind: 'init', simSave: saved });
      await wait(SAVE_DELAY);
      expect(checkpoints()).toEqual([]);
    });

    it('saves a shuffle of distinct faces sharing a GUID only once', async () => {
      const cards = [0, 1].map(sequence => cardState('shared', { sequence }));
      const [deck] = await start([deckState(cards)]);
      (deck.__state as DeckState).cards = [...cards].reverse();
      await wait(SAVE_DELAY * 2);
      expect(checkpoints()).toEqual([sim.toState()]);
    });

    it('saves a merge and a collapse even when no surviving actor moved', async () => {
      const cards = [cardState('a'), cardState('b')];
      const loose = await start(cards);
      loose.forEach(card => card.dispose());
      const deck = add(deckState(cards));
      await wait(SAVE_DELAY);
      expect(checkpoints()).toEqual([sim.toState()]);

      deck.dispose();
      cards.forEach(add);
      await wait(SAVE_DELAY * 2);
      expect(checkpoints()).toHaveLength(2);
      expect(checkpoints()[1]).toEqual(sim.toState());
    });

    it('saves a single card drawn from a bag even though no deck appears on the table', async () => {
      const bag: BagState = {
        type: ActorType.BAG,
        guid: 'bag',
        name: 'Bag',
        containedObjects: [deckState([cardState('a')])],
      };
      const [bagActor] = await start([bag]);
      (bagActor.__state as BagState).containedObjects = [];
      add(cardState('a'));
      await wait(SAVE_DELAY * 2);
      expect(checkpoints()).toEqual([sim.toState()]);
    });

    it('retries a failed full save', async () => {
      await start([cardState('a')]);
      vi.spyOn(session, 'dispatch').mockImplementationOnce(() => {
        SimulationSession.prototype.dispatch.call(session, { kind: 'progress-saved', success: false });
      });
      add(cardState('b'));
      await wait(SAVE_DELAY);
      await wait(SAVE_DELAY);
      expect(checkpoints()).toHaveLength(2);
      expect(checkpoints()[1]).toEqual(sim.toState());
    });

    it('does not save a replacement card against a discarded deck during another draw', async () => {
      const deck = deckState([cardState('a'), cardState('b')]);
      const [original] = await start([deck]);
      join(1);
      const finish = stallDraw();
      original.dispose();
      add(cardState('a', { guid: deck.guid })).position.x = 8;
      await wait(SAVE_DELAY);
      expect(updates()).toEqual([]);
      expect(checkpoints()).toEqual([]);
      finish();
      await wait(SAVE_DELAY);
      expect(checkpoints()).toEqual([sim.toState()]);
    });

    it('saves unrelated movement during a stalled draw without saving a partial deck', async () => {
      const cards = [cardState('a'), cardState('b')];
      const [pawn, deck] = await start([pawnState('pawn'), deckState(cards)]);
      join(1);
      const finish = stallDraw();
      pawn.position.x = 5;
      (deck.__state as DeckState).cards = cards.slice(1);
      await wait(SAVE_DELAY * 2);
      expect(updates()).toMatchObject([{ actorStates: [{ guid: 'pawn', transformation: { position: [5, 0, 0] } }] }]);
      expect(updates()[0].actorStates).toHaveLength(1);
      expect(checkpoints()).toEqual([]);
      finish();
      await wait(SAVE_DELAY);
      expect(checkpoints()).toEqual([sim.toState()]);
    });

    it.each([false, true])('saves reassigned pawn identities with their movement (pending=%s)', async pending => {
      const pawn = pawnState('pawn');
      const [, second] = await start([pawn, pawnState('fresh')], { actorStates: [pawn, { ...pawn }] });
      join(1);
      const finish = pending ? stallDraw() : undefined;
      second.position.x = 7;
      await wait(SAVE_DELAY);
      expect(checkpoints()[0].actorStates).toMatchObject([
        { guid: 'pawn' },
        { guid: 'fresh', transformation: { position: [7, 0, 0] } },
      ]);
      finish?.();
    });

    it('saves the movement of a normalized single card while the first draw is still pending', async () => {
      const [loose] = await start([cardState('a')], { actorStates: [deckState([cardState('a')])] });
      join(1);
      const finish = stallDraw();
      loose.position.x = 7;
      await wait(SAVE_DELAY);
      expect(checkpoints()[0].actorStates).toMatchObject([{ guid: 'a', transformation: { position: [7, 0, 0] } }]);
      finish();
    });
  });
});
