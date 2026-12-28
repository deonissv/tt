import { parentPort, workerData } from 'node:worker_threads';

import { Logger } from '@nestjs/common';
import { Loader } from '@tt/loader';
import { Logger as TTLogger } from '@tt/logger';

import type {
  SimulationSessionCommand,
  SimulationSessionConfig,
  SimulationSessionRequest,
} from './simulation-session-protocol';
import { SimulationSession } from './simulation-session';
import { SimulationFactory } from '../simulation/simulation.factory';
import { AssetFetcher } from '../file-loader/asset-fetcher';
import { initHavok } from '../utils';

async function bootstrap(): Promise<void> {
  const port = parentPort;
  if (port === null) throw new Error('Simulation worker must run in a worker thread');

  const post = (request: SimulationSessionRequest) => port.postMessage(request);
  const pending: SimulationSessionCommand[] = [];
  const enqueue = (command: SimulationSessionCommand) => pending.push(command);
  port.on('message', enqueue);

  TTLogger.register(new Logger('SimulationWorker'));
  await initHavok();
  const fetcher = new AssetFetcher();
  Loader.registerFileFetcher(url => fetcher.load(url));

  const { config } = workerData as { config: SimulationSessionConfig };
  const session = new SimulationSession(config, new SimulationFactory(), post);
  function handleCommand(command: SimulationSessionCommand): void {
    if (command.kind === 'init') {
      void session.init(command).catch(error => {
        post({ kind: 'init-failed', message: (error as Error)?.message ?? String(error) });
      });
    } else {
      session.dispatch(command);
    }
  }

  port.off('message', enqueue);
  port.on('message', handleCommand);
  for (const command of pending) handleCommand(command);
  post({ kind: 'ready' });
}

void bootstrap();
