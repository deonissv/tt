import { parentPort, workerData } from 'node:worker_threads';

import { Logger } from '@nestjs/common';
import { Loader } from '@tt/loader';
import { Logger as TTLogger } from '@tt/logger';

import type { SimRoomCommand, SimRoomRequest } from './sim-room-protocol';
import { SimRoomHost } from './sim-room-host';
import type { SimRoomConfig } from './sim-room-protocol';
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

function handleCommand(command: SimRoomCommand): void {
  switch (command.kind) {
    case 'init': {
      void (async () => {
        try {
          const config = (workerData as { config: SimRoomConfig }).config;
          host ??= new SimRoomHost(config, new SimulationFactory(), post);
          await host.init(command.simSave, command.gameId, command.gameVersion);
        } catch (e) {
          post({ kind: 'init-failed', message: (e as Error)?.message ?? String(e) });
        }
      })();
      break;
    }
    case 'client-joined':
      host?.clientJoined(
        command.client.userId,
        command.client.username,
        command.client.code,
        command.client.roleId,
        command.stateServed,
      );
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

const pendingCommands: SimRoomCommand[] = [];
let ready = false;

parentPort!.on('message', (command: SimRoomCommand) => {
  if (ready) {
    handleCommand(command);
  } else {
    pendingCommands.push(command);
  }
});

void (async () => {
  TTLogger.register(new Logger('SimWorker'));
  await initHavok();
  const fetcher = new AssetFetcher();
  Loader.registerFileFetcher(url => fetcher.load(url));

  ready = true;
  for (const command of pendingCommands.splice(0)) {
    handleCommand(command);
  }
  post({ kind: 'ready' });
})();
