import { Logger } from '@nestjs/common';

import type { ClientActionMsg } from '@tt/actions';

import type { SimRoomClientData, SimRoomCommand, SimRoomRequest } from './sim-room-protocol';
import type { SimRoomHandle } from './sim-room-handle';
import type { SimWorkerConnection } from './sim-worker-connection';

/**
 * Main-thread bridge to a {@link SimRoomHost} running inside a worker thread.
 * Commands are posted verbatim; requests arrive on the worker's message
 * channel. `init` resolves when the host finished building the simulation.
 */
export class WorkerSimRoomHandle implements SimRoomHandle {
  static readonly logger = new Logger('WorkerSimRoomHandle');

  onRequest: ((request: SimRoomRequest) => void) | undefined;

  private initPromise: Promise<void> | undefined;
  private closed = false;
  private failure: Error | undefined;
  private resolveInit: (() => void) | undefined;
  private rejectInit: ((error: Error) => void) | undefined;

  constructor(private readonly worker: SimWorkerConnection) {
    worker.on('message', payload => {
      if (this.closed) return;
      if (payload instanceof Error) return; // error payloads belong to the error listener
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

  init(command: Extract<SimRoomCommand, { kind: 'init' }>): Promise<void> {
    if (this.failure) return Promise.reject(this.failure);
    if (this.closed) return Promise.reject(new Error('Sim worker is disposed'));
    this.initPromise ??= new Promise<void>((resolve, reject) => {
      this.resolveInit = resolve;
      this.rejectInit = reject;
      this.postMessage(command);
    });
    return this.initPromise;
  }

  clientJoined(client: SimRoomClientData, stateServed?: boolean): void {
    this.postMessage({ kind: 'client-joined', client, stateServed });
  }

  clientLeft(code: string): void {
    this.postMessage({ kind: 'client-left', code });
  }

  clientMessage(code: string, actions: ClientActionMsg[]): void {
    this.postMessage({ kind: 'client-message', code, actions });
  }

  progressSaved(success: boolean): void {
    this.postMessage({ kind: 'progress-saved', success });
  }

  closeRoom(): void {
    this.postMessage({ kind: 'close-room' });
  }

  resumeRoom(): void {
    this.postMessage({ kind: 'resume-room' });
  }

  finalizeClose(): void {
    this.postMessage({ kind: 'finalize-close' });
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
    WorkerSimRoomHandle.logger.error(`Sim worker failed: ${error.message}`);
    this.onRequest?.({ kind: 'host-failed', message: error.message });
    this.dispose();
  }

  private postMessage(command: SimRoomCommand): void {
    // A stale empty-room timeout may fire after dispose; never post to a dead worker.
    if (this.closed) return;
    try {
      this.worker.postMessage(command);
    } catch (error) {
      this.fail(error instanceof Error ? error : new Error(String(error)));
    }
  }
}
