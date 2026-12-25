import { Logger } from '@nestjs/common';

import type {
  SimulationSessionAction,
  SimulationSessionCommand,
  SimulationSessionInit,
  SimulationSessionRequest,
} from './simulation-session-protocol';
import type { SimulationSessionHandle } from './simulation-session-handle';
import type { SimulationWorkerConnection } from './simulation-worker-connection';

export class WorkerSimulationSessionHandle implements SimulationSessionHandle {
  static readonly logger = new Logger('WorkerSimulationSessionHandle');

  onRequest: ((request: SimulationSessionRequest) => void) | undefined;

  private initPromise: Promise<void> | undefined;
  private closed = false;
  private failure: Error | undefined;
  private resolveInit: (() => void) | undefined;
  private rejectInit: ((error: Error) => void) | undefined;

  constructor(private readonly worker: SimulationWorkerConnection) {
    worker.on('message', payload => {
      if (this.closed) return;
      if (payload instanceof Error) return;
      if (payload.kind === 'initialized') {
        this.resolveInit?.();
      } else if (payload.kind === 'init-failed') {
        this.fail(new Error(`Sim worker failed to initialize room: ${payload.message}`));
      } else {
        this.onRequest?.(payload);
      }
    });
    worker.on('error', payload => {
      const error = payload instanceof Error ? payload : new Error('Unknown sim worker error');
      this.fail(error);
    });
    worker.on('exit', () => {
      this.fail(new Error('Sim worker exited unexpectedly'));
    });
  }

  init(command: SimulationSessionInit): Promise<void> {
    if (this.failure) return Promise.reject(this.failure);
    if (this.closed) return Promise.reject(new Error('Sim worker is disposed'));
    this.initPromise ??= new Promise<void>((resolve, reject) => {
      this.resolveInit = resolve;
      this.rejectInit = reject;
      this.postMessage(command);
    });
    return this.initPromise;
  }

  dispatch(command: SimulationSessionAction): void {
    this.postMessage(command);
  }

  dispose(): void {
    if (this.closed) return;
    this.closed = true;
    this.rejectInit?.(new Error('Sim worker disposed before initialization completed'));
    void this.worker.terminate();
  }

  private fail(error: Error): void {
    if (this.closed) return;
    this.failure = error;
    this.rejectInit?.(error);
    WorkerSimulationSessionHandle.logger.error(`Sim worker failed: ${error.message}`);
    this.onRequest?.({ kind: 'host-failed', message: error.message });
    this.dispose();
  }

  private postMessage(command: SimulationSessionCommand): void {
    if (this.closed) return;
    try {
      this.worker.postMessage(command);
    } catch (error) {
      this.fail(error instanceof Error ? error : new Error(String(error)));
    }
  }
}
