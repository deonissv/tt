import { once } from 'node:events';
import { CreateBox } from '@babylonjs/core';
import { BadRequestException } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import type { Room } from '@prisma/client';
import { ActorType, type ActorState, type SimulationStateSave } from '@tt/states';
import { PolicyControlService } from '../casl/policy-control.service';
import { GamesService } from '../games/games.service';
import { PrismaService } from '../prisma/prisma.service';
import { ServerBase } from '../simulation/actors';
import { Simulation } from '../simulation/simulation';
import { SimulationFactory } from '../simulation/simulation.factory';
import { initHavok } from '../utils';
import { AssetUrlService } from './asset-url.service';
import type { SimulationSession } from '../simulation-session/simulation-session';
import { InMemoryRoomRegistry, RoomRegistry } from './room-registry';
import { RoomsService } from './rooms.service';
import type { RoomServer } from './room-server';
import { RoomServerFactory } from './room-server.factory';

const table: Room = {
  roomId: 1,
  code: '4dbab385-0a62-442c-a4b2-c22e8ae35cb7',
  authorId: 1,
  type: 1,
  savingDelay: 1000,
  stateTickDelay: 33,
};

function gate() {
  let open!: () => void;
  const pending = new Promise<void>(resolve => (open = resolve));
  return { pending, open };
}

describe('room persistence across session lifetimes', () => {
  let service: RoomsService;
  let factory: RoomServerFactory;
  let registry: RoomRegistry;
  let launched: RoomServer[];
  let readSave: ReturnType<typeof vi.fn>;

  beforeAll(initHavok);

  beforeEach(async () => {
    vi.stubEnv('SIM_ROOM_MODE', 'inthread');
    vi.spyOn(Simulation.prototype, 'start').mockImplementation(() => undefined);
    readSave = vi.fn().mockResolvedValue({ order: 1, RoomProgressSave: { content: { actorStates: [] } } });
    const prisma = {
      room: { findFirst: vi.fn().mockResolvedValue(table) },
      roomProgress: { findFirst: readSave, create: vi.fn() },
      roomProgressUpdate: { findMany: vi.fn().mockResolvedValue([]) },
    };
    const moduleRef = await Test.createTestingModule({
      providers: [
        RoomsService,
        RoomServerFactory,
        SimulationFactory,
        { provide: RoomRegistry, useClass: InMemoryRoomRegistry },
        { provide: PrismaService, useValue: prisma },
        { provide: GamesService, useValue: {} },
        { provide: PolicyControlService, useValue: {} },
        { provide: AssetUrlService, useValue: { patchStateURLs: (state: unknown) => state } },
      ],
    }).compile();
    service = moduleRef.get(RoomsService);
    factory = moduleRef.get(RoomServerFactory);
    registry = moduleRef.get(RoomRegistry);
    launched = [];
    const create = factory.create.bind(factory) as RoomServerFactory['create'];
    vi.spyOn(factory, 'create').mockImplementation((owner, room) => {
      const instance = create(owner, room);
      launched.push(instance);
      return instance;
    });
  });

  afterEach(() => {
    for (const room of launched) {
      if (!room.isClosing) room.handle.onRequest?.({ kind: 'host-failed', message: 'test cleanup' });
    }
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    vi.useRealTimers();
  });

  it.each([table.code, table.code.toUpperCase()])(
    'launches only one session across overlapping resumes for %s',
    async code => {
      const lookup = gate();
      vi.spyOn(service, 'findRoomByCode').mockImplementation(async () => {
        await lookup.pending;
        return table;
      });
      const attempts = Promise.allSettled([service.resumeRoom(table.code), service.resumeRoom(code)]);
      lookup.open();
      const results = await attempts;

      expect(launched).toHaveLength(1);
      expect(registry.get(table.code)).toBe(launched[0]);
      expect(results).toContainEqual({ status: 'fulfilled', value: table.code });
      expect(results).toContainEqual({
        status: 'rejected',
        reason: new BadRequestException('Room already started'),
      });
    },
  );

  it('rejects malformed saved bags before launching a worker and allows a retry', async () => {
    readSave.mockResolvedValueOnce({
      order: 1,
      RoomProgressSave: { content: { actorStates: [{ type: ActorType.BAG, name: 'bag', containedObjects: null }] } },
    });

    await expect(service.resumeRoom(table.code)).rejects.toThrow();
    expect(launched).toHaveLength(0);
    await expect(service.resumeRoom(table.code)).resolves.toBe(table.code);
    expect(launched).toHaveLength(1);
  });

  it('releases the reservation after a failed resume', async () => {
    readSave.mockRejectedValueOnce(new Error('database unavailable'));
    await expect(service.resumeRoom(table.code)).rejects.toThrow('database unavailable');
    await expect(service.resumeRoom(table.code)).resolves.toBe(table.code);
    expect(launched).toHaveLength(1);
  });

  it('keeps the replacement registered when an older transport closes', async () => {
    const old = factory.create(service, table);
    const replacement = factory.create(service, table);
    const closed = once(old.wss, 'close');
    old.handle.onRequest?.({ kind: 'host-failed', message: 'old worker exited' });
    await closed;
    expect(registry.get(table.code)).toBe(replacement);
  });

  it('keeps an unavailable actor recoverable when an unvisited room times out', async () => {
    vi.useFakeTimers();
    const actor: ActorState = { type: ActorType.ACTOR, guid: 'missing', name: 'pawn', model: { meshURL: 'pawn.obj' } };
    const load = vi.spyOn(Simulation, 'actorFromState').mockRejectedValue(new Error('asset unavailable'));
    let durable: SimulationStateSave = { actorStates: [structuredClone(actor)] };
    vi.spyOn(service, 'saveRoomState').mockImplementation((_code, state) => {
      durable = structuredClone(state);
      return Promise.resolve();
    });
    const room = factory.create(service, table);
    await room.init(structuredClone(durable));
    expect(load).toHaveBeenCalledWith(actor, actor.guid);

    await vi.advanceTimersByTimeAsync(5 * 60 * 1000);
    expect(room.isClosing).toBe(true);
    expect(durable.actorStates).toContainEqual(actor);
  });

  it('saves live changes alongside missing actors without reusing their GUIDs', async () => {
    const missing: ActorState = {
      type: ActorType.ACTOR,
      guid: 'missing',
      name: 'pawn',
      model: { meshURL: 'pawn.obj' },
    };
    const loaded = { ...missing, guid: 'live' };
    vi.spyOn(Simulation, 'actorFromState')
      .mockResolvedValueOnce(null)
      .mockImplementationOnce(() => Promise.resolve(new ServerBase(loaded, CreateBox('live'))));
    const save = vi.spyOn(service, 'saveRoomState');
    const room = factory.create(service, table);
    await room.init({ actorStates: [missing, loaded] });
    const sim = (room.handle as SimulationSession).simulation!;
    expect(sim.toState().actorStates?.map(actor => actor.guid)).toEqual(['live']);
    expect(sim.scene.getUniqueGUID(missing.guid)).not.toBe(missing.guid);
    sim.actors[0].position.x = 7;

    const closed = once(room.wss, 'close');
    room.handle.dispatch({ kind: 'close-room' });
    await closed;
    const actors = save.mock.calls[0][1].actorStates!;
    expect(actors).toHaveLength(2);
    expect(actors).toContainEqual(missing);
    expect(actors.find(actor => actor.guid === 'live')?.transformation?.position?.[0]).toBe(7);
  });

  it.each(['commit', 'rollback'])('blocks resume until a failed session’s write settles (%s)', async outcome => {
    const started = gate();
    const write = gate();
    vi.spyOn(service, 'saveRoomProgressUpdate').mockImplementation(async () => {
      started.open();
      await write.pending;
      if (outcome === 'rollback') throw new Error('write failed');
    });
    const finalSave = vi.spyOn(service, 'saveRoomState').mockResolvedValue(undefined);
    const snapshot = { actorStates: [] };
    const room = factory.create(service, table);
    await room.init();
    room.handle.onRequest?.({ kind: 'save-progress-update', update: { actorStates: [{ guid: 'pawn' }] } });
    await started.pending;
    room.handle.onRequest?.({ kind: 'save-final-state', save: snapshot });
    const closed = once(room.wss, 'close');
    room.handle.onRequest?.({ kind: 'host-failed', message: 'worker crashed' });
    await closed;

    try {
      await expect(service.resumeRoom(table.code)).rejects.toThrow('Room already started');
      expect(finalSave).not.toHaveBeenCalled();
      expect(readSave).not.toHaveBeenCalled();
      expect(launched).toHaveLength(1);
    } finally {
      write.open();
      await room.persistenceSettled;
    }
    await expect(service.resumeRoom(table.code)).resolves.toBe(table.code);
    expect(finalSave).toHaveBeenCalledExactlyOnceWith(table.code, snapshot);
    expect(readSave).toHaveBeenCalledOnce();
    expect(launched).toHaveLength(2);
  });
});
