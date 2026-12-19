import { parentPort, workerData } from 'node:worker_threads';

import { Logger } from '@nestjs/common';
import { Loader } from '@tt/loader';
import { Logger as TTLogger } from '@tt/logger';

import type { SimRoomCommand, SimRoomConfig, SimRoomRequest } from './sim-room-protocol';
import { SimRoomHost } from './sim-room-host';
import { SimulationFactory } from '../../simulation/simulation.factory';
import { AssetFetcher } from '../../file-loader/asset-fetcher';
import { initHavok } from '../../utils';

/**
 * Worker-thread entry for one sim-room host. Bootstraps the per-thread
 * runtime (Havok wasm, asset file fetcher, logger) before any command is
 * processed, then serves the serializable command protocol.
 */
const post = (request: SimRoomRequest) => parentPort!.postMessage(request);

let host: SimRoomHost | undefined;

async function initialize(command: Extract<SimRoomCommand, { kind: 'init' }>): Promise<void> {
  try {
    const { config } = workerData as { config: SimRoomConfig };
    host ??= new SimRoomHost(config, new SimulationFactory(), post);
    await host.init(command.simSave, command.gameId, command.gameVersion);
  } catch (error) {
    post({ kind: 'init-failed', message: (error as Error)?.message ?? String(error) });
  }
}

function handleCommand(command: SimRoomCommand): void {
  switch (command.kind) {
    case 'init':
      void initialize(command);
      break;
    case 'client-joined':
      host?.clientJoined(command.client, command.stateServed);
      break;
    case 'client-left':
      host?.clientLeft(command.code);
      break;
    case 'client-message':
      host?.clientMessage(command.code, command.actions);
      break;
    case 'progress-saved':
      host?.progressSaved(command.success);
      break;
    case 'close-room':
      host?.closeRoom();
      break;
    case 'resume-room':
      host?.resumeRoom();
      break;
    case 'finalize-close':
      host?.finalizeClose();
      break;
  }
}

async function bootstrap(): Promise<void> {
  // Replay early commands in one turn so joins during startup share the initial state.
  const pending: SimRoomCommand[] = [];
  const enqueue = (command: SimRoomCommand) => pending.push(command);
  parentPort!.on('message', enqueue);

  TTLogger.register(new Logger('SimWorker'));
  await initHavok();
  const fetcher = new AssetFetcher();
  Loader.registerFileFetcher(url => fetcher.load(url));

  parentPort!.off('message', enqueue);
  parentPort!.on('message', handleCommand);
  for (const command of pending) handleCommand(command);
  post({ kind: 'ready' });
}

void bootstrap();
