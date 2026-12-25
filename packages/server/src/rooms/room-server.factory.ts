import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import { Injectable, Logger } from '@nestjs/common';
import { WebSocketServer } from 'ws';
import type { Room } from '@prisma/client';

import { AssetUrlService } from './asset-url.service';
import type { RoomsService } from './rooms.service';
import { RoomRegistry } from './room-registry';
import { RoomServer } from './room-server';
import { SimulationFactory } from '../simulation/simulation.factory';
import type { SimulationSessionHandle } from '../simulation-session/simulation-session-handle';
import { SimulationSession } from '../simulation-session/simulation-session';
import type { SimulationSessionConfig } from '../simulation-session/simulation-session-protocol';
import { WorkerSimulationSessionHandle } from '../simulation-session/worker-simulation-session-handle';

@Injectable()
export class RoomServerFactory {
  private readonly roomsAwaitingPersistence = new Set<string>();

  isDraining(code: string): boolean {
    return this.roomsAwaitingPersistence.has(code);
  }

  constructor(
    private readonly assetUrlService: AssetUrlService,
    private readonly simulationFactory: SimulationFactory,
    private readonly roomRegistry: RoomRegistry,
  ) {}

  create(roomsService: RoomsService, room: Room): RoomServer {
    const wss = new WebSocketServer({ noServer: true });
    const handle = this.launch({
      roomId: room.roomId,
      code: room.code,
      authorId: room.authorId,
      savingDelay: room.savingDelay,
      stateTickDelay: room.stateTickDelay,
    });
    const roomServer = new RoomServer(roomsService, this.assetUrlService, wss, room, handle);
    roomServer.listen();
    this.roomRegistry.set(roomServer);
    wss.once('close', () => {
      if (this.roomRegistry.get(room.code) !== roomServer) return;
      this.roomRegistry.delete(room.code);
      this.roomsAwaitingPersistence.add(room.code);
      void roomServer.persistenceSettled.then(() => this.roomsAwaitingPersistence.delete(room.code));
    });
    return roomServer;
  }

  private launch(config: SimulationSessionConfig): SimulationSessionHandle {
    const mode = process.env.SIM_ROOM_MODE;
    const inProcess = mode === 'inthread' || (mode !== 'worker' && process.env.NODE_ENV === 'test');
    if (!inProcess) {
      const entry = process.env.SIM_WORKER_ENTRY ?? join(__dirname, 'sim-worker.js');
      if (existsSync(entry)) {
        Logger.log(`Room ${config.code} starting in worker thread (${entry})`, RoomServerFactory.name);
        return new WorkerSimulationSessionHandle(new Worker(entry, { workerData: { config }, execArgv: [] }));
      }
      Logger.warn(
        `Sim worker entry not found; room ${config.code} falling back to in-process session`,
        RoomServerFactory.name,
      );
    }
    return new SimulationSession(config, this.simulationFactory);
  }
}
