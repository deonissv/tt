import type { ClientActionMsg, DownloadProgressPld, MSG } from '@tt/actions';
import type { SimulationStateSave, SimulationStateUpdate } from '@tt/states';

/**
 * Serializable room configuration: the prisma Room fields the sim loop needs.
 * This is the only room identity that crosses the thread boundary.
 */
export interface SimRoomConfig {
  roomId: number;
  code: string;
  authorId: number;
  savingDelay: number;
  stateTickDelay: number;
}

/** Serializable per-client identity the host needs to run the room loop. */
export interface SimRoomClientData {
  userId: number;
  username: string;
  code: string;
  roleId: number;
}

/**
 * Main thread → host commands (constraint C7: everything survives
 * `structuredClone`, no sockets, bodies, or callbacks).
 */
export type SimRoomCommand =
  | { kind: 'init'; simSave?: SimulationStateSave; gameId?: number; gameVersion?: number }
  | { kind: 'client-joined'; client: SimRoomClientData; stateServed?: boolean }
  | { kind: 'client-left'; code: string }
  | { kind: 'client-message'; code: string; actions: ClientActionMsg[] }
  | { kind: 'close-room' }
  | { kind: 'resume-room' }
  | { kind: 'finalize-close' }
  | { kind: 'progress-saved'; success: boolean };

/**
 * Host → main thread requests. `state` payloads are raw sim saves — the main
 * thread owns URL patching and message framing.
 */
export type SimRoomRequest =
  | { kind: 'ready' }
  | { kind: 'initialized' }
  | { kind: 'init-failed'; message: string }
  | { kind: 'host-failed'; message: string }
  | { kind: 'close-failed'; message: string }
  | { kind: 'state'; target: string | null; state: SimulationStateSave; progress: DownloadProgressPld }
  | { kind: 'broadcast'; msgs: MSG }
  | { kind: 'send-to'; code: string; msgs: MSG }
  | { kind: 'save-progress-update'; update: SimulationStateUpdate }
  | { kind: 'save-game-load'; gameId: number; gameVersion: number }
  | { kind: 'save-final-state'; save: SimulationStateSave }
  | { kind: 'close-room' };
