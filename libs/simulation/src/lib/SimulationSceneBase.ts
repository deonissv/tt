import { Scene } from '@babylonjs/core/scene';
import { SharedBase } from '@tt/actors';
import { UUIDv4 } from '@tt/utils';

import { ActorChangeJournal } from './change-journal';

const GET_GUID_ATTEMPTS = 1000000;
export class SimulationSceneBase extends Scene {
  private readonly reservedGUIDs = new Set<string>();

  /** Container-level change tracking; behavior functions mark written GUIDs. */
  readonly journal = new ActorChangeJournal();

  private getUsedGUIDs(): Set<string> {
    return new Set([...this.actors.map(actor => actor.guid), ...this.reservedGUIDs]);
  }

  /** Keep an existing save identity unavailable to newly spawned actors. */
  reserveGUID(guid: string): void {
    this.reservedGUIDs.add(guid);
  }

  releaseGUID(guid: string): void {
    this.reservedGUIDs.delete(guid);
  }

  getUniqueGUID(preferredGUID?: string): string {
    const guids = this.getUsedGUIDs();
    if (preferredGUID !== undefined && !guids.has(preferredGUID)) {
      this.reserveGUID(preferredGUID);
      return preferredGUID;
    }
    if (guids.size > 999999) {
      throw new Error('Cant generate guid: Too many actors');
    }

    for (let i = 0; i < GET_GUID_ATTEMPTS; i++) {
      const candidate = UUIDv4().slice(0, 6);
      if (!guids.has(candidate)) {
        this.reserveGUID(candidate);
        return candidate;
      }
    }
    throw new Error('Cant generate guid: Too many attempts');
  }

  get actors() {
    return this.rootNodes.reduce((acc, node) => {
      const actorCandidate = node as SharedBase;
      if (actorCandidate && actorCandidate instanceof SharedBase && !actorCandidate.guid.startsWith('#')) {
        acc.push(actorCandidate);
      }
      return acc;
    }, [] as SharedBase[]);
  }
}
