import type { SimRoomCommand, SimRoomRequest } from './sim-room-protocol';

/**
 * The slice of `worker_threads.Worker` the bridge uses. Structural so tests
 * can drive the bridge over a MessagePort pair without spawning a thread.
 */
export interface SimWorkerConnection {
  postMessage(data: SimRoomCommand): void;
  on(event: 'message' | 'error' | 'exit', listener: (payload: SimRoomRequest | Error) => void): unknown;
  terminate(): Promise<unknown>;
}
