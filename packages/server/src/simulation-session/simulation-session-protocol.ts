import type { ClientActionMsg, DownloadProgressPld, MSG } from '@tt/actions';
import type { SimulationStateSave, SimulationStateUpdate } from '@tt/states';

export interface SimulationSessionConfig {
  roomId: number;
  code: string;
  authorId: number;
  savingDelay: number;
  stateTickDelay: number;
}

export interface SimulationSessionClientData {
  userId: number;
  username: string;
  code: string;
  roleId: number;
}

export interface SimulationSessionInit {
  kind: 'init';
  simSave?: SimulationStateSave;
  gameId?: number;
  gameVersion?: number;
}

export type SimulationSessionCommand = SimulationSessionInit | SimulationSessionAction;

export type SimulationSessionAction =
  | { kind: 'client-joined'; joinId: number; client: SimulationSessionClientData }
  | { kind: 'client-left'; joinId: number }
  | { kind: 'client-message'; joinId: number; actions: ClientActionMsg[] }
  | { kind: 'close-room' }
  | { kind: 'resume-room' }
  | { kind: 'finalize-close' }
  | { kind: 'progress-saved'; success: boolean };

export type SimulationSessionRequest =
  | { kind: 'ready' }
  | { kind: 'initialized' }
  | { kind: 'init-failed'; message: string }
  | { kind: 'host-failed'; message: string }
  | { kind: 'close-failed'; message: string }
  | { kind: 'state'; throughJoinId: number; state: SimulationStateSave; progress: DownloadProgressPld }
  | { kind: 'broadcast'; msgs: MSG }
  | { kind: 'send-to'; joinId: number; msgs: MSG }
  | SimulationSaveRequest
  | { kind: 'close-room' };

export type SimulationSaveRequest =
  | { kind: 'save-progress-update'; update: SimulationStateUpdate }
  | { kind: 'save-checkpoint'; save: SimulationStateSave }
  | { kind: 'save-game-load'; gameId: number; gameVersion: number }
  | { kind: 'save-final-state'; save: SimulationStateSave };
