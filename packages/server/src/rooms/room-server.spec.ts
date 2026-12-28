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
import type { ActorState, SimulationStateSave, UnknownActorState } from '@tt/states';
import { ActorType } from '@tt/states';
import { getPhSim } from '../../test/testUtils';
import type { ValidatedUser } from '../auth/validated-user';
import { ActionHandler } from '../simulation/action-handler';
import { ServerBase } from '../simulation/actors';
import { SimulationFactory } from '../simulation/simulation.factory';
import { initHavok } from '../utils';
import { ActionBuilder } from './action-builder';
import { AssetUrlService } from './asset-url.service';
import { InMemoryRoomRegistry, RoomRegistry } from './room-registry';
import { RoomsService } from './rooms.service';
import type { RoomServer } from './room-server';
import { RoomServerFactory } from './room-server.factory';
import type { SimulationSessionRequest } from '../simulation-session/simulation-session-protocol';
import type { SimulationSession } from '../simulation-session/simulation-session';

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

describe('RoomServer (transport facade)', () => {
  const user: ValidatedUser = { userId: 1, username: 'alice', code: 'alice-code', roleId: 0 };
  const otherUser: ValidatedUser = { userId: 2, username: 'bob', code: 'bob-code', roleId: 0 };

  let factory: RoomServerFactory;
  let registry: RoomRegistry;
  let roomsService: RoomsService;
  let saveRoomState: ReturnType<typeof vi.fn>;
  let saveRoomCheckpoint: ReturnType<typeof vi.fn>;
  let simulationFactory: SimulationFactory;
  let roomTable: Room;
  let room: RoomServer;
  let assetUrlService: AssetUrlService;

  beforeAll(async () => {
    Logger.LogLevels = 0;
    NestLogger.overrideLogger(false);
    await initHavok();
  });

  beforeEach(async () => {
    saveRoomState = vi.fn();
    saveRoomCheckpoint = vi.fn();
    const moduleRef = await Test.createTestingModule({
      providers: [
        RoomServerFactory,
        SimulationFactory,
        { provide: RoomRegistry, useClass: InMemoryRoomRegistry },
        { provide: AssetUrlService, useValue: { patchStateURLs: (state: unknown) => state } },
        {
          provide: RoomsService,
          useValue: {
            saveRoomState,
            saveRoomCheckpoint,
            saveRoomProgressUpdate: vi.fn(),
            saveRoomGameLoad: vi.fn(),
          },
        },
      ],
    }).compile();

    assetUrlService = moduleRef.get(AssetUrlService);
    factory = moduleRef.get(RoomServerFactory);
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

  async function initRoom(save: SimulationStateSave = { actorStates: [] }): Promise<void> {
    vi.spyOn(simulationFactory, 'create').mockResolvedValue(getPhSim());
    await room.init(save);
  }

  let sim: ReturnType<typeof getPhSim>;

  async function initRoomWithSim(save: SimulationStateSave = { actorStates: [] }): Promise<void> {
    sim = getPhSim();
    vi.spyOn(sim, 'start').mockImplementation(() => undefined);
    vi.spyOn(simulationFactory, 'create').mockResolvedValue(sim);
    await room.init(save);
  }

  function sendClose(socket: FakeSocket) {
    socket.onmessage?.({
      target: socket,
      data: JSON.stringify([{ type: ClientAction.CLOSE, payload: null }]),
    });
  }

  describe('factory.create', () => {
    it('produces a room with no clients', () => {
      expect(room.clients.size).toBe(0);
    });

    it('produces an in-process session with no clients or cursors', () => {
      const handle = room.handle as SimulationSession;
      expect(handle.clients.size).toBe(0);
      expect(handle.cursors.size).toBe(0);
      expect(handle.downloadProgress).toEqual({ total: 0, loaded: 0, succeeded: 0, failed: 0 });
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

    it('registers the client identity in the session', () => {
      connect(user);

      const session = room.handle as SimulationSession;
      expect([...session.clients.values()].map(client => client.code)).toEqual([user.code]);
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

    it('keeps the cursor of a player active until their last tab disconnects', async () => {
      vi.useFakeTimers();
      await initRoomWithSim();
      const first = connect(user);
      const session = room.handle as SimulationSession;
      const second = connect(user);
      session.cursors.set(user.code, [1, 2]);

      first.onclose?.({ target: first });

      expect([...session.clients.keys()]).toEqual([2]);
      expect(session.cursors.get(user.code)).toEqual([1, 2]);
      second.onmessage?.({
        target: second,
        data: JSON.stringify([{ type: ClientAction.CURSOR, payload: [3, 4] }]),
      });
      expect(session.cursors.get(user.code)).toEqual([3, 4]);
      const send = vi.spyOn(second, 'send');
      new ServerBase(
        { type: ActorType.ACTOR, guid: 'box', name: 'box', model: { meshURL: '' } },
        CreateBox('box', { size: 1 }),
      );
      await vi.advanceTimersByTimeAsync(roomTable.stateTickDelay);
      expect(send).toHaveBeenCalled();

      second.onclose?.({ target: second });
      expect(session.clients.size).toBe(0);
      expect(session.cursors.has(user.code)).toBe(false);
    });

    it('sends a second tab its snapshot without resetting the first tab', async () => {
      await initRoomWithSim();
      const first = vi.spyOn(connect(user), 'send');
      const second = fakeSocket(user);
      const send = vi.spyOn(second, 'send');
      room.wss.emit('connection', second);

      expect(first).not.toHaveBeenCalled();
      expect(send).toHaveBeenCalledOnce();
      expect(JSON.parse(send.mock.calls[0][0])).toMatchObject([{ type: ServerAction.STATE }]);
    });

    it('ignores a delayed snapshot and updates from a previous connection of the same player', async () => {
      await initRoomWithSim();
      const deliver = room.handle.onRequest;
      const replies: SimulationSessionRequest[] = [];
      room.handle.onRequest = request => replies.push(request);
      const old = connect(user);
      old.onclose?.({ target: old });
      const current = connect(user);
      const send = vi.spyOn(current, 'send');

      deliver?.(replies[0]);
      deliver?.({ kind: 'send-to', joinId: 1, msgs: [{ type: ServerAction.REMOVE_ACTOR, payload: 'stale' }] });
      expect(send).not.toHaveBeenCalled();

      deliver?.(replies[1]);
      expect(send).toHaveBeenCalledOnce();
      expect(JSON.parse(send.mock.calls[0][0])).toMatchObject([{ type: ServerAction.STATE }]);
    });

    it('delivers a cursor updated just before another player joins', async () => {
      vi.useFakeTimers();
      await initRoomWithSim();
      const existing = connect(user);
      existing.onmessage?.({
        target: existing,
        data: JSON.stringify([{ type: ClientAction.CURSOR, payload: [3, 4] }]),
      });
      const send = vi.spyOn(connect(otherUser), 'send');
      await vi.advanceTimersByTimeAsync(roomTable.stateTickDelay);

      expect(send).toHaveBeenCalledOnce();
      expect(JSON.parse(send.mock.calls[0][0])).toEqual([
        { type: ServerAction.CURSORS, payload: { [user.code]: [3, 4] } },
      ]);
    });

    it('delivers a spawn between ticks exactly once to existing and joining players', async () => {
      vi.useFakeTimers();
      await initRoomWithSim();
      const existing = vi.spyOn(connect(user), 'send');
      new ServerBase(
        { type: ActorType.ACTOR, guid: 'box', name: 'box', model: { meshURL: '' } },
        CreateBox('box', {}, sim.scene),
      );
      const joining = fakeSocket(otherUser);
      const send = vi.spyOn(joining, 'send');
      room.wss.emit('connection', joining);
      await vi.advanceTimersByTimeAsync(roomTable.stateTickDelay);

      expect(existing).toHaveBeenCalledOnce();
      expect(JSON.parse(existing.mock.calls[0][0])).toMatchObject([{ type: ServerAction.SPAWN_ACTOR }]);
      expect(JSON.parse(send.mock.calls[0][0])).toMatchObject([
        { type: ServerAction.STATE, payload: { actorStates: [{ guid: 'box' }] } },
      ]);
      expect(send).toHaveBeenCalledOnce();
    });

    it('targets one tab without sending to the other tabs or users', async () => {
      await initRoomWithSim();
      const first = connect(user);
      const second = connect(user);
      const other = connect(otherUser);
      const sends = [first, second, other].map(socket => vi.spyOn(socket, 'send'));
      const msgs = [{ type: ServerAction.REMOVE_ACTOR, payload: 'pawn' }] satisfies ServerActionMsg[];

      room.handle.onRequest?.({ kind: 'send-to', joinId: 2, msgs });

      expect(sends[0]).not.toHaveBeenCalled();
      expect(sends[1]).toHaveBeenCalledExactlyOnceWith(JSON.stringify(msgs));
      expect(sends[2]).not.toHaveBeenCalled();
    });

    it('forgets the client cursor on close', async () => {
      await initRoom();
      const socket = connect(user);
      const session = room.handle as SimulationSession;
      session.cursors.set(user.code, [1, 2]);

      socket.onclose?.({ target: socket });

      expect(session.cursors.has(user.code)).toBe(false);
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
      const session = room.handle as SimulationSession;
      const box = session.simulation!.actors.find(actor => actor.guid === 'box');
      expect(box?.picked).toBe(user.code);

      socket.onclose?.({ target: socket });

      expect(session.simulation!.actors.find(actor => actor.guid === 'box')?.picked).toBeNull();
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
      const session = room.handle as SimulationSession;
      const box = session.simulation!.actors.find(actor => actor.guid === 'box');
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

      const session = room.handle as SimulationSession;
      expect(session.cursors.get(user.code)).toEqual([3, 4]);
    });

    it('forwards game actions to the session', async () => {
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

      const session = room.handle as SimulationSession;
      expect(session.simulation!.actors.find(actor => actor.guid === 'box')?.picked).toBe(user.code);
    });

    it('closes the room when its author sends CLOSE', async () => {
      await initRoom();
      const socket = connect(user);

      socket.onmessage?.({
        target: socket,
        data: JSON.stringify([{ type: ClientAction.CLOSE, payload: null }]),
      });

      await vi.waitFor(() => expect(saveRoomState).toHaveBeenCalledWith(roomTable.code, expect.anything()));
      expect(registry.get(roomTable.code)).toBeUndefined();
    });

    it('ignores CLOSE from a non-author client', async () => {
      await initRoom();
      const socket = connect(otherUser);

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
        const session = room.handle as SimulationSession;
        expect(session.tickInterval).toBeUndefined();
        expect(session.savingInterval).toBeUndefined();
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

      sendClose(socket);
      expect(room.isClosing).toBe(true);

      const dispatch = vi.spyOn(room.handle, 'dispatch');
      socket.onmessage?.({
        target: socket,
        data: JSON.stringify([{ type: ClientAction.ROLL, payload: 'die-1' }]),
      });
      expect(dispatch).not.toHaveBeenCalled();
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
      const dispatch = vi.spyOn(room.handle, 'dispatch');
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
      expect(dispatch).toHaveBeenCalledExactlyOnceWith({ kind: 'close-room' });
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
      let finishDraw!: () => void;
      const pending = new Promise<void>(resolve => (finishDraw = resolve));
      vi.spyOn(ActionHandler.prototype, 'handlePickItem').mockReturnValue(pending);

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

    it.each([false, true])('allows retries after a draw timeout with stalled persistence = %s', async stalled => {
      vi.useFakeTimers();
      await initRoomWithSim();
      const socket = connect(user);
      const session = room.handle as SimulationSession;
      let finishSaving: (() => void) | undefined;
      if (stalled) {
        const pending = new Promise<void>(resolve => {
          finishSaving = resolve;
        });
        vi.spyOn(roomsService, 'saveRoomProgressUpdate').mockReturnValueOnce(pending);
        room.handle.onRequest?.({ kind: 'save-progress-update', update: {} });
        await vi.advanceTimersByTimeAsync(0);
      }
      let finishDraw!: () => void;
      vi.spyOn(ActionHandler.prototype, 'handlePickItem').mockReturnValue(
        new Promise<void>(resolve => (finishDraw = resolve)),
      );

      socket.onmessage?.({
        target: socket,
        data: JSON.stringify([{ type: ClientAction.PICK_ITEM, payload: 'bag' }]),
      });
      sendClose(socket);
      await vi.advanceTimersByTimeAsync(30 * 1000);
      expect(sim.scene.isDisposed).toBe(false);
      expect(saveRoomState).not.toHaveBeenCalled();
      expect(session.tickInterval).toBeDefined();
      expect(session.savingInterval).toBeDefined();
      connect(otherUser);
      expect(room.clients.size).toBe(2);

      finishSaving?.();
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
      const session = room.handle as SimulationSession;
      expect(session.tickInterval).toBeDefined();
      expect(session.savingInterval).toBeDefined();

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

      vi.spyOn(ActionBuilder.prototype, 'getSimActions').mockReturnValue(actions);
      sim.scene.journal.mark('actor');
      await vi.advanceTimersByTimeAsync(roomTable.stateTickDelay);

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
    });
  });

  describe('full saves during play', () => {
    const card = (guid: string): UnknownActorState => ({
      type: ActorType.CARD,
      guid,
      name: guid,
      faceURL: 'face.png',
      backURL: 'back.png',
      cols: 1,
      rows: 1,
      sequence: 0,
    });
    const addCard = (guid: string) => new ServerBase(card(guid), CreateBox(guid, {}, sim.scene));

    beforeEach(() => vi.useFakeTimers());

    it('writes after the game load, so resuming selects the newer state', async () => {
      let finishLoad!: () => void;
      vi.spyOn(roomsService, 'saveRoomGameLoad').mockReturnValue(new Promise(resolve => (finishLoad = resolve)));
      sim = getPhSim();
      vi.spyOn(sim, 'start').mockImplementation(() => undefined);
      vi.spyOn(simulationFactory, 'create').mockResolvedValue(sim);
      await room.init({ actorStates: [] }, 1, 1);
      addCard('a');
      await vi.advanceTimersByTimeAsync(roomTable.savingDelay);
      expect(saveRoomCheckpoint).not.toHaveBeenCalled();
      finishLoad();
      await vi.advanceTimersByTimeAsync(0);
      expect(saveRoomCheckpoint).toHaveBeenCalledExactlyOnceWith(roomTable.code, sim.toState());
    });

    it('finishes the owner shutdown when an overlapping full save fails', async () => {
      await initRoomWithSim();
      const owner = connect(user);
      connect(otherUser);
      let failSave!: (error: Error) => void;
      saveRoomCheckpoint.mockReturnValueOnce(new Promise<void>((_, reject) => (failSave = reject)));
      addCard('a');
      await vi.advanceTimersByTimeAsync(roomTable.savingDelay);
      expect(saveRoomCheckpoint).toHaveBeenCalledOnce();

      sendClose(owner);
      owner.onclose?.({ target: owner });
      await vi.advanceTimersByTimeAsync(0);
      expect(saveRoomState).not.toHaveBeenCalled();
      failSave(new Error('transient failure'));
      await vi.advanceTimersByTimeAsync(0);
      expect(saveRoomState).toHaveBeenCalledOnce();
      expect(sim.scene.isDisposed).toBe(true);
    });

    it('delivers a release sent while a failing shutdown was in progress', async () => {
      await initRoomWithSim();
      const owner = connect(user);
      const player = connect(otherUser);
      const actor = addCard('a');
      const send = (type: ClientAction) =>
        player.onmessage?.({ target: player, data: JSON.stringify([{ type, payload: 'a' }]) });
      send(ClientAction.PICK_ACTOR);
      expect(actor.picked).toBe(otherUser.code);
      let failSave!: (error: Error) => void;
      saveRoomState.mockReturnValueOnce(new Promise<void>((_, reject) => (failSave = reject)));
      sendClose(owner);
      send(ClientAction.RELEASE_ACTOR);
      await vi.advanceTimersByTimeAsync(0);
      failSave(new Error('database unavailable'));
      await vi.advanceTimersByTimeAsync(0);
      expect(room.isClosing).toBe(false);
      expect(actor.picked).toBeNull();
    });
  });

  describe('periodic persistence', () => {
    it('saves a release just before the deadline without consuming the next player update', async () => {
      vi.useFakeTimers();
      await initRoomWithSim();
      const box = new ServerBase(
        { type: ActorType.ACTOR, guid: 'box', name: 'box', model: { meshURL: '' } },
        CreateBox('box', {}, sim.scene),
      );
      vi.spyOn(box, 'isActive').mockReturnValue(false);
      const socket = connect(user);
      const send = vi.spyOn(socket, 'send');
      const save = vi.spyOn(roomsService, 'saveRoomProgressUpdate');
      await vi.advanceTimersByTimeAsync(2 * roomTable.savingDelay - 1);

      box.pick(user.code, 1);
      box.rotateCW(Math.PI / 2);
      box.release();
      await vi.advanceTimersByTimeAsync(1);
      expect(save).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(roomTable.stateTickDelay);
      expect(send).toHaveBeenCalledOnce();
      expect(JSON.parse(send.mock.calls[0][0])).toContainEqual(
        expect.objectContaining({ type: ServerAction.ROTATE_ACTOR }),
      );
    });

    it('retries failed progress from the durable baseline even after the room becomes idle', async () => {
      vi.useFakeTimers();
      await initRoomWithSim();
      const box = new ServerBase(
        { type: ActorType.ACTOR, guid: 'box', name: 'box', model: { meshURL: '' } },
        CreateBox('box', { size: 1 }),
      );
      vi.spyOn(box, 'isActive').mockReturnValue(false);
      await vi.advanceTimersByTimeAsync(roomTable.savingDelay);
      const session = room.handle as SimulationSession;
      const baseline = structuredClone(session.simSave);
      const save = vi.spyOn(roomsService, 'saveRoomProgressUpdate');
      save.mockRejectedValueOnce(new Error('database unavailable'));
      box.position.x = 2;
      sim.scene.journal.mark('box');

      await vi.advanceTimersByTimeAsync(roomTable.savingDelay);
      expect(save).toHaveBeenCalledTimes(1);
      expect(session.simSave).toEqual(baseline);
      const failedUpdate = structuredClone(save.mock.calls[0][1]);
      await vi.advanceTimersByTimeAsync(roomTable.savingDelay);

      expect(save).toHaveBeenCalledTimes(2);
      expect(save.mock.calls[1][1]).toEqual(failedUpdate);
      expect(session.simSave?.actorStates?.find(actor => actor.guid === 'box')?.transformation?.position).toEqual([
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
      room.handle.onRequest?.({ kind: 'send-to', joinId: 1, msgs });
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

    it('cleans up a failed session without waiting for a stalled persistence request', async () => {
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

    it('builds the simulation through the factory and primes the session', async () => {
      vi.useFakeTimers();
      const sim = getPhSim();
      vi.spyOn(sim, 'start').mockImplementation(() => undefined);
      const createSpy = vi.spyOn(simulationFactory, 'create').mockResolvedValue(sim);

      const save: SimulationStateSave = {
        actorStates: [{ type: ActorType.ACTOR, guid: 'a', name: 'a', model: { meshURL: '' } }],
      };

      await room.init(save);

      expect(createSpy).toHaveBeenCalledTimes(1);
      const session = room.handle as SimulationSession;
      expect(session.simulation).toBe(sim);
      expect(session.downloadProgress.total).toBe(1);
      expect(session.savingInterval).toBeDefined();
      expect(session.tickInterval).toBeDefined();

      clearInterval(session.savingInterval);
      clearInterval(session.tickInterval);
    });
  });
});
