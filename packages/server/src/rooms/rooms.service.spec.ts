import { readRoomPermissions, type RoomPermissions } from '@tt/actions';
import type { Room } from '@prisma/client';
import type { ValidatedUser } from '../auth/validated-user';
import type { PolicyControlService } from '../casl/policy-control.service';
import type { GamesService } from '../games/games.service';
import type { PrismaService } from '../prisma/prisma.service';
import { InMemoryRoomRegistry } from './room-registry';
import type { SimulationRoom } from './simulation-room';
import type { SimulationRoomFactory } from './simulation-room.factory';
import { RoomsService } from './rooms.service';

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => {
    resolve = done;
  });
  return { promise, resolve };
}

function setup() {
  let storedRoom: Room = {
    roomId: 1,
    code: 'room',
    authorId: 1,
    type: 1,
    savingDelay: 1000,
    stateTickDelay: 33,
    permissions: {},
  };
  const progress = { order: 1, RoomProgressSave: { content: { actorStates: [] } } };
  const prisma = {
    room: {
      findFirst: vi.fn(() => Promise.resolve(structuredClone(storedRoom))),
      update: vi.fn(({ data }: { data: { permissions: Room['permissions'] } }) => {
        storedRoom = { ...storedRoom, ...data };
        return Promise.resolve(storedRoom);
      }),
    },
    roomProgress: { findFirst: vi.fn(() => Promise.resolve(progress)) },
    roomProgressUpdate: { findMany: vi.fn(() => Promise.resolve([])) },
  };
  const registry = new InMemoryRoomRegistry();
  const factory = {
    create: vi.fn((_service: RoomsService, room: Room) => {
      const liveRoom = {
        room,
        init: vi.fn(() => Promise.resolve()),
        setPermissions: vi.fn((permissions: RoomPermissions) => {
          room.permissions = permissions;
        }),
      } as unknown as SimulationRoom;
      registry.set(liveRoom);
      return liveRoom;
    }),
  };
  const service = new RoomsService(
    prisma as unknown as PrismaService,
    {} as GamesService,
    registry,
    factory as unknown as SimulationRoomFactory,
    {} as PolicyControlService,
  );
  const owner: ValidatedUser = { userId: 1, username: 'owner', code: 'owner', roleId: 1 };
  return { service, prisma, registry, factory, owner, progress };
}

describe('RoomsService permission updates', () => {
  it('continues a queued save after the preceding save fails', async () => {
    const { service, prisma, registry, owner } = setup();
    await service.resumeRoom('room');
    const entered = deferred<void>();
    const release = deferred<void>();
    prisma.room.update.mockImplementationOnce(async () => {
      entered.resolve();
      await release.promise;
      throw new Error('Save failed');
    });

    const firstSave = service.updatePermissions(owner, 'room', readRoomPermissions({}));
    const failed = expect(firstSave).rejects.toThrow('Save failed');
    await entered.promise;
    const policy = readRoomPermissions({ move: false });
    const secondSave = service.updatePermissions(owner, 'room', policy);
    release.resolve();

    await failed;
    await expect(secondSave).resolves.toEqual(policy);
    expect((await prisma.room.findFirst()).permissions).toEqual(policy);
    expect(registry.get('room')?.room.permissions).toEqual(policy);
  });

  it('keeps the live policy consistent with storage when save responses arrive out of order', async () => {
    const { service, prisma, registry, owner } = setup();
    await service.resumeRoom('room');
    const enabled = readRoomPermissions({});
    const disabled = readRoomPermissions({ move: false });
    const firstCommitted = deferred<void>();
    const releaseFirstResponse = deferred<void>();
    const persist = prisma.room.update.getMockImplementation()!;

    prisma.room.update.mockImplementationOnce(async args => {
      // Commit the first write, but delay its response independently of storage.
      const saved = await persist(args);
      firstCommitted.resolve();
      await releaseFirstResponse.promise;
      return saved;
    });

    const firstSave = service.updatePermissions(owner, 'room', enabled);
    await firstCommitted.promise;
    const secondSave = service.updatePermissions(owner, 'room', disabled);
    try {
      // Drain runnable promise continuations without waiting for secondSave:
      // a correct implementation may serialize it behind the first response.
      await new Promise<void>(resolve => setImmediate(resolve));
    } finally {
      releaseFirstResponse.resolve();
      await Promise.all([firstSave, secondSave]);
    }

    const stored = await prisma.room.findFirst();
    expect(stored.permissions).toEqual(disabled);
    expect(registry.get('room')?.room.permissions).toEqual(stored.permissions);
  });
});

describe('RoomsService resume permissions', () => {
  it.each(['room', 'snapshot', 'updates'] as const)('preserves policies saved while loading %s', async stage => {
    const { service, prisma, registry, owner, progress } = setup();
    const entered = deferred<void>();
    const release = deferred<void>();
    if (stage === 'room') {
      prisma.room.findFirst.mockImplementationOnce(async () => {
        const snapshot = await prisma.room.findFirst();
        entered.resolve();
        await release.promise;
        return snapshot;
      });
    } else if (stage === 'snapshot') {
      prisma.roomProgress.findFirst.mockImplementationOnce(async () => {
        entered.resolve();
        await release.promise;
        return progress;
      });
    } else {
      prisma.roomProgressUpdate.findMany.mockImplementationOnce(async () => {
        entered.resolve();
        await release.promise;
        return [];
      });
    }

    const resume = service.resumeRoom('room');
    await entered.promise;
    expect(registry.has('room')).toBe(false);
    await service.updatePermissions(owner, 'room', readRoomPermissions({ move: false }));
    const latest = readRoomPermissions({ move: false, draw: false });
    await expect(service.updatePermissions(owner, 'room', latest)).resolves.toEqual(latest);
    expect(prisma.room.update).toHaveBeenLastCalledWith({ where: { code: 'room' }, data: { permissions: latest } });
    release.resolve();
    await expect(resume).resolves.toBe('room');
    expect(registry.get('room')?.room.permissions).toEqual(latest);

    const runningPolicy = readRoomPermissions({ flip: false });
    await service.updatePermissions(owner, 'room', runningPolicy);
    expect(registry.get('room')?.room.permissions).toEqual(runningPolicy);
  });

  it('rejects duplicate resumes and permits a retry after progress loading fails', async () => {
    const { service, prisma, factory } = setup();
    const entered = deferred<void>();
    const release = deferred<void>();
    prisma.roomProgress.findFirst.mockImplementationOnce(async () => {
      entered.resolve();
      await release.promise;
      throw new Error('Progress unavailable');
    });
    const resume = service.resumeRoom('room');
    const failed = expect(resume).rejects.toThrow('Progress unavailable');
    await entered.promise;
    await expect(service.resumeRoom('room')).rejects.toThrow('Room already started');
    release.resolve();
    await failed;
    await expect(service.resumeRoom('room')).resolves.toBe('room');
    expect(factory.create).toHaveBeenCalledTimes(1);
  });

  it('does not activate a policy whose save failed during resume', async () => {
    const { service, prisma, registry, owner, progress } = setup();
    const entered = deferred<void>();
    const release = deferred<void>();
    prisma.roomProgress.findFirst.mockImplementationOnce(async () => {
      entered.resolve();
      await release.promise;
      return progress;
    });
    const resume = service.resumeRoom('room');
    await entered.promise;
    prisma.room.update.mockRejectedValueOnce(new Error('Save failed'));
    await expect(service.updatePermissions(owner, 'room', readRoomPermissions({ move: false }))).rejects.toThrow(
      'Save failed',
    );
    release.resolve();
    await resume;
    expect(readRoomPermissions(registry.get('room')?.room.permissions)).toEqual(readRoomPermissions({}));
  });
});
