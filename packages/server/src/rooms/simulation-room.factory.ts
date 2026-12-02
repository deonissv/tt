import { Injectable } from '@nestjs/common';
import { WebSocketServer } from 'ws';
import type { Room } from '@prisma/client';

import { AssetUrlService } from './asset-url.service';
import type { RoomsService } from './rooms.service';
import { RoomRegistry } from './room-registry';
import { SimulationRoom } from './simulation-room';
import { SimRoomLauncher } from './host/sim-room-launcher';

@Injectable()
export class SimulationRoomFactory {
  constructor(
    private readonly assetUrlService: AssetUrlService,
    private readonly simRoomLauncher: SimRoomLauncher,
    private readonly roomRegistry: RoomRegistry,
  ) {}

  create(roomsService: RoomsService, room: Room): SimulationRoom {
    const wss = new WebSocketServer({ noServer: true });
    const handle = this.simRoomLauncher.launch({
      roomId: room.roomId,
      code: room.code,
      authorId: room.authorId,
      savingDelay: room.savingDelay,
      stateTickDelay: room.stateTickDelay,
    });
    const simulationRoom = new SimulationRoom(roomsService, this.assetUrlService, wss, room, handle);
    simulationRoom.listen();
    this.roomRegistry.set(simulationRoom);
    wss.once('close', () => {
      this.roomRegistry.delete(room.code);
    });
    return simulationRoom;
  }
}
