import { CreateBox, Logger } from '@babylonjs/core';
import { Logger as NestLogger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import type { Room } from '@prisma/client';
import { ClientAction, ServerAction, type ServerActionMsg } from '@tt/actions';
import { Channel } from '@tt/channel';
import { Loader } from '@tt/loader';
import type { ActorState, BagState, DeckState, SimulationStateSave, UnknownActorState } from '@tt/states';
import { ActorType } from '@tt/states';
import { getPhSim } from '../../test/testUtils';
import type { ValidatedUser } from '../auth/validated-user';
import { ActionHandler } from '../simulation/action-handler';
import { Card, ServerBase } from '../simulation/actors';
import { Simulation } from '../simulation/simulation';
import { SimulationFactory } from '../simulation/simulation.factory';
import { initHavok } from '../utils';
import { AssetUrlService } from './asset-url.service';
import { Client } from './client';
import { InMemoryRoomRegistry, RoomRegistry } from './room-registry';
import { RoomsService } from './rooms.service';
import type { SimulationRoom } from './simulation-room';
import { SimulationRoomFactory } from './simulation-room.factory';

interface FakeSocket {
  user?: ValidatedUser;
  readyState: number;
  OPEN: number;
  send: (data: string) => void;
  close: () => void;
  onmessage?: (event: { target: FakeSocket; data: string }) => void;
  onclose?: (event: { target: FakeSocket }) => void;
}

function fakeSocket(user?: ValidatedUser): FakeSocket {
  return {
    user,
    readyState: 1,
    OPEN: 1,
    send: () => undefined,
    close: () => undefined,
  };
}

describe('SimulationRoom', () => {
  const user: ValidatedUser = { userId: 1, username: 'alice', code: 'alice-code', roleId: 0 };
  const otherUser: ValidatedUser = { userId: 2, username: 'bob', code: 'bob-code', roleId: 0 };

  let factory: SimulationRoomFactory;
  let registry: RoomRegistry;
  let roomsService: RoomsService;
  let saveRoomState: ReturnType<typeof vi.fn>;
  let actionsHandler: ActionHandler;
  let simulationFactory: SimulationFactory;
  let roomTable: Room;
  let room: SimulationRoom;
  let assetUrlService: AssetUrlService;

  beforeAll(async () => {
    Logger.LogLevels = 0; // silence BabylonJS
    NestLogger.overrideLogger(false); // silence the SimulationRoom Nest logger
    await initHavok();
  });

  beforeEach(async () => {
    saveRoomState = vi.fn();
    const moduleRef = await Test.createTestingModule({
      providers: [
        SimulationRoomFactory,
        ActionHandler,
        SimulationFactory,
        { provide: RoomRegistry, useClass: InMemoryRoomRegistry },
        { provide: AssetUrlService, useValue: { patchStateURLs: (state: unknown) => state } },
        {
          provide: RoomsService,
          useValue: {
            saveRoomState,
            saveRoomProgressUpdate: vi.fn(),
            saveRoomGameLoad: vi.fn(),
          },
        },
      ],
    }).compile();

    assetUrlService = moduleRef.get(AssetUrlService);
    factory = moduleRef.get(SimulationRoomFactory);
    registry = moduleRef.get(RoomRegistry);
    actionsHandler = moduleRef.get(ActionHandler);
    simulationFactory = moduleRef.get(SimulationFactory);
    roomsService = moduleRef.get(RoomsService);

    roomTable = {
      roomId: 1,
      code: 'room-1',
      type: 1,
      authorId: user.userId,
      savingDelay: 1000,
      stateTickDelay: 33,
    };

    room = factory.create(roomsService, roomTable);
  });

  afterEach(() => {
    room.wss.close();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  function connect(connectingUser?: ValidatedUser): FakeSocket {
    const socket = fakeSocket(connectingUser);
    room.wss.emit('connection', socket);
    return socket;
  }

  describe('factory.create', () => {
    it('produces a room with no clients or cursors', () => {
      expect(room.clients.size).toBe(0);
      expect(room.cursors.size).toBe(0);
    });

    it('initializes the download progress to zero', () => {
      expect(room.downloadProgress).toEqual({ total: 0, loaded: 0, succeeded: 0, failed: 0 });
    });

    it('starts listening on its websocket server', () => {
      expect(room.wss.listenerCount('connection')).toBe(1);
      expect(room.simSave).toBeUndefined();
    });
  });

  describe('connection handling', () => {
    it('registers a connecting client', () => {
      connect(user);

      expect(room.clients.size).toBe(1);
      const [client] = [...room.clients.values()];
      expect(client.userId).toBe(user.userId);
      expect(client.code).toBe(user.code);
    });

    it('wires message and close handlers onto the socket', () => {
      const socket = connect(user);

      expect(typeof socket.onmessage).toBe('function');
      expect(typeof socket.onclose).toBe('function');
    });

    it('throws when the socket has no authenticated user', () => {
      expect(() => connect()).toThrow('Unknown user connected');
    });

    it('does not push state before the simulation exists', () => {
      const sendSpy = vi.spyOn(Channel, 'send');

      connect(user);

      expect(sendSpy).not.toHaveBeenCalled();
    });

    it('cancels a pending close timeout when a client reconnects', () => {
      const stale = setTimeout(() => undefined, 1_000_000);
      room.closeTimeout = stale;
      const clearSpy = vi.spyOn(global, 'clearTimeout');

      connect(user);

      expect(clearSpy).toHaveBeenCalledWith(stale);
      clearTimeout(stale);
    });

    it('sends the current state to a client once the simulation is ready', () => {
      room.simulation = getPhSim();
      const sendSpy = vi.spyOn(Channel, 'send');

      const socket = connect(user);

      expect(sendSpy).toHaveBeenCalledTimes(1);
      expect(sendSpy.mock.calls[0][0]).toBe(socket);
    });
  });

  describe('connection lifecycle', () => {
    it('removes a client when its socket closes', () => {
      const socket = connect(user);
      expect(room.clients.size).toBe(1);

      socket.onclose?.({ target: socket });

      expect(room.clients.size).toBe(0);
    });

    it('forgets the client cursor on close', () => {
      const socket = connect(user);
      room.cursors.set(user.code, [1, 2]);

      socket.onclose?.({ target: socket });

      expect(room.cursors.has(user.code)).toBe(false);
    });

    it('releases the actor a disconnecting client holds', () => {
      room.simulation = getPhSim();
      new ServerBase(
        { type: ActorType.ACTOR, guid: 'box', name: 'box', model: { meshURL: '' } },
        CreateBox('box', { size: 1 }),
      );
      const socket = connect(user);

      socket.onmessage?.({
        target: socket,
        data: JSON.stringify([{ type: ClientAction.PICK_ACTOR, payload: 'box' }]),
      });
      const box = room.simulation.actors.find(actor => actor.guid === 'box');
      expect(box?.picked).toBe(user.code);

      socket.onclose?.({ target: socket });

      expect(room.simulation.actors.find(actor => actor.guid === 'box')?.picked).toBeNull();
    });

    it('leaves actors held by other clients alone when one disconnects', () => {
      room.simulation = getPhSim();
      new ServerBase(
        { type: ActorType.ACTOR, guid: 'box', name: 'box', model: { meshURL: '' } },
        CreateBox('box', { size: 1 }),
      );
      const socket = connect(user);
      const otherSocket = connect(otherUser);

      otherSocket.onmessage?.({
        target: otherSocket,
        data: JSON.stringify([{ type: ClientAction.PICK_ACTOR, payload: 'box' }]),
      });
      const box = room.simulation.actors.find(actor => actor.guid === 'box');
      expect(box?.picked).toBe(otherUser.code);

      socket.onclose?.({ target: socket });
      expect(box?.picked).toBe(otherUser.code);
    });

    it('schedules a room close once the last client leaves', () => {
      const socket = connect(user);

      socket.onclose?.({ target: socket });

      expect(room.closeTimeout).toBeDefined();
      clearTimeout(room.closeTimeout);
    });

    it('keeps the room open while other clients remain', () => {
      const socket = connect(user);
      connect(otherUser);

      socket.onclose?.({ target: socket });

      expect(room.clients.size).toBe(1);
      expect(room.closeTimeout).toBeUndefined();
    });
  });

  describe('onMessage', () => {
    it('records a cursor position reported by a client', () => {
      room.simulation = getPhSim();
      const socket = connect(user);

      socket.onmessage?.({
        target: socket,
        data: JSON.stringify([{ type: ClientAction.CURSOR, payload: [3, 4] }]),
      });

      expect(room.cursors.get(user.code)).toEqual([3, 4]);
    });

    it('forwards actions to the action handler', () => {
      room.simulation = getPhSim();
      const handleSpy = vi.spyOn(actionsHandler, 'handleActions');
      const socket = connect(user);

      socket.onmessage?.({
        target: socket,
        data: JSON.stringify([{ type: ClientAction.ROLL, payload: 'die-1' }]),
      });

      expect(handleSpy).toHaveBeenCalledTimes(1);
      const [actions, , client] = handleSpy.mock.calls[0];
      expect(actions).toEqual([{ type: ClientAction.ROLL, payload: 'die-1' }]);
      expect(client.code).toBe(user.code);
    });

    it('closes the room when its author sends CLOSE', async () => {
      room.simulation = getPhSim();
      const socket = connect(user); // user.userId === roomTable.authorId -> allowed to close

      socket.onmessage?.({
        target: socket,
        data: JSON.stringify([{ type: ClientAction.CLOSE, payload: null }]),
      });

      await vi.waitFor(() => expect(saveRoomState).toHaveBeenCalledWith(roomTable.code));
    });

    it('removes the room from the registry when it closes', async () => {
      room.simulation = getPhSim();
      expect(registry.get(roomTable.code)).toBe(room);
      const socket = connect(user);

      socket.onmessage?.({
        target: socket,
        data: JSON.stringify([{ type: ClientAction.CLOSE, payload: null }]),
      });

      await vi.waitFor(() => expect(registry.get(roomTable.code)).toBeUndefined());
    });

    it('ignores CLOSE from a non-author client', () => {
      room.simulation = getPhSim();
      const socket = connect(otherUser); // not the author

      socket.onmessage?.({
        target: socket,
        data: JSON.stringify([{ type: ClientAction.CLOSE, payload: null }]),
      });

      expect(saveRoomState).not.toHaveBeenCalled();
    });
  });

  describe('closeRoom', () => {
    function sendClose(socket: FakeSocket) {
      socket.onmessage?.({
        target: socket,
        data: JSON.stringify([{ type: ClientAction.CLOSE, payload: null }]),
      });
    }

    it('ignores shutdown and release frames until the simulation exists', async () => {
      const sim = getPhSim();
      vi.spyOn(sim, 'start').mockImplementation(() => undefined);
      vi.spyOn(simulationFactory, 'create').mockResolvedValue(sim);
      const initializing = room.init();
      const socket = connect(user);
      try {
        socket.onmessage?.({
          target: socket,
          data: JSON.stringify([
            { type: ClientAction.CLOSE, payload: null },
            { type: ClientAction.RELEASE_ACTOR, payload: 'card' },
          ]),
        });
        sendClose(socket);
        sendClose(socket);
        await initializing;
        expect(room.isClosing).toBe(false);
        expect(saveRoomState).not.toHaveBeenCalled();
        sendClose(socket);
        await vi.waitFor(() => expect(sim.scene.isDisposed).toBe(true));
      } finally {
        await initializing;
        clearInterval(room.savingInterval);
        clearInterval(room.tickInterval);
        if (!sim.scene.isDisposed) sim.dispose();
      }
    });

    it('stops the render loop and disposes the simulation', async () => {
      const sim = getPhSim();
      room.simulation = sim;
      const socket = connect(user);

      sendClose(socket);

      await vi.waitFor(() => expect(sim.scene.isDisposed).toBe(true));
      expect(saveRoomState).toHaveBeenCalledWith(roomTable.code);
      expect(sim.engine.isDisposed).toBe(true);
      expect(sim.engine.activeRenderLoops.length).toBe(0);
    });

    it('saves the room state before disposing the simulation', async () => {
      const sim = getPhSim();
      room.simulation = sim;
      let disposedWhenSaved: boolean | undefined;
      saveRoomState.mockImplementation(() => {
        disposedWhenSaved = sim.scene.isDisposed;
      });
      const socket = connect(user);

      sendClose(socket);

      await vi.waitFor(() => expect(sim.scene.isDisposed).toBe(true));
      expect(disposedWhenSaved).toBe(false);
    });

    it('saves only once and ignores new work throughout shutdown', async () => {
      const sim = getPhSim();
      room.simulation = sim;
      const socket = connect(user);
      const handleSpy = vi.spyOn(actionsHandler, 'handleActions');
      let finishSaving!: () => void;
      saveRoomState.mockReturnValue(new Promise<void>(resolve => (finishSaving = resolve)));

      sendClose(socket);
      sendClose(socket);
      socket.onmessage?.({
        target: socket,
        data: JSON.stringify([{ type: ClientAction.ROLL, payload: 'die-1' }]),
      });
      const newcomer = fakeSocket(otherUser);
      const closeSpy = vi.spyOn(newcomer, 'close');
      room.wss.emit('connection', newcomer);

      await vi.waitFor(() => expect(saveRoomState).toHaveBeenCalledTimes(1));
      expect(sim.scene.isDisposed).toBe(false);
      expect(handleSpy).not.toHaveBeenCalled();
      expect(closeSpy).toHaveBeenCalledOnce();
      expect(room.clients.size).toBe(1);

      finishSaving();
      await vi.waitFor(() => expect(sim.scene.isDisposed).toBe(true));
      sendClose(socket);
      socket.onclose?.({ target: socket });

      expect(saveRoomState).toHaveBeenCalledTimes(1);
      expect(room.closeTimeout).toBeUndefined();
    });

    it('waits for an in-flight draw before saving and disposing its scene', async () => {
      const sim = getPhSim();
      room.simulation = sim;
      const socket = connect(user);
      let finishDraw!: () => void;
      const pending = new Promise<void>(resolve => (finishDraw = resolve));
      vi.spyOn(actionsHandler, 'handlePickItem').mockReturnValue(pending);
      socket.onmessage?.({
        target: socket,
        data: JSON.stringify([{ type: ClientAction.PICK_ITEM, payload: 'bag' }]),
      });

      sendClose(socket);
      await Promise.resolve();
      expect(saveRoomState).not.toHaveBeenCalled();
      expect(sim.scene.isDisposed).toBe(false);

      finishDraw();

      await vi.waitFor(() => expect(sim.scene.isDisposed).toBe(true));
      expect(saveRoomState).toHaveBeenCalledOnce();
    });

    it('allows retries after a pending draw exceeds the shutdown deadline', async () => {
      vi.useFakeTimers();
      const sim = getPhSim();
      room.simulation = sim;
      const socket = connect(user);
      let finishDraw!: () => void;
      vi.spyOn(actionsHandler, 'handlePickItem').mockReturnValue(new Promise<void>(resolve => (finishDraw = resolve)));
      socket.onmessage?.({
        target: socket,
        data: JSON.stringify([{ type: ClientAction.PICK_ITEM, payload: 'bag' }]),
      });

      sendClose(socket);
      await vi.advanceTimersByTimeAsync(30 * 1000);
      expect(sim.scene.isDisposed).toBe(false);
      expect(saveRoomState).not.toHaveBeenCalled();
      connect(otherUser);
      expect(room.clients.size).toBe(2);

      finishDraw();
      await vi.advanceTimersByTimeAsync(0);
      sendClose(socket);
      await vi.advanceTimersByTimeAsync(0);

      expect(saveRoomState).toHaveBeenCalledOnce();
      expect(sim.scene.isDisposed).toBe(true);
    });

    it('retries a failed save automatically if the last client left during shutdown', async () => {
      vi.useFakeTimers();
      const sim = getPhSim();
      room.simulation = sim;
      const socket = connect(user);
      let failSaving!: (error: Error) => void;
      saveRoomState.mockReturnValueOnce(new Promise<void>((_resolve, reject) => (failSaving = reject)));

      sendClose(socket);
      await Promise.resolve();
      socket.onclose?.({ target: socket });
      failSaving(new Error('database unavailable'));
      await vi.advanceTimersByTimeAsync(0);
      expect(sim.scene.isDisposed).toBe(false);

      await vi.advanceTimersByTimeAsync(5 * 60 * 1000);

      expect(saveRoomState).toHaveBeenCalledTimes(2);
      expect(sim.scene.isDisposed).toBe(true);
    });

    it('keeps unsaved state available and allows shutdown to be retried after a save failure', async () => {
      const sim = getPhSim();
      room.simulation = sim;
      saveRoomState.mockRejectedValueOnce(new Error('database unavailable'));
      const socket = connect(user);

      sendClose(socket);

      await vi.waitFor(() => expect(saveRoomState).toHaveBeenCalledOnce());
      expect(registry.get(roomTable.code)).toBe(room);
      expect(sim.scene.isDisposed).toBe(false);

      sendClose(socket);

      await vi.waitFor(() => expect(registry.get(roomTable.code)).toBeUndefined());
      expect(saveRoomState).toHaveBeenCalledTimes(2);
      expect(sim.scene.isDisposed).toBe(true);
      expect(sim.engine.isDisposed).toBe(true);
    });

    it('disposes the simulation when an empty room times out', async () => {
      vi.useFakeTimers();
      const sim = getPhSim();
      room.simulation = sim;
      const socket = connect(user);

      socket.onclose?.({ target: socket });
      await vi.runOnlyPendingTimersAsync();

      expect(saveRoomState).toHaveBeenCalledWith(roomTable.code);
      expect(sim.scene.isDisposed).toBe(true);
      expect(sim.engine.isDisposed).toBe(true);
    });
  });

  describe('hidden deck faces', () => {
    const hidden = { faceURL: 'back.png', cols: 1, rows: 1, sequence: 0 };
    let deck: DeckState;
    let bag: BagState;

    beforeEach(() => {
      const cards = ['a', 'b'].map(guid => ({
        type: ActorType.CARD as const,
        guid,
        name: guid,
        faceURL: 'private.png',
        backURL: 'back.png',
        cols: 2,
        rows: 2,
        sequence: 3,
      }));
      deck = { type: ActorType.DECK, guid: 'deck', name: 'Deck', cards, transformation: { rotation: [Math.PI, 0, 0] } };
      bag = { type: ActorType.BAG, guid: 'bag', name: 'Bag', containedObjects: [deck] };
    });

    it('isolates a malformed nested deck without exposing faces or losing the saved bag', async () => {
      vi.useFakeTimers();
      vi.spyOn(Loader, 'loadMesh').mockImplementation(() => Promise.resolve(CreateBox('model')));
      vi.spyOn(Loader, 'fetchFile').mockResolvedValue(null);
      vi.spyOn(Simulation.prototype, 'start').mockImplementation(() => undefined);
      const invalid = { ...deck, cards: [null, deck.cards[0]] } as unknown as DeckState;
      const nested = { ...bag, guid: 'outer', containedObjects: [{ ...bag, containedObjects: [invalid] }] };
      const singleton = { ...deck, cards: [deck.cards[1]] };
      try {
        await room.init({ actorStates: [nested, singleton] });
        const snapshot = room.getSimulationState();
        expect(snapshot.actorStates).toMatchObject([{ guid: 'b' }]);
        expect(JSON.stringify(snapshot)).not.toContain('private.png');
        await vi.advanceTimersByTimeAsync(roomTable.savingDelay);
        expect(saveRoomState).toHaveBeenCalledWith(
          roomTable.code,
          expect.objectContaining({
            actorStates: expect.arrayContaining([nested]) as UnknownActorState[],
          }),
        );
      } finally {
        clearInterval(room.savingInterval);
        clearInterval(room.tickInterval);
        room.simulation?.dispose();
      }
    });

    it('uses the exposed back for both rendered textures when joining a face-down mixed deck', () => {
      const sim = getPhSim();
      room.simulation = sim;
      deck.cards[1].backURL = 'missing.png';
      vi.spyOn(sim, 'toState').mockReturnValue({ actorStates: [deck] });
      try {
        expect(room.getSimulationState().actorStates).toMatchObject([
          { cards: [{ backURL: 'back.png' }, { faceURL: 'back.png', backURL: 'missing.png' }] },
        ]);
        expect(deck.cards[1].faceURL).toBe('private.png');
      } finally {
        sim.dispose();
      }
    });

    it('checkpoints a normalized singleton alongside an unrelated failed actor', async () => {
      vi.useFakeTimers();
      const sim = getPhSim();
      const failed: ActorState = {
        type: ActorType.ACTOR,
        guid: 'missing',
        name: 'Missing',
        model: { meshURL: 'missing.obj' },
      };
      vi.spyOn(sim, 'start').mockImplementation(() => undefined);
      vi.spyOn(simulationFactory, 'create').mockImplementation((_save, _loaded, _ok, fail) => {
        fail?.(failed);
        return Promise.resolve(sim);
      });
      const loose = { ...deck.cards[0], transformation: { position: [5, 1, 0] as [number, number, number] } };
      vi.spyOn(sim, 'toState').mockReturnValue({ actorStates: [loose] });
      try {
        await room.init({ actorStates: [{ ...deck, cards: [deck.cards[0]] }, failed] });
        await vi.advanceTimersByTimeAsync(roomTable.savingDelay * 2);
        expect(saveRoomState).toHaveBeenCalledExactlyOnceWith(roomTable.code, { actorStates: [loose, failed] });
        expect(room.getSimulationState().actorStates).toEqual([loose]);
      } finally {
        clearInterval(room.savingInterval);
        clearInterval(room.tickInterval);
        sim.dispose();
      }
    });

    it('checkpoints recovered loose card geometry once even with the same GUID', async () => {
      vi.useFakeTimers();
      const sim = getPhSim();
      vi.spyOn(sim, 'start').mockImplementation(() => undefined);
      vi.spyOn(simulationFactory, 'create').mockResolvedValue(sim);
      new ServerBase({ ...deck.cards[0], faceAspectRatio: 0.7 }, CreateBox('recovered', {}, sim.scene));
      try {
        await room.init({ actorStates: [{ ...deck.cards[0], faceAspectRatio: 1 }] });
        await vi.advanceTimersByTimeAsync(roomTable.savingDelay * 2);
        expect(saveRoomState).toHaveBeenCalledWith(roomTable.code, sim.toState());
        expect(saveRoomState).toHaveBeenCalledOnce();
      } finally {
        clearInterval(room.savingInterval);
        clearInterval(room.tickInterval);
        sim.dispose();
      }
    });

    it('checkpoints a different loose card reusing the same GUID between saves', async () => {
      vi.useFakeTimers();
      const sim = getPhSim();
      vi.spyOn(sim, 'start').mockImplementation(() => undefined);
      vi.spyOn(simulationFactory, 'create').mockResolvedValue(sim);
      const original = new ServerBase(deck.cards[0], CreateBox('original', {}, sim.scene));
      try {
        await room.init(sim.toState());
        original.dispose();
        new ServerBase({ ...deck.cards[0], sequence: 1 }, CreateBox('replacement', {}, sim.scene));
        await vi.advanceTimersByTimeAsync(roomTable.savingDelay);
        expect(saveRoomState).toHaveBeenCalledWith(roomTable.code, sim.toState());
      } finally {
        clearInterval(room.savingInterval);
        clearInterval(room.tickInterval);
        sim.dispose();
      }
    });

    it('does not save a replacement card position against a discarded deck during another draw', async () => {
      vi.useFakeTimers();
      const sim = getPhSim();
      vi.spyOn(sim, 'start').mockImplementation(() => undefined);
      vi.spyOn(simulationFactory, 'create').mockResolvedValue(sim);
      const original = new ServerBase(deck, CreateBox('original', {}, sim.scene));
      const saveUpdate = vi.spyOn(roomsService, 'saveRoomProgressUpdate');
      let finish!: () => void;
      vi.spyOn(actionsHandler, 'handlePickItem').mockReturnValue(new Promise(resolve => (finish = resolve)));
      try {
        await room.init(sim.toState());
        const socket = connect(user);
        socket.onmessage?.({
          target: socket,
          data: JSON.stringify([{ type: ClientAction.PICK_ITEM, payload: 'other' }]),
        });
        socket.onclose?.({ target: socket });
        original.dispose();
        const replacement = new ServerBase({ ...deck.cards[0], guid: deck.guid }, CreateBox('card', {}, sim.scene));
        replacement.position.x = 8;
        await vi.advanceTimersByTimeAsync(roomTable.savingDelay);
        expect(saveUpdate).not.toHaveBeenCalled();
        finish();
        await vi.advanceTimersByTimeAsync(roomTable.savingDelay);
        expect(saveRoomState).toHaveBeenCalledWith(roomTable.code, sim.toState());
      } finally {
        finish();
        clearTimeout(room.closeTimeout);
        clearInterval(room.savingInterval);
        clearInterval(room.tickInterval);
        sim.dispose();
      }
    });

    it('persists unrelated movement during a stalled draw without checkpointing a partial deck', async () => {
      vi.useFakeTimers();
      const sim = getPhSim();
      vi.spyOn(sim, 'start').mockImplementation(() => undefined);
      vi.spyOn(simulationFactory, 'create').mockResolvedValue(sim);
      const moving = new ServerBase<ActorState>(
        { type: ActorType.ACTOR, guid: 'moving', name: 'Moving', model: { meshURL: 'box' } },
        CreateBox('moving', {}, sim.scene),
      );
      const snapshot = vi.spyOn(sim, 'toState').mockImplementation(() => ({ actorStates: [moving.toState(), deck] }));
      const saveUpdate = vi.spyOn(roomsService, 'saveRoomProgressUpdate');
      let finish!: () => void;
      vi.spyOn(actionsHandler, 'handlePickItem').mockReturnValue(new Promise(resolve => (finish = resolve)));
      try {
        await room.init(sim.toState());
        const socket = connect(user);
        socket.onmessage?.({
          target: socket,
          data: JSON.stringify([{ type: ClientAction.PICK_ITEM, payload: deck.guid }]),
        });
        socket.onclose?.({ target: socket });
        moving.position.x = 5;
        snapshot.mockImplementation(() => ({
          actorStates: [moving.toState(), { ...deck, cards: deck.cards.slice(1) }],
        }));
        await vi.advanceTimersByTimeAsync(roomTable.savingDelay * 2);
        expect(saveUpdate).toHaveBeenCalledExactlyOnceWith(roomTable.code, {
          actorStates: [{ guid: 'moving', transformation: { position: [5, 0, 0] } }],
        });
        expect(saveRoomState).not.toHaveBeenCalled();
        finish();
        snapshot.mockImplementation(() => ({ actorStates: [moving.toState(), ...deck.cards] }));
        await vi.advanceTimersByTimeAsync(roomTable.savingDelay);
        expect(saveRoomState).toHaveBeenCalledWith(roomTable.code, sim.toState());
      } finally {
        finish();
        clearTimeout(room.closeTimeout);
        clearInterval(room.savingInterval);
        clearInterval(room.tickInterval);
        sim.dispose();
      }
    });

    it.each([false, true])('checkpoints reassigned pawn identities with movement (pending=%s)', async pending => {
      vi.useFakeTimers();
      const sim = getPhSim();
      vi.spyOn(sim, 'start').mockImplementation(() => undefined);
      vi.spyOn(simulationFactory, 'create').mockResolvedValue(sim);
      const pawn: ActorState = { type: ActorType.ACTOR, guid: 'pawn', name: 'pawn', model: { meshURL: 'box' } };
      new ServerBase(pawn, CreateBox('one', {}, sim.scene));
      const second = new ServerBase({ ...pawn, guid: 'fresh' }, CreateBox('two', {}, sim.scene));
      let finish!: () => void;
      vi.spyOn(actionsHandler, 'handlePickItem').mockReturnValue(new Promise(resolve => (finish = resolve)));
      try {
        await room.init({ actorStates: [pawn, { ...pawn }] });
        if (pending) {
          const socket = connect(user);
          socket.onmessage?.({
            target: socket,
            data: JSON.stringify([{ type: ClientAction.PICK_ITEM, payload: 'other' }]),
          });
        }
        second.position.x = 7;
        await vi.advanceTimersByTimeAsync(roomTable.savingDelay);
        expect(saveRoomState.mock.calls[0]).toMatchObject([
          roomTable.code,
          { actorStates: [{ guid: 'pawn' }, { guid: 'fresh', transformation: { position: [7, 0, 0] } }] },
        ]);
      } finally {
        finish();
        clearInterval(room.savingInterval);
        clearInterval(room.tickInterval);
        sim.dispose();
      }
    });

    it('saves normalized singleton movement while the first draw is still pending', async () => {
      vi.useFakeTimers();
      const sim = getPhSim();
      vi.spyOn(sim, 'start').mockImplementation(() => undefined);
      vi.spyOn(simulationFactory, 'create').mockResolvedValue(sim);
      const loose = new ServerBase(deck.cards[0], CreateBox('card', {}, sim.scene));
      let finish!: () => void;
      vi.spyOn(actionsHandler, 'handlePickItem').mockReturnValue(new Promise(resolve => (finish = resolve)));
      try {
        await room.init({ actorStates: [{ ...deck, cards: [deck.cards[0]] }] });
        const socket = connect(user);
        socket.onmessage?.({
          target: socket,
          data: JSON.stringify([{ type: ClientAction.PICK_ITEM, payload: 'other' }]),
        });
        socket.onclose?.({ target: socket });
        loose.position.x = 7;
        await vi.advanceTimersByTimeAsync(roomTable.savingDelay);
        expect(saveRoomState.mock.calls[0]).toMatchObject([
          roomTable.code,
          { actorStates: [{ guid: loose.guid, transformation: { position: [7, 0, 0] } }] },
        ]);
      } finally {
        finish();
        clearTimeout(room.closeTimeout);
        clearInterval(room.savingInterval);
        clearInterval(room.tickInterval);
        sim.dispose();
      }
    });

    it('checkpoints a singleton normalized on load before saving moves under the card GUID', async () => {
      vi.useFakeTimers();
      const sim = getPhSim();
      vi.spyOn(sim, 'start').mockImplementation(() => undefined);
      vi.spyOn(simulationFactory, 'create').mockResolvedValue(sim);
      const cards = deck.cards.slice(0, 1);
      const normalized = { actorStates: cards };
      vi.spyOn(sim, 'toState').mockReturnValue(normalized);
      try {
        await room.init({ actorStates: [{ ...deck, cards }] });
        await vi.advanceTimersByTimeAsync(roomTable.savingDelay);
        expect(saveRoomState).toHaveBeenCalledWith(roomTable.code, normalized);
      } finally {
        clearInterval(room.savingInterval);
        clearInterval(room.tickInterval);
        sim.dispose();
      }
    });

    it('checkpoints a singleton drawn from a bag even though no deck appears on the table', async () => {
      vi.useFakeTimers();
      const sim = getPhSim();
      vi.spyOn(sim, 'start').mockImplementation(() => undefined);
      vi.spyOn(simulationFactory, 'create').mockResolvedValue(sim);
      const cards = deck.cards.slice(0, 1);
      const initial = { actorStates: [{ ...bag, containedObjects: [{ ...deck, cards }] }] };
      const afterDraw = { actorStates: [{ ...bag, containedObjects: [] }, ...cards] };
      const snapshot = vi.spyOn(sim, 'toState').mockReturnValue(initial);
      try {
        await room.init(initial);
        snapshot.mockReturnValue(afterDraw);
        await vi.advanceTimersByTimeAsync(roomTable.savingDelay * 2);
        expect(saveRoomState).toHaveBeenCalledExactlyOnceWith(roomTable.code, afterDraw);
      } finally {
        clearInterval(room.savingInterval);
        clearInterval(room.tickInterval);
        sim.dispose();
      }
    });

    it.each([false, true])(
      'recovers releases when a checkpoint prevents shutdown before the deadline (moving=%s)',
      async moving => {
        vi.useFakeTimers();
        const sim = getPhSim();
        vi.spyOn(sim, 'start').mockImplementation(() => undefined);
        vi.spyOn(simulationFactory, 'create').mockResolvedValue(sim);
        let finish!: () => void;
        saveRoomState.mockReturnValueOnce(new Promise<void>(resolve => (finish = resolve)));
        try {
          await room.init({ actorStates: [] });
          const owner = connect(user);
          const player = connect(otherUser);
          const card = new Card(deck.cards[0], CreateBox('drawn', {}, sim.scene));
          await vi.advanceTimersByTimeAsync(roomTable.savingDelay);
          expect(saveRoomState).toHaveBeenCalledOnce();
          if (moving) {
            const support = new Card(deck.cards[1], CreateBox('support', {}, sim.scene));
            support.position.y = 2;
            card.position.y = 4;
          }
          card.pick(otherUser.code, 1);
          owner.onmessage?.({ target: owner, data: JSON.stringify([{ type: ClientAction.CLOSE, payload: null }]) });
          if (moving) {
            player.onmessage?.({
              target: player,
              data: JSON.stringify([{ type: ClientAction.MOVE_ACTOR, payload: { guid: card.guid, position: [8, 0] } }]),
            });
          }
          player.onmessage?.({
            target: player,
            data: JSON.stringify([{ type: ClientAction.RELEASE_ACTOR, payload: card.guid }]),
          });
          await vi.advanceTimersByTimeAsync(30_000);
          expect(sim.scene.isDisposed).toBe(false);
          expect(card.picked).toBeNull();
          expect(card.isDisposed()).toBe(false);
        } finally {
          finish();
          clearInterval(room.savingInterval);
          clearInterval(room.tickInterval);
          sim.dispose();
        }
      },
    );

    it('finishes owner shutdown when an overlapping deck checkpoint fails', async () => {
      vi.useFakeTimers();
      const sim = getPhSim();
      vi.spyOn(sim, 'start').mockImplementation(() => undefined);
      vi.spyOn(simulationFactory, 'create').mockResolvedValue(sim);
      const loose = { actorStates: deck.cards };
      const merged = { actorStates: [deck] };
      const snapshot = vi.spyOn(sim, 'toState').mockReturnValue(loose);
      let failCheckpoint!: (error: Error) => void;
      saveRoomState.mockReturnValueOnce(new Promise<void>((_, reject) => (failCheckpoint = reject)));
      try {
        await room.init(loose);
        const owner = connect(user);
        connect(otherUser);
        new ServerBase(deck, CreateBox('deck', {}, sim.scene));
        snapshot.mockReturnValue(merged);
        await vi.advanceTimersByTimeAsync(roomTable.savingDelay);
        expect(saveRoomState).toHaveBeenCalledWith(roomTable.code, merged);

        owner.onmessage?.({ target: owner, data: JSON.stringify([{ type: ClientAction.CLOSE, payload: null }]) });
        owner.onclose?.({ target: owner });
        await vi.advanceTimersByTimeAsync(0);
        expect(saveRoomState).toHaveBeenCalledOnce();
        failCheckpoint(new Error('Transient checkpoint failure'));
        await vi.advanceTimersByTimeAsync(0);

        expect(saveRoomState).toHaveBeenLastCalledWith(roomTable.code);
        expect(sim.scene.isDisposed).toBe(true);
      } finally {
        clearInterval(room.savingInterval);
        clearInterval(room.tickInterval);
        if (!sim.scene.isDisposed) sim.dispose();
      }
    });

    it('skips redundant checkpoints when a saved deck reloads without face metadata', async () => {
      vi.useFakeTimers();
      vi.spyOn(Loader, 'loadMesh').mockImplementation(() => Promise.resolve(CreateBox('deck', {})));
      vi.spyOn(Loader, 'fetchFile').mockResolvedValue(null);
      const sim = await simulationFactory.create({ actorStates: [deck] });
      vi.spyOn(sim, 'start').mockImplementation(() => undefined);
      vi.spyOn(simulationFactory, 'create').mockResolvedValue(sim);
      const saved = JSON.parse(JSON.stringify(sim.toState())) as SimulationStateSave;
      try {
        expect(saved.actorStates).toHaveLength(1);
        await room.init(saved);
        await vi.advanceTimersByTimeAsync(roomTable.savingDelay);
        expect(saveRoomState).not.toHaveBeenCalled();
      } finally {
        clearInterval(room.savingInterval);
        clearInterval(room.tickInterval);
        sim.dispose();
      }
    });

    it('checkpoints a shuffle of distinct faces sharing a GUID only once', async () => {
      vi.useFakeTimers();
      const sim = getPhSim();
      vi.spyOn(sim, 'start').mockImplementation(() => undefined);
      vi.spyOn(simulationFactory, 'create').mockResolvedValue(sim);
      const cards = deck.cards.map((card, sequence) => ({ ...card, guid: 'shared', sequence }));
      const initial = { actorStates: [{ ...deck, cards }] };
      const shuffled = { actorStates: [{ ...deck, cards: [...cards].reverse() }] };
      const snapshot = vi.spyOn(sim, 'toState').mockReturnValue(initial);
      try {
        await room.init(initial);
        snapshot.mockReturnValue(shuffled);
        await vi.advanceTimersByTimeAsync(roomTable.savingDelay * 2);
        expect(saveRoomState).toHaveBeenCalledExactlyOnceWith(roomTable.code, shuffled);
      } finally {
        clearInterval(room.savingInterval);
        clearInterval(room.tickInterval);
        sim.dispose();
      }
    });

    it('writes the first merge checkpoint after the game load so resume selects the merge', async () => {
      vi.useFakeTimers();
      const sim = getPhSim();
      vi.spyOn(sim, 'start').mockImplementation(() => undefined);
      vi.spyOn(simulationFactory, 'create').mockResolvedValue(sim);
      const loose = { actorStates: deck.cards };
      const merged = { actorStates: [deck] };
      const snapshot = vi.spyOn(sim, 'toState').mockReturnValue(loose);
      let finishLoad!: () => void;
      vi.spyOn(roomsService, 'saveRoomGameLoad').mockReturnValue(new Promise(resolve => (finishLoad = resolve)));
      try {
        await room.init(loose, 1, 1);
        snapshot.mockReturnValue(merged);
        await vi.advanceTimersByTimeAsync(roomTable.savingDelay);
        expect(saveRoomState).not.toHaveBeenCalled();
        finishLoad();
        await vi.advanceTimersByTimeAsync(roomTable.savingDelay);
        expect(saveRoomState).toHaveBeenCalledExactlyOnceWith(roomTable.code, merged);
      } finally {
        clearInterval(room.savingInterval);
        clearInterval(room.tickInterval);
        sim.dispose();
      }
    });

    it('checkpoints a merge and a collapse even when no surviving actor moved', async () => {
      vi.useFakeTimers();
      const sim = getPhSim();
      vi.spyOn(sim, 'start').mockImplementation(() => undefined);
      vi.spyOn(simulationFactory, 'create').mockResolvedValue(sim);
      const loose = { actorStates: deck.cards };
      const merged = { actorStates: [deck] };
      const snapshot = vi.spyOn(sim, 'toState').mockReturnValue(loose);
      try {
        await room.init(loose);
        snapshot.mockReturnValue(merged);
        await vi.advanceTimersByTimeAsync(roomTable.savingDelay);
        expect(saveRoomState).toHaveBeenCalledWith(roomTable.code, merged);

        snapshot.mockReturnValue(loose);
        await vi.advanceTimersByTimeAsync(roomTable.savingDelay * 2);
        expect(saveRoomState).toHaveBeenLastCalledWith(roomTable.code, loose);
        expect(saveRoomState).toHaveBeenCalledTimes(2);
      } finally {
        clearInterval(room.savingInterval);
        clearInterval(room.tickInterval);
        sim.dispose();
      }
    });

    it('sends a newly merged deck only once to a player joining before the next tick', async () => {
      vi.useFakeTimers();
      const sim = getPhSim();
      vi.spyOn(sim, 'start').mockImplementation(() => undefined);
      vi.spyOn(simulationFactory, 'create').mockResolvedValue(sim);
      const snapshot = vi.spyOn(sim, 'toState').mockReturnValue({ actorStates: deck.cards });
      try {
        await room.init();
        const existing = vi.spyOn(connect(user), 'send');
        new ServerBase(deck, CreateBox('deck', {}, sim.scene));
        snapshot.mockReturnValue({ actorStates: [deck] });
        const joining = fakeSocket(otherUser);
        const send = vi.spyOn(joining, 'send');
        room.wss.emit('connection', joining);

        vi.advanceTimersByTime(roomTable.stateTickDelay);

        expect(existing).toHaveBeenCalledOnce();
        const messages = JSON.parse(existing.mock.calls[0][0]) as ServerActionMsg[];
        expect(messages.find(msg => msg.type === ServerAction.SPAWN_ACTOR)?.payload).toMatchObject({ guid: deck.guid });
        expect(JSON.parse(send.mock.calls[0][0])).toMatchObject([
          { type: ServerAction.STATE, payload: { actorStates: [{ guid: deck.guid }] } },
        ]);
        expect(send).toHaveBeenCalledOnce();
      } finally {
        clearInterval(room.savingInterval);
        clearInterval(room.tickInterval);
        sim.dispose();
      }
    });

    it('keeps a face-down replacement private to the holding tab', async () => {
      vi.useFakeTimers();
      const sim = getPhSim();
      vi.spyOn(sim, 'start').mockImplementation(() => undefined);
      vi.spyOn(simulationFactory, 'create').mockResolvedValue(sim);
      try {
        await room.init();
        const holder = connect(user);
        const tab = connect(user);
        const send = vi.spyOn(holder, 'send');
        const other = vi.spyOn(tab, 'send');
        const card = new Card(
          { ...deck.cards[0], transformation: { rotation: [Math.PI, 0, 0] } },
          CreateBox('card', {}, sim.scene),
        );
        card.pick(user.code, 1, deck.guid, 'tab/1');
        card.holdOwner = Array.from(room.clients.values())[0].connectionId;
        await vi.advanceTimersByTimeAsync(roomTable.stateTickDelay);
        expect(JSON.parse(send.mock.calls[0][0])).toMatchObject([
          { type: ServerAction.SPAWN_PICKED_ACTOR, payload: { state: { faceURL: 'private.png' } } },
        ]);
        expect(JSON.parse(other.mock.calls[0][0])).toMatchObject([{ type: ServerAction.SPAWN_ACTOR, payload: hidden }]);
      } finally {
        clearInterval(room.savingInterval);
        clearInterval(room.tickInterval);
        sim.dispose();
      }
    });

    it('reveals a hidden snapshot card only to its new holding connection', async () => {
      vi.useFakeTimers();
      const sim = getPhSim();
      vi.spyOn(sim, 'start').mockImplementation(() => undefined);
      vi.spyOn(simulationFactory, 'create').mockResolvedValue(sim);
      const card = new Card(
        { ...deck.cards[0], transformation: { rotation: [Math.PI, 0, 0] } },
        CreateBox('card', {}, sim.scene),
      );
      try {
        await room.init();
        const holder = connect(user);
        const observer = connect(otherUser);
        const tab = connect(user);
        const send = vi.spyOn(holder, 'send');
        const other = vi.spyOn(observer, 'send');
        const sameUser = vi.spyOn(tab, 'send');
        holder.onmessage?.({
          target: holder,
          data: JSON.stringify([{ type: ClientAction.PICK_ACTOR, payload: card.guid }]),
        });
        expect(card.picked).toBe(user.code);
        await vi.advanceTimersByTimeAsync(roomTable.stateTickDelay * 2);
        expect(send).toHaveBeenCalledOnce();
        expect(JSON.parse(send.mock.calls[0][0])).toMatchObject([
          { type: ServerAction.RERENDER_CARD, payload: { guid: card.guid, grid: { faceURL: 'private.png' } } },
        ]);
        expect(other).not.toHaveBeenCalled();
        expect(sameUser).not.toHaveBeenCalled();
      } finally {
        clearInterval(room.savingInterval);
        clearInterval(room.tickInterval);
        sim.dispose();
      }
    });

    it('reveals a loose card to a player joining just past edge-on within rotation precision', async () => {
      vi.useFakeTimers();
      const sim = getPhSim();
      vi.spyOn(sim, 'start').mockImplementation(() => undefined);
      vi.spyOn(simulationFactory, 'create').mockResolvedValue(sim);
      const pose = (pitch: number): SimulationStateSave => ({
        actorStates: [{ ...deck.cards[0], transformation: { rotation: [pitch, 0, 0] } }],
      });
      const snapshot = vi.spyOn(sim, 'toState').mockReturnValue(pose(Math.PI / 2 - 0.0001));
      try {
        await room.init();
        connect(user);
        snapshot.mockReturnValue(pose(Math.PI / 2 + 0.0001));
        const joining = fakeSocket(otherUser);
        const send = vi.spyOn(joining, 'send');
        room.wss.emit('connection', joining);
        expect(JSON.parse(send.mock.calls[0][0])).toMatchObject([
          { type: ServerAction.STATE, payload: { actorStates: [hidden] } },
        ]);

        snapshot.mockReturnValue(pose(0));
        vi.advanceTimersByTime(roomTable.stateTickDelay);
        const messages = JSON.parse(send.mock.calls[1][0]) as ServerActionMsg[];
        expect(messages.find(msg => msg.type === ServerAction.RERENDER_CARD)?.payload).toMatchObject({
          guid: deck.cards[0].guid,
          grid: { faceURL: 'private.png' },
        });
      } finally {
        clearInterval(room.savingInterval);
        clearInterval(room.tickInterval);
        sim.dispose();
      }
    });

    it('reveals a deck flipped between the initial snapshot and the first tick', async () => {
      vi.useFakeTimers();
      const sim = getPhSim();
      vi.spyOn(sim, 'start').mockImplementation(() => undefined);
      vi.spyOn(simulationFactory, 'create').mockResolvedValue(sim);
      const snapshot = vi.spyOn(sim, 'toState').mockReturnValue({ actorStates: [deck] });
      try {
        await room.init();
        const socket = connect(user);
        const send = vi.spyOn(socket, 'send');
        snapshot.mockReturnValue({ actorStates: [{ ...deck, transformation: { rotation: [0, 0, 0] } }] });

        vi.advanceTimersByTime(roomTable.stateTickDelay);

        expect(send).toHaveBeenCalledOnce();
        const messages = JSON.parse(send.mock.calls[0][0]) as ServerActionMsg[];
        expect(messages.find(msg => msg.type === ServerAction.RERENDER_DECK)?.payload).toMatchObject({
          grid: { faceURL: 'private.png' },
        });
      } finally {
        clearInterval(room.savingInterval);
        clearInterval(room.tickInterval);
        sim.dispose();
      }
    });

    it.each(['deck', 'bag'] as const)(
      'hides the faces on reconnect with a %s without changing the saved cards',
      kind => {
        const sim = getPhSim();
        room.simulation = sim;
        const actor = kind === 'deck' ? deck : bag;
        const saved = structuredClone(actor);
        vi.spyOn(sim, 'toState').mockReturnValue({ actorStates: [actor] });
        try {
          const redacted = { cards: [hidden, hidden] };
          expect(room.getSimulationState().actorStates).toMatchObject([
            kind === 'deck' ? redacted : { containedObjects: [redacted] },
          ]);
          expect(actor).toEqual(saved);
        } finally {
          sim.dispose();
        }
      },
    );

    it('keeps loose cards and face-up decks hidden even from the player holding the bag', () => {
      const loose = { ...deck.cards[0], guid: 'loose' };
      bag.containedObjects = [loose, { ...deck, transformation: { rotation: [0, 0, 0] } }];
      const original = structuredClone(bag);

      const [message] = new Client(user).prepareMessage(null, [
        { type: ServerAction.SPAWN_PICKED_ACTOR, payload: { clientId: user.code, state: bag } },
      ]);

      expect(message).toMatchObject({
        payload: { state: { containedObjects: [hidden, { cards: [hidden, hidden] }] } },
      });
      expect(bag).toEqual(original);
    });

    it.each([ServerAction.SPAWN_ACTOR, ServerAction.SPAWN_PICKED_ACTOR, ServerAction.RERENDER_BAG] as const)(
      'hides a face-down deck inside nested bags for an observer receiving %s',
      type => {
        const outer = { ...bag, guid: 'outer', containedObjects: [bag] };
        const original = structuredClone(outer);
        let action: ServerActionMsg;
        if (type === ServerAction.SPAWN_PICKED_ACTOR) {
          action = { type, payload: { clientId: user.code, state: outer } };
        } else if (type === ServerAction.RERENDER_BAG) {
          action = { type, payload: { guid: outer.guid, containedObjects: outer.containedObjects } };
        } else {
          action = { type, payload: outer };
        }

        const [message] = new Client(otherUser).prepareMessage(null, [action]);

        const redacted = { containedObjects: [{ containedObjects: [{ cards: [hidden, hidden] }] }] };
        expect(message).toMatchObject({
          type,
          payload: type === ServerAction.SPAWN_PICKED_ACTOR ? { state: redacted } : redacted,
        });
        expect(outer).toEqual(original);
      },
    );
  });

  describe('getSimulationState', () => {
    it('returns the patched state together with the download progress', () => {
      room.simulation = getPhSim();

      const state = room.getSimulationState();

      expect(state.downloadProgress).toEqual(room.downloadProgress);
      expect(Array.isArray(state.actorStates)).toBe(true);
    });
  });

  it('sends accumulated motion and rotation, then one removal, to both players', async () => {
    vi.useFakeTimers();
    const sim = getPhSim();
    vi.spyOn(sim, 'start').mockImplementation(() => undefined);
    vi.spyOn(simulationFactory, 'create').mockResolvedValue(sim);
    const stateAt = (value: number): SimulationStateSave => ({
      actorStates: [
        {
          guid: 'box',
          name: 'Box',
          type: ActorType.ACTOR,
          model: { meshURL: '' },
          transformation: { position: [value, 0, 0], rotation: [0, value, 0] },
        },
      ],
    });
    const snapshot = vi.spyOn(sim, 'toState').mockReturnValue(stateAt(0));
    await room.init();
    const sockets = [connect(user), connect(otherUser)];
    const sends = sockets.map(socket => vi.spyOn(socket, 'send'));
    const tick = (state: SimulationStateSave) => {
      snapshot.mockReturnValue(state);
      vi.advanceTimersByTime(roomTable.stateTickDelay);
    };

    try {
      tick(stateAt(0));
      tick(stateAt(0.0004));
      tick(stateAt(0.0008));
      sends.forEach(send => expect(send).not.toHaveBeenCalled());
      tick(stateAt(0.0012));
      sends.forEach(send => {
        expect(send).toHaveBeenCalledTimes(1);
        expect(JSON.parse(send.mock.calls[0][0])).toEqual([
          { type: ServerAction.MOVE_ACTOR, payload: { guid: 'box', position: [0.0012, 0, 0] } },
          { type: ServerAction.ROTATE_ACTOR, payload: { guid: 'box', position: [0, 0.0012, 0] } },
        ]);
      });
      tick(stateAt(0.0012));
      tick({ actorStates: [] });
      tick({ actorStates: [] });
      sends.forEach(send => {
        expect(send).toHaveBeenCalledTimes(2);
        expect(JSON.parse(send.mock.calls[1][0])).toEqual([{ type: ServerAction.REMOVE_ACTOR, payload: 'box' }]);
      });
    } finally {
      clearInterval(room.savingInterval);
      clearInterval(room.tickInterval);
    }
  });

  describe('tick asset URLs', () => {
    it('proxies spawn and rerender assets without mutating simulation actions', async () => {
      vi.useFakeTimers();
      const STATIC_HOST = 'http://static.host';
      const ROOM_CODE = roomTable.code;
      const service = new AssetUrlService(
        new ConfigService({ VITE_STATIC_HOST: STATIC_HOST, VITE_API_HOST: 'http://api.host' }),
      );
      vi.spyOn(assetUrlService, 'patchStateURLs').mockImplementation((item: unknown, roomCode: string) =>
        service.patchStateURLs(item, roomCode),
      );
      const sim = getPhSim();
      vi.spyOn(sim, 'start').mockImplementation(() => undefined);
      vi.spyOn(simulationFactory, 'create').mockResolvedValue(sim);
      await room.init();
      const socket = connect(user);
      const send = vi.spyOn(Channel, 'send');
      const state: ActorState = {
        guid: 'actor',
        name: 'Actor',
        type: ActorType.ACTOR,
        model: { meshURL: 'https://example.com/model.obj' },
      };
      const grid = {
        faceURL: 'https://example.com/face.png',
        backURL: `${STATIC_HOST}/assets/back.png`,
        rows: 1,
        cols: 1,
        sequence: 0,
      };
      const cards = ['bottom', 'top'].map(guid => ({
        ...grid,
        guid,
        name: guid,
        type: ActorType.CARD as const,
      }));
      const actions: ServerActionMsg[] = [
        { type: ServerAction.SPAWN_ACTOR, payload: state },
        { type: ServerAction.SPAWN_PICKED_ACTOR, payload: { clientId: 'player', state } },
        { type: ServerAction.RERENDER_DECK, payload: { guid: 'deck', grid, size: 2, cards } },
        { type: ServerAction.RERENDER_BAG, payload: { guid: 'bag', containedObjects: [state] } },
        { type: ServerAction.RERENDER_CARD, payload: { guid: 'card', grid } },
        { type: ServerAction.REMOVE_ACTOR, payload: 'actor' },
      ];
      const original = structuredClone(actions);
      const patchedState = {
        ...state,
        model: { meshURL: service.getAssetURL(state.model.meshURL, ROOM_CODE) },
      };

      vi.spyOn(room.actionBuilder, 'getSimActions').mockReturnValue(actions);
      vi.spyOn(room.actionBuilder, 'getCursorsAction').mockReturnValue(null);
      vi.advanceTimersByTime(roomTable.stateTickDelay);
      const patched = send.mock.calls[0][1];
      expect(send.mock.calls[0][0]).toBe(socket);

      expect(patched).toEqual([
        { type: ServerAction.SPAWN_ACTOR, payload: patchedState },
        { type: ServerAction.SPAWN_PICKED_ACTOR, payload: { clientId: 'player', state: patchedState } },
        {
          type: ServerAction.RERENDER_DECK,
          payload: {
            guid: 'deck',
            grid: { ...grid, faceURL: service.getAssetURL(grid.faceURL, ROOM_CODE) },
            size: 2,
            cards: [
              { ...cards[0], faceURL: grid.backURL },
              { ...cards[1], faceURL: service.getAssetURL(grid.faceURL, ROOM_CODE) },
            ],
          },
        },
        { type: ServerAction.RERENDER_BAG, payload: { guid: 'bag', containedObjects: [patchedState] } },
        {
          type: ServerAction.RERENDER_CARD,
          payload: {
            guid: 'card',
            grid: { ...grid, faceURL: service.getAssetURL(grid.faceURL, ROOM_CODE) },
          },
        },
        actions[5],
      ]);
      expect(actions).toEqual(original);
      expect(patched[5]).toBe(actions[5]);
      clearInterval(room.savingInterval);
      clearInterval(room.tickInterval);
    });
  });

  describe('init', () => {
    it('builds the simulation through the factory and primes the room', async () => {
      vi.useFakeTimers();
      const sim = getPhSim();
      vi.spyOn(sim, 'start').mockImplementation(() => undefined);
      const createSpy = vi.spyOn(simulationFactory, 'create').mockResolvedValue(sim);

      const save: SimulationStateSave = {
        actorStates: [{ type: ActorType.ACTOR, guid: 'a', name: 'a', model: { meshURL: '' } }],
      };

      await room.init(save);

      expect(createSpy).toHaveBeenCalledTimes(1);
      expect(room.simulation).toBe(sim);
      expect(room.actionBuilder.sim).toBe(sim);
      expect(room.downloadProgress.total).toBe(1);

      clearInterval(room.savingInterval);
      clearInterval(room.tickInterval);
    });
  });
});
