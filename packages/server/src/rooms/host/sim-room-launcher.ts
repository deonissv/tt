import { existsSync } from 'node:fs';
import * as path from 'node:path';
import { Injectable, Logger } from '@nestjs/common';
import { Worker } from 'node:worker_threads';

import { SimulationFactory } from '../../simulation/simulation.factory';
import { InProcessSimRoomHandle } from './in-process-sim-room-handle';
import type { SimRoomConfig } from './sim-room-protocol';
import type { SimRoomHandle } from './sim-room-handle';
import { WorkerSimRoomHandle } from './worker-sim-room-handle';

export type SimRoomMode = 'worker' | 'inthread';

/**
 * Launches one sim-room host per room. Default mode is a dedicated worker
 * thread per room; `SIM_ROOM_MODE` forces a mode and tests fall back to
 * in-process when no compiled worker entry exists.
 */
@Injectable()
export class SimRoomLauncher {
  private static readonly logger = new Logger('SimRoomLauncher');

  constructor(private readonly simulationFactory: SimulationFactory) {}

  launch(config: SimRoomConfig): SimRoomHandle {
    const mode = this.resolveMode();
    if (mode === 'worker') {
      const entry = this.resolveWorkerEntry();
      if (entry) {
        SimRoomLauncher.logger.log(`Room ${config.code} starting in worker thread (${entry})`);
        return new WorkerSimRoomHandle(
          new Worker(entry, {
            workerData: { config },
            // The room bundle is self-contained; never inherit debug/hot flags.
            execArgv: [],
          }),
        );
      }
      SimRoomLauncher.logger.warn(`Sim worker entry not found; room ${config.code} falling back to in-process host`);
    }
    return new InProcessSimRoomHandle(config, this.simulationFactory);
  }

  private resolveMode(): SimRoomMode {
    const explicit = process.env.SIM_ROOM_MODE;
    if (explicit === 'worker' || explicit === 'inthread') return explicit;
    return process.env.NODE_ENV === 'test' ? 'inthread' : 'worker';
  }

  private resolveWorkerEntry(): string | undefined {
    const candidate = process.env.SIM_WORKER_ENTRY ?? path.join(__dirname, 'sim-worker.js');
    return existsSync(candidate) ? candidate : undefined;
  }
}
