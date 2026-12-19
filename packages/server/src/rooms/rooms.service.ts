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
import { SimulationRoomFactory } from './simulation-room.factory';

@Injectable()
export class RoomsService {
  private readonly logger = new Logger('RoomsService');

  private readonly resuming = new Set<string>();

  constructor(
    private readonly prismaService: PrismaService,
    private readonly gameService: GamesService,
    private readonly roomRegistry: RoomRegistry,
    private readonly simulationRoomFactory: SimulationRoomFactory,
    private readonly policyControl: PolicyControlService,
  ) {}

  /**
   * Starts the simulation for a given room.
   *
   * @param roomTable - The room configuration.
   * @param simSave - Optional parameter to provide a saved simulation state.
   * @returns The code of the room.
   */
  startSimulationRoom(roomTable: Room, simSave?: SimulationStateSave, gameId?: number, gameVersion?: number): string {
    const room = this.simulationRoomFactory.create(this, roomTable);
    try {
      // Fresh game loads and progress resumes both funnel here, so persisted
      // states parsed by older releases are upgraded before room start.
      room.init(upgradeLegacySimulationState(simSave), gameId, gameVersion).catch(e => {
        this.logger.error((e as Error).message);
      });
    } catch (e) {
      this.logger.error((e as Error).message);
    }
    return roomTable.code;
  }

  /**
   * Creates a new room with the specified author ID and game code.
   *
   * @param authorId - The ID of the author creating the room.
   * @param gameCode - The code of the game associated with the room.
   * @returns A Promise that resolves to the code of the created room.
   * @throws BadRequestException if the game is not found.
   */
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
    return this.startSimulationRoom(roomTable, simSave);
  }

  /**
   * Retrieves the rooms associated with a user.
   *
   * @param userCode The code of the user.
   * @returns A promise that resolves to an array of RoomPreviewDto objects representing the user's rooms.
   * @throws BadRequestException if the user is not found.
   */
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

  /**
   * Starts an existing room with the specified room code.
   *
   * @param roomCode - The code of the room to start.
   * @returns A Promise that resolves to a string representing the result of starting the room.
   * @throws BadRequestException if the room is already started or not found.
   */
  async resumeRoom(roomCode: string): Promise<string> {
    if (this.isRoomBusy(roomCode)) {
      throw new BadRequestException('Room already started');
    }

    const room = await this.findRoomByCode(roomCode);
    if (!room) {
      throw new BadRequestException('Room not found');
    }

    // PostgreSQL may resolve different UUID spellings to the same room.
    // Recheck after lookup and reserve the canonical code before reading progress.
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
      this.resuming.has(roomCode) || this.roomRegistry.has(roomCode) || this.simulationRoomFactory.isDraining(roomCode)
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

    return this.startSimulationRoom(room, finalSimSave);
  }

  /**
   * Retrieves the last state of a room.
   *
   * @param roomId - The ID of the room.
   * @returns A promise that resolves to an object containing the order and content of the last room state.
   * @throws `BadRequestException` if the room progress is not found.
   */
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

  /**
   * Saves the progress update of a room.
   *
   * @param roomCode - The code of the room.
   * @param stateUpdate - The state update to be saved.
   * @throws BadRequestException if the room is not found.
   */
  async saveRoomProgressUpdate(roomCode: string, stateUpdate: SimulationStateUpdate) {
    this.logger.log(`Saving progress update for room with code: ${roomCode}`);

    const room = await this.findRoomByCode(roomCode);

    if (!room) {
      this.logger.warn(`Room not found with code: ${roomCode}`);
      throw new BadRequestException('Room not found');
    }

    await this.prismaService.roomProgress.create({
      data: {
        roomId: room.roomId,
        RoomProgressUpdate: {
          create: {
            content: stateUpdate as Prisma.InputJsonObject,
          },
        },
      },
      include: {
        RoomProgressUpdate: true,
      },
    });

    this.logger.log(`Progress update saved for room with code: ${roomCode}`);
  }

  /**
   * Saves the state of a room.
   *
   * @param roomCode - The code of the room.
   * @param simSave - The simulation state to persist, produced by the room's
   * sim host (in-process or in its worker thread).
   * @throws BadRequestException if the room is not found.
   */
  async saveRoomState(roomCode: string, simSave: SimulationStateSave) {
    this.logger.log(`Saving state for room with code: ${roomCode}`);

    const room = await this.findRoomByCode(roomCode);

    if (!room) {
      this.logger.warn(`Room not found with code: ${roomCode}`);
      throw new BadRequestException('Room not found');
    }

    await this.prismaService.roomProgress.create({
      data: {
        roomId: room.roomId,
        RoomProgressSave: {
          create: {
            content: simSave as Prisma.InputJsonObject,
          },
        },
      },
    });

    this.logger.log(`State saved for room with code: ${roomCode}`);
  }

  /**
   * Saves the game load information for a room.
   *
   * @param roomCode - The code of the room.
   * @param gameId - The ID of the game.
   * @param gameVersion - The version of the game.
   * @throws BadRequestException if the room is not found.
   */
  async saveRoomGameLoad(roomCode: string, gameId: number, gameVersion: number) {
    this.logger.log(`Saving game load for room with code: ${roomCode}, gameId: ${gameId}, gameVersion: ${gameVersion}`);

    const room = await this.findRoomByCode(roomCode);

    if (!room) {
      this.logger.warn(`Room not found with code: ${roomCode}`);
      throw new BadRequestException('Room not found');
    }

    await this.prismaService.roomProgress.create({
      data: {
        roomId: room.roomId,
        RoomProgressGameLoad: {
          create: {
            gameId,
            gameVersion,
          },
        },
      },
    });

    this.logger.log(`Game load saved for room with code: ${roomCode}`);
  }

  /**
   * Removes a room with the specified room code, after authorizing the caller to
   * delete that specific room. If the room is currently running, a
   * BadRequestException is thrown.
   *
   * @param user - The authenticated user.
   * @param roomCode - The code of the room to be removed.
   * @throws NotFoundException - If the room does not exist.
   * @throws BadRequestException - If the room is currently running.
   */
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

  /**
   * Finds a room by its code.
   *
   * @param roomCode - The code of the room to find.
   * @returns A promise that resolves to the found room, or null if no room is found.
   */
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
