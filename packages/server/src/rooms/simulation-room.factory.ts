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
  private readonly draining = new Set<string>();

  isDraining(code: string): boolean {
    return this.draining.has(code);
  }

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
      if (this.roomRegistry.get(room.code) !== simulationRoom) return;
      this.roomRegistry.delete(room.code);
      // A failed worker closes sockets immediately, but its last database write
      // can still commit. Keep the code unavailable until that write settles.
      this.draining.add(room.code);
      void simulationRoom.persistenceSettled.then(() => this.draining.delete(room.code));
    });
    return simulationRoom;
  }
}
