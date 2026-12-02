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
  private resolveInit!: () => void;
  private rejectInit!: (error: Error) => void;

  constructor(private readonly worker: SimWorkerConnection) {
    worker.on('message', payload => {
      if (payload instanceof Error) return; // error payloads belong to the error listener
      if (payload.kind === 'initialized') {
        this.resolveInit();
      } else if (payload.kind === 'init-failed') {
        this.rejectInit(new Error(`Sim worker failed to initialize room: ${payload.message}`));
      } else {
        this.onRequest?.(payload);
      }
    });
    worker.on('error', payload => {
      const error = payload instanceof Error ? payload : new Error('Unknown sim worker error');
      this.rejectInit(error);
      WorkerSimRoomHandle.logger.error(`Sim worker error: ${error.message}`);
    });
    worker.on('exit', () => {
      this.rejectInit(new Error('Sim worker exited before the room was initialized'));
      if (!this.closed) {
        WorkerSimRoomHandle.logger.error('Sim worker exited unexpectedly while the room was running');
      }
    });
  }

  init(command: Extract<SimRoomCommand, { kind: 'init' }>): Promise<void> {
    this.initPromise ??= new Promise<void>((resolve, reject) => {
      this.resolveInit = resolve;
      this.rejectInit = reject;
      this.worker.postMessage(command);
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

  closeRoom(): void {
    this.postMessage({ kind: 'close-room' });
  }

  finalizeClose(): void {
    this.worker.postMessage({ kind: 'finalize-close' });
  }

  dispose(): void {
    this.closed = true;
    void this.worker.terminate();
  }

  private postMessage(command: SimRoomCommand): void {
    // A stale empty-room timeout may fire after dispose; never post to a dead worker.
    if (this.closed) return;
    this.worker.postMessage(command);
  }
}
