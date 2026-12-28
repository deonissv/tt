import type { SimulationSessionCommand, SimulationSessionRequest } from './simulation-session-protocol';

export interface SimulationWorkerConnection {
  postMessage(data: SimulationSessionCommand): void;
  on(event: 'message' | 'error' | 'exit', listener: (payload: SimulationSessionRequest | Error) => void): unknown;
  terminate(): Promise<unknown>;
}
