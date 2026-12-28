import type { INestApplication } from '@nestjs/common';
import type { SimulationStateSave, SimulationStateUpdate } from '@tt/states';
import type { Server } from 'net';
import { authMockAdmin } from '../../test/authMock';
import { useApp } from '../../test/useApp';
import { useDatabaseMock } from '../../test/useDatabaseMock';
import type { PrismaService } from '../prisma/prisma.service';
import { RoomRegistry } from './room-registry';
import { RoomsService } from './rooms.service';
import type { SimulationRoom } from './simulation-room';

describe('RoomsService', () => {
  useDatabaseMock();
  let prismaService: PrismaService;
  let app: INestApplication<Server>;
  let roomsService: RoomsService;
  let roomRegistry: RoomRegistry;

  beforeAll(async () => {
    [app, prismaService] = await useApp();
    roomsService = app.get<RoomsService>(RoomsService);
    roomRegistry = app.get(RoomRegistry);
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe('RoomProgressUpdate', () => {
    it('rolls back a blocked autosave and allows the next write', async () => {
      await prismaService.user.create({ data: authMockAdmin });
      const code = '4dbab385-0a62-442c-a4b2-c22e8ae35cb7';
      await prismaService.room.create({ data: { code, authorId: 0, type: 1 } });

      await prismaService.$transaction(
        async lock => {
          await lock.$executeRaw`LOCK TABLE "RoomProgressUpdate" IN ACCESS EXCLUSIVE MODE`;
          await expect(roomsService.saveRoomProgressUpdate(code, { actorStates: [] })).rejects.toThrow(/lock timeout/i);
        },
        { timeout: 8000 },
      );

      expect(await prismaService.roomProgress.count()).toBe(0);
      await roomsService.saveRoomProgressUpdate(code, { actorStates: [] });
      expect(await prismaService.roomProgressUpdate.count()).toBe(1);
    }, 15000);

    it('keeps the final checkpoint pending across transient lock contention', async () => {
      await prismaService.user.create({ data: authMockAdmin });
      const code = '4dbab385-0a62-442c-a4b2-c22e8ae35cb7';
      const room = await prismaService.room.create({ data: { code, authorId: 0, type: 1 } });
      roomRegistry.set({ room, isClosing: true } as SimulationRoom);
      try {
        let save!: Promise<void>;
        await prismaService.$transaction(
          async lock => {
            await lock.$executeRaw`LOCK TABLE "RoomProgressSave" IN ACCESS EXCLUSIVE MODE`;
            save = roomsService.saveRoomState(code, { actorStates: [] });
            // Observe early rejection without leaving an unhandled promise while the lock is held.
            void save.catch(() => undefined);
            await lock.$executeRaw`SELECT pg_sleep(3)`;
          },
          { timeout: 8000 },
        );
        await save;
        expect(await prismaService.roomProgressSave.count()).toBe(1);
      } finally {
        roomRegistry.delete(code);
      }
    }, 15000);

    it('it should be created', async () => {
      const simState: SimulationStateSave = {
        actorStates: [
          {
            type: 0,
            name: 'Munchkin',
            guid: '1',
            transformation: {
              position: [0, 50, 0],
            },
            mass: 1,
            model: {
              meshURL: 'http://localhost:5500/munch.obj',
            },
          },
        ],
      };

      const simStateUpdate: SimulationStateUpdate = {
        actorStates: [
          {
            type: 0,
            guid: '1',
            transformation: {
              position: [0, 100, 0],
            },
          },
        ],
      };

      await prismaService.user.create({
        data: authMockAdmin,
      });

      await prismaService.game.create({
        data: {
          gameId: 1,
          code: '4dbab385-0a62-442c-a4b2-c22e8ae35cb7',
          name: 'name',
          description: 'desc',
          bannerUrl: 'url',
          createdAt: new Date(),
          authorId: 0,
          deletedAt: null,
          GameVersion: {
            create: [
              {
                version: 1,
                content: JSON.stringify(simState),
              },
            ],
          },
        },
      });

      await prismaService.room.createMany({
        data: [
          {
            roomId: 1,
            code: '4dbab385-0a62-442c-a4b2-c22e8ae35cb7',
            authorId: 0,
            type: 1,
          },
        ],
      });

      await prismaService.roomUser.createMany({
        data: [
          {
            seatId: 1,
            userId: authMockAdmin.userId,
            roomId: 1,
          },
        ],
      });

      await prismaService.roomProgress.create({
        data: {
          roomId: 1,
          RoomProgressGameLoad: {
            create: {
              gameId: 1,
              gameVersion: 1,
            },
          },
        },
      });

      await roomsService.saveRoomProgressUpdate('4dbab385-0a62-442c-a4b2-c22e8ae35cb7', simStateUpdate);

      const roomProgressUpdate = await prismaService.roomProgressUpdate.findFirst({
        where: {
          roomId: 1,
        },
        orderBy: {
          order: 'desc',
        },
      });

      expect(roomProgressUpdate).toMatchObject({
        order: 2,
        roomId: 1,
        content: {
          actorStates: [
            {
              guid: '1',
              transformation: {
                position: [0, 100, 0],
              },
            },
          ],
        },
      });
    });
  });

  describe('RoomProgressSave', () => {
    it('it should be created', async () => {
      const simState: SimulationStateSave = {
        actorStates: [
          {
            type: 0,
            name: 'Munchkin',
            guid: '1',
            transformation: {
              position: [0, 50, 0],
            },
            mass: 1,
            model: {
              meshURL: 'http://localhost:5500/munch.obj',
            },
          },
        ],
      };

      const simState2: SimulationStateSave = {
        actorStates: [
          {
            type: 0,
            name: 'Munchkin',
            guid: '2',
            transformation: {
              position: [0, 50, 0],
            },
            mass: 1,
            model: {
              meshURL: 'http://localhost:5500/munch.obj',
            },
          },
        ],
      };

      const simStateUpdate: SimulationStateUpdate = {
        actorStates: [
          {
            guid: '1',
            transformation: {
              position: [0, 100, 0],
            },
          },
        ],
      };

      const simStateUpdate2: SimulationStateUpdate = {
        actorStates: [
          {
            guid: '2',
            transformation: {
              position: [0, 100, 0],
            },
          },
        ],
      };

      await prismaService.user.create({
        data: authMockAdmin,
      });

      await prismaService.game.create({
        data: {
          gameId: 1,
          code: '4dbab385-0a62-442c-a4b2-c22e8ae35cb7',
          name: 'name',
          description: 'desc',
          bannerUrl: 'url',
          createdAt: new Date(),
          authorId: 0,
          deletedAt: null,
          GameVersion: {
            create: [
              {
                version: 1,
                content: JSON.stringify(simState),
              },
            ],
          },
        },
      });

      await prismaService.game.create({
        data: {
          gameId: 2,
          code: '5dbab385-0a62-442c-a4b2-c22e8ae35cb7',
          name: 'name',
          description: 'desc',
          bannerUrl: 'url',
          createdAt: new Date(),
          authorId: 0,
          deletedAt: null,
          GameVersion: {
            create: [
              {
                version: 1,
                content: JSON.stringify(simState2),
              },
            ],
          },
        },
      });

      await prismaService.room.create({
        data: {
          roomId: 1,
          code: '4dbab385-0a62-442c-a4b2-c22e8ae35cb7',
          authorId: 0,
          type: 1,
        },
      });

      await prismaService.roomUser.create({
        data: {
          seatId: 1,
          userId: authMockAdmin.userId,
          roomId: 1,
        },
      });

      await prismaService.roomProgress.create({
        data: {
          roomId: 1,
          RoomProgressGameLoad: {
            create: {
              gameId: 1,
              gameVersion: 1,
            },
          },
        },
      });

      await prismaService.roomProgress.create({
        data: {
          roomId: 1,
          RoomProgressUpdate: {
            create: {
              content: JSON.stringify(simStateUpdate),
            },
          },
        },
      });

      await prismaService.roomProgress.create({
        data: {
          roomId: 1,
          RoomProgressGameLoad: {
            create: {
              gameId: 2,
              gameVersion: 1,
            },
          },
        },
      });

      await prismaService.roomProgress.create({
        data: {
          roomId: 1,
          RoomProgressUpdate: {
            create: {
              content: JSON.stringify(simStateUpdate2),
            },
          },
        },
      });

      vi.spyOn(roomRegistry, 'get').mockReturnValue({
        simulation: {
          toState: () => simState2,
        },
      } as SimulationRoom);

      await roomsService.saveRoomState('4dbab385-0a62-442c-a4b2-c22e8ae35cb7');

      const roomProgressSave = await prismaService.roomProgressSave.findFirst({
        where: {
          roomId: 1,
        },
        orderBy: {
          order: 'desc',
        },
      });

      expect(roomProgressSave).toMatchObject({
        order: 5,
        roomId: 1,
        content: simState2,
      });
    });
  });
});
