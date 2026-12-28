import type { Room } from '@prisma/client';
import { InMemoryRoomRegistry } from './room-registry';
import { RoomsService } from './rooms.service';
import type { RoomServer } from './room-server';

it('starts only one checkpoint writer when two players resume the same room concurrently', async () => {
  const registry = new InMemoryRoomRegistry();
  const room = { roomId: 1, code: 'room' } as Room;
  const prisma = {
    roomProgress: { findFirst: vi.fn().mockResolvedValue({ order: 1, RoomProgressSave: { content: {} } }) },
    roomProgressUpdate: { findMany: vi.fn().mockResolvedValue([]) },
  };
  const init = vi.fn().mockResolvedValue(undefined);
  const create = vi.fn(() => {
    const instance = { room, init } as unknown as RoomServer;
    registry.set(instance);
    return instance;
  });
  const service = new RoomsService(
    prisma as never,
    {} as never,
    registry,
    { create, isDraining: () => false } as never,
    {} as never,
  );
  vi.spyOn(service, 'findRoomByCode').mockResolvedValue(room);
  const results = await Promise.allSettled([service.resumeRoom(room.code), service.resumeRoom(room.code)]);
  expect(create).toHaveBeenCalledOnce();
  expect(init).toHaveBeenCalledOnce();
  expect(results.map(result => result.status).sort()).toEqual(['fulfilled', 'rejected']);
});
