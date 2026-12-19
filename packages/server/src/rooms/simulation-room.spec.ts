import { once } from 'node:events';
import { createServer } from 'node:http';
import WebSocket from 'ws';
import { CreateBox, Logger } from '@babylonjs/core';
import { Logger as NestLogger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import type { Room } from '@prisma/client';
import { ClientAction, ServerAction, type ServerActionMsg } from '@tt/actions';
import { Channel } from '@tt/channel';
import type { ActorState, SimulationStateSave } from '@tt/states';
import { ActorType } from '@tt/states';
import { getPhSim } from '../../test/testUtils';
import type { ValidatedUser } from '../auth/validated-user';
import { ServerBase } from '../simulation/actors';
import { SimulationFactory } from '../simulation/simulation.factory';
import { initHavok } from '../utils';
import type { ActionBuilder } from './action-builder';
import { AssetUrlService } from './asset-url.service';
import { InMemoryRoomRegistry, RoomRegistry } from './room-registry';
import { RoomsService } from './rooms.service';
import type { SimulationRoom } from './simulation-room';
import { SimulationRoomFactory } from './simulation-room.factory';
import type { InProcessSimRoomHandle } from './host/in-process-sim-room-handle';
import { SimRoomLauncher } from './host/sim-room-launcher';

interface FakeSocket {
  user?: ValidatedUser;
  readyState: number;
  OPEN: number;
  send: (data: string) => void;
  close: () => void;
  terminate: () => void;
  on: (event: string, listener: () => void) => void;
  ping: () => void;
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
    terminate: () => undefined,
    on: () => undefined,
    ping: () => undefined,
  };
}

describe('SimulationRoom (transport facade)', () => {
  const user: ValidatedUser = { userId: 1, username: 'alice', code: 'alice-code', roleId: 0 };
  const otherUser: ValidatedUser = { userId: 2, username: 'bob', code: 'bob-code', roleId: 0 };

  let factory: SimulationRoomFactory;
  let registry: RoomRegistry;
  let roomsService: RoomsService;
  let saveRoomState: ReturnType<typeof vi.fn>;
  let simulationFactory: SimulationFactory;
  let roomTable: Room;
  let room: SimulationRoom;
  let assetUrlService: AssetUrlService;

  beforeAll(async () => {
    Logger.LogLevels = 0; // silence BabylonJS
    NestLogger.overrideLogger(false); // silence the room/sim Nest loggers
    await initHavok();
  });

  beforeEach(async () => {
    saveRoomState = vi.fn();
    const moduleRef = await Test.createTestingModule({
      providers: [
        SimulationRoomFactory,
        SimRoomLauncher,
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
    room.handle.dispose();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  function connect(connectingUser?: ValidatedUser): FakeSocket {
    const socket = fakeSocket(connectingUser);
    room.wss.emit('connection', socket);
    return socket;
  }

  /** Installs a physics sim through the factory seam, as production would. */
  async function initRoom(save: SimulationStateSave = { actorStates: [] }): Promise<void> {
    vi.spyOn(simulationFactory, 'create').mockResolvedValue(getPhSim());
    await room.init(save);
  }

  /** The simulation installed by {@link initRoomWithSim}. */
  let sim: ReturnType<typeof getPhSim>;

  /** Like {@link initRoom} but keeps the simulation reachable for assertions. */
  async function initRoomWithSim(save: SimulationStateSave = { actorStates: [] }): Promise<void> {
    sim = getPhSim();
    vi.spyOn(sim, 'start').mockImplementation(() => undefined);
    vi.spyOn(simulationFactory, 'create').mockResolvedValue(sim);
    await room.init(save);
  }

  /** Author close, the only client-triggered shutdown path. */
  function sendClose(socket: FakeSocket) {
    socket.onmessage?.({
      target: socket,
      data: JSON.stringify([{ type: ClientAction.CLOSE, payload: null }]),
    });
  }

  /** Delays container draws so shutdown has an in-flight action to wait for. */
  function mockHostDraw(host: InProcessSimRoomHandle['host'], pending: Promise<void>): void {
    const handler = (host as unknown as { actionsHandler: { handlePickItem: (...args: unknown[]) => Promise<void> } })
      .actionsHandler;
    vi.spyOn(handler, 'handlePickItem').mockReturnValue(pending);
  }

  describe('factory.create', () => {
    it('produces a room with no clients', () => {
      expect(room.clients.size).toBe(0);
    });

    it('produces an in-process host with no clients or cursors', () => {
      const handle = room.handle as InProcessSimRoomHandle;
      expect(handle.host.clients.size).toBe(0);
      expect(handle.host.cursors.size).toBe(0);
      expect(handle.host.downloadProgress).toEqual({ total: 0, loaded: 0, succeeded: 0, failed: 0 });
    });

    it('starts listening on its websocket server', () => {
      expect(room.wss.listenerCount('connection')).toBe(1);
    });
  });

  describe('connection handling', () => {
    it('registers a connecting client', () => {
      connect(user);

      expect(room.clients.size).toBe(1);
      const [connected] = [...room.clients.values()];
      expect(connected.userId).toBe(user.userId);
      expect(connected.code).toBe(user.code);
    });

    it('registers the client identity in the sim host', () => {
      connect(user);

      const host = (room.handle as InProcessSimRoomHandle).host;
      expect(host.clients.has(user.code)).toBe(true);
    });

    it('wires message and close handlers onto the socket', () => {
      const socket = connect(user);

      expect(typeof socket.onmessage).toBe('function');
      expect(typeof socket.onclose).toBe('function');
    });

    it('throws when the socket has no authenticated user', () => {
      expect(() => connect()).toThrow('Unknown user connected');
    });

    it('cancels a pending close timeout when a client reconnects', () => {
      const stale = setTimeout(() => undefined, 1_000_000);
      room.closeTimeout = stale;
      const clearSpy = vi.spyOn(global, 'clearTimeout');

      connect(user);

      expect(clearSpy).toHaveBeenCalledWith(stale);
      clearTimeout(stale);
    });

    it('does not push state before the simulation exists', async () => {
      const sendSpy = vi.spyOn(Channel, 'send');

      connect(user);
      await new Promise(resolve => setTimeout(resolve, 50));

      expect(sendSpy).not.toHaveBeenCalled();
    });

    it('sends the current state to a client once the simulation is ready', async () => {
      await initRoom();
      const sendSpy = vi.spyOn(Channel, 'send');

      const socket = connect(user);

      await vi.waitFor(() => expect(sendSpy).toHaveBeenCalledTimes(1));
      expect(sendSpy.mock.calls[0][0]).toBe(socket);
      const [msg] = sendSpy.mock.calls[0][1] as [{ type: ServerAction; payload: unknown }];
      expect(msg.type).toBe(ServerAction.STATE);
      expect((msg.payload as { downloadProgress: unknown }).downloadProgress).toEqual({
        total: 0,
        loaded: 0,
        succeeded: 0,
        failed: 0,
      });
    });
  });

  describe('connection lifecycle', () => {
    it('removes a client when its socket closes', async () => {
      await initRoom();
      const socket = connect(user);
      expect(room.clients.size).toBe(1);

      socket.onclose?.({ target: socket });

      expect(room.clients.size).toBe(0);
    });

    it('keeps a shared identity active until its last socket disconnects', async () => {
      vi.useFakeTimers();
      await initRoomWithSim();
      const first = connect(user);
      const host = (room.handle as InProcessSimRoomHandle).host;
      const identity = host.clients.get(user.code);
      const second = connect(user);
      const clientLeft = vi.spyOn(room.handle, 'clientLeft');
      host.cursors.set(user.code, [1, 2]);

      first.onclose?.({ target: first });

      expect(clientLeft).not.toHaveBeenCalled();
      expect(host.clients.get(user.code)).toBe(identity);
      expect(host.cursors.get(user.code)).toEqual([1, 2]);
      second.onmessage?.({
        target: second,
        data: JSON.stringify([{ type: ClientAction.CURSOR, payload: [3, 4] }]),
      });
      expect(host.cursors.get(user.code)).toEqual([3, 4]);
      const send = vi.spyOn(second, 'send');
      new ServerBase(
        { type: ActorType.ACTOR, guid: 'box', name: 'box', model: { meshURL: '' } },
        CreateBox('box', { size: 1 }),
      );
      await vi.advanceTimersByTimeAsync(roomTable.stateTickDelay);
      expect(send).toHaveBeenCalled();

      second.onclose?.({ target: second });
      expect(clientLeft).toHaveBeenCalledExactlyOnceWith(user.code);
      expect(host.clients.has(user.code)).toBe(false);
      expect(host.cursors.has(user.code)).toBe(false);
    });

    it('forgets the client cursor on close', async () => {
      await initRoom();
      const socket = connect(user);
      const host = (room.handle as InProcessSimRoomHandle).host;
      host.cursors.set(user.code, [1, 2]);

      socket.onclose?.({ target: socket });

      expect(host.cursors.has(user.code)).toBe(false);
    });

    it('releases the actor a disconnecting client holds', async () => {
      await initRoom();
      new ServerBase(
        { type: ActorType.ACTOR, guid: 'box', name: 'box', model: { meshURL: '' } },
        CreateBox('box', { size: 1 }),
      );
      const socket = connect(user);

      socket.onmessage?.({
        target: socket,
        data: JSON.stringify([{ type: ClientAction.PICK_ACTOR, payload: 'box' }]),
      });
      const host = (room.handle as InProcessSimRoomHandle).host;
      const box = host.simulation!.actors.find(actor => actor.guid === 'box');
      expect(box?.picked).toBe(user.code);

      socket.onclose?.({ target: socket });

      expect(host.simulation!.actors.find(actor => actor.guid === 'box')?.picked).toBeNull();
    });

    it('leaves actors held by other clients alone when one disconnects', async () => {
      await initRoom();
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
      const host = (room.handle as InProcessSimRoomHandle).host;
      const box = host.simulation!.actors.find(actor => actor.guid === 'box');
      expect(box?.picked).toBe(otherUser.code);

      socket.onclose?.({ target: socket });
      expect(box?.picked).toBe(otherUser.code);
    });

    it('schedules a room close once the last client leaves', async () => {
      await initRoom();
      const socket = connect(user);

      socket.onclose?.({ target: socket });

      expect(room.closeTimeout).toBeDefined();
      clearTimeout(room.closeTimeout);
    });

    it('keeps the room open while other clients remain', async () => {
      await initRoom();
      const socket = connect(user);
      connect(otherUser);

      socket.onclose?.({ target: socket });

      expect(room.clients.size).toBe(1);
      expect(room.closeTimeout).toBeUndefined();
    });
  });

  describe('onMessage', () => {
    it('records a cursor position reported by a client', async () => {
      await initRoom();
      const socket = connect(user);

      socket.onmessage?.({
        target: socket,
        data: JSON.stringify([{ type: ClientAction.CURSOR, payload: [3, 4] }]),
      });

      const host = (room.handle as InProcessSimRoomHandle).host;
      expect(host.cursors.get(user.code)).toEqual([3, 4]);
    });

    it('forwards game actions to the sim host', async () => {
      await initRoom();
      new ServerBase(
        { type: ActorType.ACTOR, guid: 'box', name: 'box', model: { meshURL: '' } },
        CreateBox('box', { size: 1 }),
      );
      const socket = connect(user);

      socket.onmessage?.({
        target: socket,
        data: JSON.stringify([{ type: ClientAction.PICK_ACTOR, payload: 'box' }]),
      });

      const host = (room.handle as InProcessSimRoomHandle).host;
      expect(host.simulation!.actors.find(actor => actor.guid === 'box')?.picked).toBe(user.code);
    });

    it('closes the room when its author sends CLOSE', async () => {
      await initRoom();
      const socket = connect(user); // user.userId === roomTable.authorId -> allowed to close

      socket.onmessage?.({
        target: socket,
        data: JSON.stringify([{ type: ClientAction.CLOSE, payload: null }]),
      });

      await vi.waitFor(() => expect(saveRoomState).toHaveBeenCalledWith(roomTable.code, expect.anything()));
      expect(registry.get(roomTable.code)).toBeUndefined();
    });

    it('ignores CLOSE from a non-author client', async () => {
      await initRoom();
      const socket = connect(otherUser); // not the author

      socket.onmessage?.({
        target: socket,
        data: JSON.stringify([{ type: ClientAction.CLOSE, payload: null }]),
      });

      await new Promise(resolve => setTimeout(resolve, 50));
      expect(saveRoomState).not.toHaveBeenCalled();
      expect(registry.get(roomTable.code)).toBe(room);
    });
  });

  describe('shutdown', () => {
    it('closes real sockets and unregisters a room closed during initialization', async () => {
      const sim = getPhSim();
      const start = vi.spyOn(sim, 'start');
      let finishLoading!: (value: typeof sim) => void;
      vi.spyOn(simulationFactory, 'create').mockReturnValue(new Promise(resolve => (finishLoading = resolve)));
      const initialized = room.init();
      const server = createServer();
      server.on('upgrade', (request, socket, head) => {
        room.wss.handleUpgrade(request, socket, head, ws => {
          Object.assign(ws, { user });
          room.wss.emit('connection', ws);
        });
      });
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('expected a TCP address');
      const socket = new WebSocket(`ws://127.0.0.1:${address.port}`);
      try {
        await once(socket, 'open');
        const messages: unknown[] = [];
        socket.on('message', data => {
          if (!Buffer.isBuffer(data)) throw new Error('expected a WebSocket buffer');
          messages.push(JSON.parse(data.toString('utf8')));
        });
        const socketClosed = once(socket, 'close');
        const roomClosed = once(room.wss, 'close');
        socket.send(JSON.stringify([{ type: ClientAction.CLOSE, payload: null }]));
        await Promise.all([socketClosed, roomClosed]);

        expect(messages).toContainEqual([{ type: ServerAction.CLOSED, payload: null }]);
        expect(registry.has(roomTable.code)).toBe(false);
        expect(saveRoomState).not.toHaveBeenCalled();
        finishLoading(sim);
        await initialized;
        expect(start).not.toHaveBeenCalled();
        expect(sim.scene.isDisposed).toBe(true);
        const host = (room.handle as InProcessSimRoomHandle).host;
        expect(host.tickInterval).toBeUndefined();
        expect(host.savingInterval).toBeUndefined();
      } finally {
        socket.terminate();
        finishLoading(sim);
        await initialized;
        await new Promise<void>((resolve, reject) => server.close(error => (error ? reject(error) : resolve())));
      }
    });

    it('ignores messages while the room is closing', async () => {
      await initRoom();
      const socket = connect(user);
      const host = (room.handle as InProcessSimRoomHandle).host;

      sendClose(socket);
      expect(room.isClosing).toBe(true);

      const handleActions = vi.spyOn(
        (host as unknown as { actionsHandler: { handleActions: (...args: unknown[]) => Promise<void> } })
          .actionsHandler,
        'handleActions',
      );
      socket.onmessage?.({
        target: socket,
        data: JSON.stringify([{ type: ClientAction.ROLL, payload: 'die-1' }]),
      });
      expect(handleActions).not.toHaveBeenCalled();
    });

    it('closes the socket of a client connecting while the room is closing', async () => {
      await initRoom();
      const socket = connect(user);
      sendClose(socket);
      await vi.waitFor(() => expect(room.isClosing).toBe(true));

      const newcomer = fakeSocket(otherUser);
      const closeSpy = vi.spyOn(newcomer, 'close');
      room.wss.emit('connection', newcomer);

      expect(closeSpy).toHaveBeenCalledOnce();
      expect(room.clients.size).toBe(1);
    });

    it('saves only once and ignores new work throughout shutdown', async () => {
      await initRoomWithSim();
      const socket = connect(user);
      const host = (room.handle as InProcessSimRoomHandle).host;
      const handleActions = vi.spyOn(
        (host as unknown as { actionsHandler: { handleActions: (...args: unknown[]) => Promise<void> } })
          .actionsHandler,
        'handleActions',
      );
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
      expect(handleActions).not.toHaveBeenCalled();
      expect(closeSpy).toHaveBeenCalledOnce();
      expect(room.clients.size).toBe(1);

      finishSaving();
      await vi.waitFor(() => expect(sim.scene.isDisposed).toBe(true));
      sendClose(socket);
      socket.onclose?.({ target: socket });

      expect(saveRoomState).toHaveBeenCalledTimes(1);
      expect(room.closeTimeout).toBeUndefined();
    });

    it('waits for an in-flight draw before saving and disposing the simulation', async () => {
      await initRoomWithSim();
      const socket = connect(user);
      const host = (room.handle as InProcessSimRoomHandle).host;
      let finishDraw!: () => void;
      const pending = new Promise<void>(resolve => (finishDraw = resolve));
      mockHostDraw(host, pending);

      socket.onmessage?.({
        target: socket,
        data: JSON.stringify([{ type: ClientAction.PICK_ITEM, payload: 'bag' }]),
      });
      sendClose(socket);
      await vi.waitFor(() => expect(saveRoomState).not.toHaveBeenCalled());
      expect(sim.scene.isDisposed).toBe(false);

      finishDraw();

      await vi.waitFor(() => expect(sim.scene.isDisposed).toBe(true));
      expect(saveRoomState).toHaveBeenCalledOnce();
    });

    it('allows retries after a pending draw exceeds the shutdown deadline', async () => {
      vi.useFakeTimers();
      await initRoomWithSim();
      const socket = connect(user);
      const host = (room.handle as InProcessSimRoomHandle).host;
      let finishDraw!: () => void;
      mockHostDraw(host, new Promise<void>(resolve => (finishDraw = resolve)));

      socket.onmessage?.({
        target: socket,
        data: JSON.stringify([{ type: ClientAction.PICK_ITEM, payload: 'bag' }]),
      });
      sendClose(socket);
      await vi.advanceTimersByTimeAsync(30 * 1000);
      expect(sim.scene.isDisposed).toBe(false);
      expect(saveRoomState).not.toHaveBeenCalled();
      expect(host.tickInterval).toBeDefined();
      expect(host.savingInterval).toBeDefined();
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
      await initRoomWithSim();
      const socket = connect(user);
      let failSaving!: (error: Error) => void;
      saveRoomState.mockReturnValueOnce(new Promise<void>((_resolve, reject) => (failSaving = reject)));

      sendClose(socket);
      await vi.advanceTimersByTimeAsync(0);
      socket.onclose?.({ target: socket });
      failSaving(new Error('database unavailable'));
      await vi.advanceTimersByTimeAsync(0);
      expect(sim.scene.isDisposed).toBe(false);

      await vi.advanceTimersByTimeAsync(5 * 60 * 1000);

      expect(saveRoomState).toHaveBeenCalledTimes(2);
      expect(sim.scene.isDisposed).toBe(true);
    });

    it('keeps unsaved state available and allows shutdown to be retried after a save failure', async () => {
      await initRoomWithSim();
      saveRoomState.mockRejectedValueOnce(new Error('database unavailable'));
      const socket = connect(user);

      sendClose(socket);

      await vi.waitFor(() => expect(saveRoomState).toHaveBeenCalledOnce());
      expect(registry.get(roomTable.code)).toBe(room);
      expect(sim.scene.isDisposed).toBe(false);
      const host = (room.handle as InProcessSimRoomHandle).host;
      expect(host.tickInterval).toBeDefined();
      expect(host.savingInterval).toBeDefined();

      sendClose(socket);

      await vi.waitFor(() => expect(registry.get(roomTable.code)).toBeUndefined());
      expect(saveRoomState).toHaveBeenCalledTimes(2);
      expect(sim.scene.isDisposed).toBe(true);
      expect(sim.engine.isDisposed).toBe(true);
    });

    it('saves and disposes a room if nobody joins within five minutes of initialization', async () => {
      vi.useFakeTimers();
      await initRoomWithSim();

      await vi.advanceTimersByTimeAsync(5 * 60 * 1000 - 1);
      expect(saveRoomState).not.toHaveBeenCalled();
      expect(sim.scene.isDisposed).toBe(false);

      await vi.advanceTimersByTimeAsync(1);
      expect(saveRoomState).toHaveBeenCalledWith(roomTable.code, expect.anything());
      expect(sim.scene.isDisposed).toBe(true);
      expect(sim.engine.isDisposed).toBe(true);
      await vi.waitFor(() => expect(registry.has(roomTable.code)).toBe(false));
    });

    it('disposes the simulation when an empty room times out', async () => {
      vi.useFakeTimers();
      await initRoomWithSim();
      const socket = connect(user);

      socket.onclose?.({ target: socket });
      await vi.runOnlyPendingTimersAsync();

      expect(saveRoomState).toHaveBeenCalledWith(roomTable.code, expect.anything());
      expect(sim.scene.isDisposed).toBe(true);
      expect(sim.engine.isDisposed).toBe(true);
    });

    it('proxies spawn and rerender assets in per-client messages', async () => {
      vi.useFakeTimers();
      const STATIC_HOST = 'http://static.host';
      const ROOM_CODE = roomTable.code;
      const service = new AssetUrlService(
        new ConfigService({ VITE_STATIC_HOST: STATIC_HOST, VITE_API_HOST: 'http://api.host' }),
      );
      vi.spyOn(assetUrlService, 'patchStateURLs').mockImplementation((item: unknown, roomCode: string) =>
        service.patchStateURLs(item, roomCode),
      );
      await initRoomWithSim();
      const host = (room.handle as InProcessSimRoomHandle).host;
      const socket = fakeSocket(user);
      const send = vi.spyOn(socket, 'send');
      room.wss.emit('connection', socket);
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

      const actionBuilder = (host as unknown as { actionBuilder: ActionBuilder }).actionBuilder;
      vi.spyOn(actionBuilder, 'getSimActions').mockReturnValue(actions);
      host.simulation!.scene.journal.mark('actor');
      // The async timer form lets the room's request queue settle before the
      // send assertions, matching how production messages flow.
      await vi.advanceTimersByTimeAsync(roomTable.stateTickDelay);

      // First send is the join-time STATE payload; the tick message follows it.
      expect(send).toHaveBeenCalledTimes(2);
      const patched = JSON.parse(send.mock.calls[1][0]) as ServerActionMsg[];
      expect(patched).toEqual([
        { type: ServerAction.SPAWN_ACTOR, payload: patchedState },
        { type: ServerAction.SPAWN_PICKED_ACTOR, payload: { clientId: 'player', state: patchedState } },
        {
          type: ServerAction.RERENDER_DECK,
          payload: {
            guid: 'deck',
            grid: { ...grid, faceURL: service.getAssetURL(grid.faceURL, ROOM_CODE) },
            size: 2,
            cards: cards.map(card => ({ ...card, faceURL: service.getAssetURL(card.faceURL, ROOM_CODE) })),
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
    });
  });

  describe('periodic persistence', () => {
    it('retries failed progress from the durable baseline even after the room becomes idle', async () => {
      vi.useFakeTimers();
      await initRoomWithSim();
      const box = new ServerBase(
        { type: ActorType.ACTOR, guid: 'box', name: 'box', model: { meshURL: '' } },
        CreateBox('box', { size: 1 }),
      );
      vi.spyOn(box, 'isActive').mockReturnValue(false);
      await vi.advanceTimersByTimeAsync(roomTable.savingDelay);
      const host = (room.handle as InProcessSimRoomHandle).host;
      const baseline = structuredClone(host.simSave);
      const save = vi.spyOn(roomsService, 'saveRoomProgressUpdate');
      save.mockRejectedValueOnce(new Error('database unavailable'));
      box.position.x = 2;
      sim.scene.journal.mark('box');

      await vi.advanceTimersByTimeAsync(roomTable.savingDelay);
      expect(save).toHaveBeenCalledTimes(1);
      expect(host.simSave).toEqual(baseline);
      const failedUpdate = structuredClone(save.mock.calls[0][1]);
      await vi.advanceTimersByTimeAsync(roomTable.savingDelay);

      expect(save).toHaveBeenCalledTimes(2);
      expect(save.mock.calls[1][1]).toEqual(failedUpdate);
      expect(host.simSave?.actorStates?.find(actor => actor.guid === 'box')?.transformation?.position).toEqual([
        2, 0, 0,
      ]);
    });

    it('delivers live output while persistence stalls and keeps final saving ordered', async () => {
      vi.useFakeTimers();
      await initRoomWithSim();
      const socket = connect(user);
      const send = vi.spyOn(Channel, 'send');
      let finishSaving!: () => void;
      vi.spyOn(roomsService, 'saveRoomProgressUpdate').mockReturnValueOnce(
        new Promise<void>(resolve => (finishSaving = resolve)),
      );
      room.handle.onRequest?.({ kind: 'save-progress-update', update: {} });
      await vi.advanceTimersByTimeAsync(0);
      send.mockClear();
      const msgs = [{ type: ServerAction.CLOSED, payload: null }] satisfies ServerActionMsg[];
      room.handle.onRequest?.({ kind: 'send-to', code: user.code, msgs });
      room.wss.clients.add(socket as never);
      room.handle.onRequest?.({ kind: 'broadcast', msgs });
      const newcomer = connect(otherUser);
      await vi.advanceTimersByTimeAsync(0);
      room.wss.clients.delete(socket as never);

      expect(send).toHaveBeenCalledWith(socket, msgs);
      expect(send).toHaveBeenCalledTimes(3);
      expect(send).toHaveBeenNthCalledWith(1, socket, msgs);
      expect(send).toHaveBeenNthCalledWith(2, socket, msgs);
      expect(send).toHaveBeenCalledWith(newcomer, [expect.objectContaining({ type: ServerAction.STATE })]);
      sendClose(socket);
      await vi.advanceTimersByTimeAsync(0);
      expect(saveRoomState).not.toHaveBeenCalled();
      expect(sim.scene.isDisposed).toBe(false);

      finishSaving();
      await vi.advanceTimersByTimeAsync(0);
      expect(saveRoomState).toHaveBeenCalledOnce();
      expect(sim.scene.isDisposed).toBe(true);
    });
  });

  describe('init', () => {
    it('cleans up the room and connected sockets when initialization fails', async () => {
      const socket = connect(user);
      const terminate = vi.spyOn(socket, 'terminate');
      vi.spyOn(simulationFactory, 'create').mockRejectedValue(new Error('initialization failed'));
      await expect(room.init()).rejects.toThrow('initialization failed');
      await vi.waitFor(() => expect(registry.has(roomTable.code)).toBe(false));
      expect(terminate).toHaveBeenCalledOnce();
      expect(room.isClosing).toBe(true);
    });

    it('cleans up a failed host without waiting for a stalled persistence request', async () => {
      await initRoomWithSim();
      const socket = connect(user);
      const terminate = vi.spyOn(socket, 'terminate');
      const dispose = vi.spyOn(room.handle, 'dispose');
      let finishSaving!: () => void;
      saveRoomState.mockReturnValue(new Promise<void>(resolve => (finishSaving = resolve)));
      room.handle.onRequest?.({ kind: 'save-final-state', save: { actorStates: [] } });
      await vi.waitFor(() => expect(saveRoomState).toHaveBeenCalledOnce());
      room.handle.onRequest?.({ kind: 'host-failed', message: 'worker crashed' });
      await vi.waitFor(() => expect(registry.has(roomTable.code)).toBe(false));
      expect(terminate).toHaveBeenCalledOnce();
      expect(dispose).toHaveBeenCalledOnce();
      expect(room.isClosing).toBe(true);
      finishSaving();
    });

    it('builds the simulation through the factory and primes the host', async () => {
      vi.useFakeTimers();
      const sim = getPhSim();
      vi.spyOn(sim, 'start').mockImplementation(() => undefined);
      const createSpy = vi.spyOn(simulationFactory, 'create').mockResolvedValue(sim);

      const save: SimulationStateSave = {
        actorStates: [{ type: ActorType.ACTOR, guid: 'a', name: 'a', model: { meshURL: '' } }],
      };

      await room.init(save);

      expect(createSpy).toHaveBeenCalledTimes(1);
      const host = (room.handle as InProcessSimRoomHandle).host;
      expect(host.simulation).toBe(sim);
      expect(host.downloadProgress.total).toBe(1);
      expect(host.savingInterval).toBeDefined();
      expect(host.tickInterval).toBeDefined();

      clearInterval(host.savingInterval);
      clearInterval(host.tickInterval);
    });
  });
});
