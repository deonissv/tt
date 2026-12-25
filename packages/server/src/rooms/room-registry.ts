import { Injectable } from '@nestjs/common';
import { RoomServer } from './room-server';

export abstract class RoomRegistry {
  abstract get(code: string): RoomServer | undefined;
  abstract set(room: RoomServer): void;
  abstract delete(code: string): void;
  abstract has(code: string): boolean;
}

@Injectable()
export class InMemoryRoomRegistry extends RoomRegistry {
  private readonly rooms = new Map<string, RoomServer>();

  get(code: string): RoomServer | undefined {
    return this.rooms.get(code);
  }

  set(room: RoomServer): void {
    this.rooms.set(room.room.code, room);
  }

  delete(code: string): void {
    this.rooms.delete(code);
  }

  has(code: string): boolean {
    return this.rooms.has(code);
  }
}
