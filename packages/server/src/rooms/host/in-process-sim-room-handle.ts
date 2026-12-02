import type { ClientActionMsg } from '@tt/actions';

import type { SimulationFactory } from '../../simulation/simulation.factory';
import { SimRoomHost } from './sim-room-host';
import type { SimRoomClientData, SimRoomCommand, SimRoomRequest } from './sim-room-protocol';
import type { SimRoomHandle } from './sim-room-handle';

/**
 * Runs the {@link SimRoomHost} directly on the calling thread. Used under
 * tests and as the fallback when a worker entry is unavailable.
 */
export class InProcessSimRoomHandle implements SimRoomHandle {
  readonly host: SimRoomHost;
  onRequest: ((request: SimRoomRequest) => void) | undefined;

  constructor(config: SimRoomHost['config'], simulationFactory: SimulationFactory) {
    this.host = new SimRoomHost(config, simulationFactory, request => this.onRequest?.(request));
  }

  init(command: Extract<SimRoomCommand, { kind: 'init' }>): Promise<void> {
    return this.host.init(command.simSave, command.gameId, command.gameVersion);
  }

  clientJoined(client: SimRoomClientData, stateServed?: boolean): void {
    this.host.clientJoined(client.userId, client.username, client.code, client.roleId, stateServed);
  }

  clientLeft(code: string): void {
    this.host.clientLeft(code);
  }

  clientMessage(code: string, actions: ClientActionMsg[]): void {
    this.host.clientMessage(code, actions);
  }

  progressSaved(success: boolean): void {
    this.host.progressSaved(success);
  }

  closeRoom(): void {
    this.host.closeRoom();
  }

  resumeRoom(): void {
    this.host.resumeRoom();
  }

  finalizeClose(): void {
    this.host.finalizeClose();
  }

  dispose(): void {
    this.host.dispose();
    if (this.host.simulation && !this.host.simulation.scene.isDisposed) {
      this.host.simulation.dispose();
    }
  }
}
