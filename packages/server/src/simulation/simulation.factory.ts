import { Injectable } from '@nestjs/common';
import { ActorType, type SimulationStateSave, type UnknownActorState } from '@tt/states';
import { sceneContext } from './scene-context';
import { Simulation } from './simulation';

// Bags keep nested templates unloaded, but snapshots still traverse them to hide faces.
function hasValidContents(actor: UnknownActorState): boolean {
  if (!actor || typeof actor !== 'object') return false;
  if (actor.type === ActorType.BAG) {
    return Array.isArray(actor.containedObjects) && actor.containedObjects.every(hasValidContents);
  }
  if (actor.type === ActorType.DECK) {
    return Array.isArray(actor.cards) && actor.cards.every(card => card?.type === ActorType.CARD);
  }
  return true;
}

@Injectable()
export class SimulationFactory {
  async create(
    stateSave: SimulationStateSave,
    onModelLoaded?: () => void,
    onSucceed?: (actorState: UnknownActorState) => void,
    onFailed?: (actorState: UnknownActorState) => void,
  ): Promise<Simulation> {
    const sim = new Simulation(stateSave);
    sim.logger.log('Simulation instance created');

    sim.initPhysics(stateSave?.gravity);

    if (stateSave.table) {
      try {
        const table = stateSave.table;
        await sceneContext.run(sim.scene, () => Simulation.tableFromState(table));
      } catch (e) {
        sim.logger.error(`Failed to load table: ${String(e)}`);
      }
    }

    const saved = stateSave.actorStates ?? [];
    // Reserve all original identities before assigning replacements so a
    // generated GUID cannot displace a later actor or a failed load.
    const reserved = new Set(saved.map(actor => actor.guid));
    for (const guid of reserved) sim.scene.reserveGUID(guid);
    try {
      const claimed = new Set<string>();
      const actorStates = saved.map(actor => {
        if (!claimed.has(actor.guid)) {
          claimed.add(actor.guid);
          return actor;
        }
        const guid = sim.scene.getUniqueGUID();
        reserved.add(guid);
        return { ...actor, guid };
      });
      await Promise.all(
        actorStates.map(async actorState => {
          try {
            const loaded =
              hasValidContents(actorState) &&
              ((await sceneContext.run(sim.scene, () => Simulation.actorFromState(actorState, actorState.guid))) ??
                (actorState.type === ActorType.DECK && actorState.cards.length === 0));
            if (loaded) onSucceed?.(actorState);
            else onFailed?.(actorState);
            onModelLoaded?.();
          } catch (e) {
            onFailed?.(actorState);
            sim.logger.error(`Failed to load actor ${actorState.guid}: ${String(e)}`);
          }
        }),
      );
    } finally {
      for (const guid of reserved) sim.scene.releaseGUID(guid);
    }

    return sim;
  }
}
