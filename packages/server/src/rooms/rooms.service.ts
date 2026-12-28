import { BadRequestException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import type { Prisma, Room } from '@prisma/client';
import { GamesService } from '../games/games.service';
import { PrismaService } from '../prisma/prisma.service';

import { SimulationStateSave, SimulationStateUpdate } from '@tt/states';
import type { RoomPreviewDto, RoomDto } from '@tt/dto';
import type { ValidatedUser } from '../auth/validated-user';
import { PolicyControlService } from '../casl/policy-control.service';
import { Simulation } from '../simulation/simulation';
import { RoomRegistry } from './room-registry';
import { upgradeLegacySimulationState } from './legacy-simulation-state';
import { RoomServerFactory } from './room-server.factory';

@Injectable()
export class RoomsService {
  private readonly logger = new Logger('RoomsService');

  private readonly resuming = new Set<string>();

  constructor(
    private readonly prismaService: PrismaService,
    private readonly gameService: GamesService,
    private readonly roomRegistry: RoomRegistry,
    private readonly roomServerFactory: RoomServerFactory,
    private readonly policyControl: PolicyControlService,
  ) {}

  startRoomServer(roomTable: Room, simSave?: SimulationStateSave, gameId?: number, gameVersion?: number): string {
    const state = upgradeLegacySimulationState(simSave);
    const room = this.roomServerFactory.create(this, roomTable);
    room.init(state, gameId, gameVersion).catch(e => {
      this.logger.error((e as Error).message);
    });
    return roomTable.code;
  }

  async createRoom(authorId: number, gameCode: string): Promise<string> {
    const gameVersion = await this.gameService.findLastVersionByCode(gameCode).catch(() => {
      throw new BadRequestException('Game not found');
    });
    if (!gameVersion) {
      throw new BadRequestException('Game not found');
    }

    const roomTable = await this.prismaService.room
      .create({
        data: {
          authorId,
          type: 1,
          RoomProgress: {
            create: {
              RoomProgressGameLoad: {
                create: {
                  gameId: gameVersion.gameId,
                  gameVersion: gameVersion.version,
                },
              },
            },
          },
        },
        include: {
          RoomProgress: true,
        },
      })
      .catch(() => {
        throw new BadRequestException('Game not found');
      });

    const simSave = gameVersion.content as SimulationStateSave;
    return this.startRoomServer(roomTable, simSave);
  }

  async getUserRooms(userCode: string): Promise<RoomPreviewDto[]> {
    const usersRooms = await this.prismaService.user
      .findFirst({
        where: {
          code: userCode,
        },
        include: {
          Rooms: {
            include: {
              RoomProgressGameLoad: {
                take: 1,
                orderBy: { order: 'desc' },
                include: {
                  GameVersion: {
                    include: {
                      Game: true,
                    },
                  },
                },
              },
            },
          },
        },
      })
      .catch(() => {
        throw new BadRequestException('User not found');
      });

    if (!usersRooms) {
      throw new BadRequestException('User not found');
    }

    return usersRooms.Rooms.filter(room => room.RoomProgressGameLoad.length > 0).map(room => ({
      roomCode: room.code,
      gameCode: room.RoomProgressGameLoad[0].GameVersion.Game.code,
      gameName: room.RoomProgressGameLoad[0].GameVersion.Game.name,
      gameBannerUrl: room.RoomProgressGameLoad[0].GameVersion.Game.bannerUrl,
    }));
  }

  async findRoom(user: ValidatedUser, roomCode: string): Promise<RoomDto> {
    const room = await this.prismaService.room
      .findUnique({
        where: {
          code: roomCode,
        },
      })
      .catch(() => {
        throw new BadRequestException('Room not found');
      });

    if (!room) {
      throw new NotFoundException('Room not found');
    }

    await this.policyControl.authorize(user, 'read', 'Room', room);

    return room;
  }

  async resumeRoom(roomCode: string): Promise<string> {
    if (this.isRoomBusy(roomCode)) {
      throw new BadRequestException('Room already started');
    }

    const room = await this.findRoomByCode(roomCode);
    if (!room) {
      throw new BadRequestException('Room not found');
    }

    // PostgreSQL accepts multiple spellings of the same UUID.
    if (this.isRoomBusy(room.code)) {
      throw new BadRequestException('Room already started');
    }
    this.resuming.add(room.code);
    try {
      return await this.loadAndStartRoom(room);
    } finally {
      this.resuming.delete(room.code);
    }
  }

  private isRoomBusy(roomCode: string): boolean {
    return (
      this.resuming.has(roomCode) || this.roomRegistry.has(roomCode) || this.roomServerFactory.isDraining(roomCode)
    );
  }

  private async loadAndStartRoom(room: Room): Promise<string> {
    const lastState = await this.getRoomLastState(room.roomId);
    const updates = await this.prismaService.roomProgressUpdate.findMany({
      where: {
        roomId: room.roomId,
        order: {
          gt: lastState.order,
        },
      },
      orderBy: {
        order: 'asc',
      },
    });

    const simSave = lastState.content;

    let finalSimSave = structuredClone(simSave);
    updates.forEach(update => {
      finalSimSave = Simulation.mergeStateDelta(finalSimSave, update.content as SimulationStateUpdate);
    });

    return this.startRoomServer(room, finalSimSave);
  }

  private async getRoomLastState(roomId: number): Promise<{ order: number; content: SimulationStateSave }> {
    this.logger.log(`Retrieving last state for room with ID: ${roomId}`);

    const lastSave = await this.prismaService.roomProgress.findFirst({
      where: {
        roomId,
        OR: [{ RoomProgressSave: { isNot: null } }, { RoomProgressGameLoad: { isNot: null } }],
      },
      orderBy: {
        order: 'desc',
      },
      include: {
        RoomProgressSave: true,
        RoomProgressGameLoad: {
          include: {
            GameVersion: true,
          },
        },
      },
    });

    if (!lastSave) {
      this.logger.warn(`Room progress not found for room ID: ${roomId}`);
      throw new BadRequestException('Room progress not found');
    }

    if (lastSave.RoomProgressSave) {
      this.logger.log(`Found RoomProgressSave for room ID: ${roomId}`);
      return {
        order: lastSave.order,
        content: lastSave.RoomProgressSave.content as SimulationStateSave,
      };
    }

    if (lastSave.RoomProgressGameLoad) {
      this.logger.log(`Found RoomProgressGameLoad for room ID: ${roomId}`);
      return {
        order: lastSave.order,
        content: lastSave.RoomProgressGameLoad.GameVersion.content as SimulationStateSave,
      };
    }

    this.logger.error(`Failed to load game progress for room ID: ${roomId}`);
    throw new BadRequestException('Failed to load game progress');
  }

  private async writeProgress(
    roomCode: string,
    progress: Omit<Prisma.RoomProgressUncheckedCreateInput, 'roomId'>,
  ): Promise<void> {
    // Cancel blocked statements in PostgreSQL so a timed-out save cannot commit after a newer checkpoint.
    await this.prismaService.$transaction(
      async tx => {
        await tx.$executeRaw`SET LOCAL lock_timeout = '2s'`;
        await tx.$executeRaw`SET LOCAL statement_timeout = '10s'`;
        const room = await tx.room.findUnique({ where: { code: roomCode }, select: { roomId: true } });
        if (!room) throw new BadRequestException('Room not found');
        await tx.roomProgress.create({ data: { ...progress, roomId: room.roomId } });
      },
      { timeout: 15000 },
    );
  }

  async saveRoomProgressUpdate(roomCode: string, stateUpdate: SimulationStateUpdate) {
    this.logger.log(`Saving progress update for room with code: ${roomCode}`);

    await this.writeProgress(roomCode, {
      RoomProgressUpdate: { create: { content: stateUpdate as Prisma.InputJsonObject } },
    });

    this.logger.log(`Progress update saved for room with code: ${roomCode}`);
  }

  /** Saves the full state during play. A write that times out is retried by the next autosave. */
  async saveRoomCheckpoint(roomCode: string, simSave: SimulationStateSave) {
    await this.writeProgress(roomCode, {
      RoomProgressSave: { create: { content: simSave as Prisma.InputJsonObject } },
    });
    this.logger.log(`Checkpoint saved for room with code: ${roomCode}`);
  }

  /** Saves the final state. No autosave follows to retry it, so it waits as long as the database needs. */
  async saveRoomState(roomCode: string, simSave: SimulationStateSave) {
    this.logger.log(`Saving state for room with code: ${roomCode}`);

    const room = await this.findRoomByCode(roomCode);
    if (!room) throw new BadRequestException('Room not found');
    await this.prismaService.roomProgress.create({
      data: {
        roomId: room.roomId,
        RoomProgressSave: { create: { content: simSave as Prisma.InputJsonObject } },
      },
    });

    this.logger.log(`State saved for room with code: ${roomCode}`);
  }

  async saveRoomGameLoad(roomCode: string, gameId: number, gameVersion: number) {
    this.logger.log(`Saving game load for room with code: ${roomCode}, gameId: ${gameId}, gameVersion: ${gameVersion}`);

    await this.writeProgress(roomCode, { RoomProgressGameLoad: { create: { gameId, gameVersion } } });

    this.logger.log(`Game load saved for room with code: ${roomCode}`);
  }

  async deleteRoom(user: ValidatedUser, roomCode: string) {
    const room = await this.findRoomByCode(roomCode).catch(() => null);
    if (!room) {
      throw new NotFoundException('Room not found');
    }
    await this.policyControl.authorize(user, 'delete', 'Room', room);

    if (this.isRoomBusy(room.code)) {
      throw new BadRequestException('Room is running');
    }

    this.logger.log(`Removing room with code: ${roomCode}`);
    await this.prismaService.room.delete({ where: { code: roomCode } }).catch(() => {
      throw new NotFoundException('Room not found');
    });
    this.logger.log(`Room with code: ${roomCode} successfully removed`);
  }

  async findRoomByCode(roomCode: string): Promise<Room | null> {
    this.logger.log(`Finding room with code: ${roomCode}`);
    const room = await this.prismaService.room.findFirst({
      where: {
        code: roomCode,
      },
    });
    if (room) {
      this.logger.log(`Room found with code: ${roomCode}`);
    } else {
      this.logger.warn(`Room not found with code: ${roomCode}`);
    }
    return room;
  }

  isRoomRunning(roomCode: string): boolean {
    return this.roomRegistry.has(roomCode);
  }
}
