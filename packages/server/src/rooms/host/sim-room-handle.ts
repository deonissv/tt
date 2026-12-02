import type { ClientActionMsg } from '@tt/actions';

import type { SimRoomClientData, SimRoomCommand, SimRoomRequest } from './sim-room-protocol';

/**
 * Main-thread handle to one running sim-room host (in-process or inside a
 * worker thread). Commands in, requests out — the transport layer owns when
 * and where the requests are executed.
 */
export interface SimRoomHandle {
  /** Requests emitted by the host; set before any command is sent. */
  onRequest: ((request: SimRoomRequest) => void) | undefined;

  init(command: Extract<SimRoomCommand, { kind: 'init' }>): Promise<void>;
  clientJoined(client: SimRoomClientData, stateServed?: boolean): void;
  clientLeft(code: string): void;
  clientMessage(code: string, actions: ClientActionMsg[]): void;
  /** Acknowledges the single in-flight progress save. */
  progressSaved(success: boolean): void;
  closeRoom(): void;
  resumeRoom(): void;
  /** Completes shutdown after the room persisted the final save. */
  finalizeClose(): void;
  /** Releases the underlying execution resource (e.g. terminates the worker). */
  dispose(): void;
}
