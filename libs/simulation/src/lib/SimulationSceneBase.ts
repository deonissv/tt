import { Scene } from '@babylonjs/core/scene';
import { SharedBase } from '@tt/actors';
import { isReusableGuid, UUIDv4 } from '@tt/utils';

import { ActorChangeJournal } from './change-journal';

const GET_GUID_ATTEMPTS = 1000000;
export class SimulationSceneBase extends Scene {
  // Several players can still address the same deck through separate draws.
  private readonly reservedGUIDs = new Map<string, number>();

  readonly journal = new ActorChangeJournal();

  private getUsedGUIDs(): Set<string> {
    return new Set([...this.actors.map(actor => actor.guid), ...this.reservedGUIDs.keys()]);
  }

  reserveGUID(guid: string): void {
    this.reservedGUIDs.set(guid, (this.reservedGUIDs.get(guid) ?? 0) + 1);
  }

  releaseGUID(guid: string): void {
    const count = this.reservedGUIDs.get(guid);
    if (count && count > 1) this.reservedGUIDs.set(guid, count - 1);
    else this.reservedGUIDs.delete(guid);
  }

  getUniqueGUID(preferredGUID?: string): string {
    const guids = this.getUsedGUIDs();
    if (isReusableGuid(preferredGUID) && !guids.has(preferredGUID)) {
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
