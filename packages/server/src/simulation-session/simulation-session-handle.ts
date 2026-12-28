import type {
  SimulationSessionAction,
  SimulationSessionInit,
  SimulationSessionRequest,
} from './simulation-session-protocol';

export interface SimulationSessionHandle {
  onRequest: ((request: SimulationSessionRequest) => void) | undefined;
  init(command: SimulationSessionInit): Promise<void>;
  dispatch(command: SimulationSessionAction): void;
  dispose(): void;
}
