import { cardPose } from '../card-orientation';
import { Capability } from '@tt/rules';
import type { UnknownActorState } from '@tt/states';
import { can } from '../actor-rules';
import { sceneContext } from '../scene-context';
import { ServerActorBuilder } from '../serverActorBuilder';
import type { Deck } from '../actors/deck';
import type { ServerBase } from '../actors/serverBase';

interface ReservationBatch {
  slots: (true | symbol)[];
  pending: number;
}
export interface ReservedSlot {
  batch: ReservationBatch;
  token: symbol;
}

// Retain original positions until overlapping builds settle. Imported items can
// share GUIDs, so identify reservations by slot rather than item identity.
const reservations = new WeakMap<ServerBase, ReservationBatch>();

export function hasPendingDraws(actor: ServerBase): boolean {
  return reservations.has(actor);
}

function reservationBatch(actor: ServerBase, size: number): ReservationBatch {
  let batch = reservations.get(actor);
  if (!batch) {
    batch = { slots: Array<true>(size).fill(true), pending: 0 };
    reservations.set(actor, batch);
  }
  return batch;
}

export function reserveSlot(actor: ServerBase, size: number, fromEnd: boolean): ReservedSlot {
  const batch = reservationBatch(actor, size);
  const index = fromEnd ? batch.slots.lastIndexOf(true) : batch.slots.indexOf(true);
  const token = Symbol();
  batch.slots[index] = token;
  batch.pending++;
  return { batch, token };
}

// The card is still loading. Its position is reserved but cannot be drawn yet.
export function reserveReturn(actor: Deck, source: Deck, atEnd: boolean): ReservedSlot {
  const batch = reservationBatch(actor, actor.size);
  // An external draw can outlive every draw on the destination.
  if (actor !== source) batch.pending++;
  const token = Symbol();
  if (atEnd) batch.slots.push(token);
  else batch.slots.unshift(token);
  return { batch, token };
}

export async function spawnDrawnItem(
  actor: ServerBase,
  childState: UnknownActorState,
  clientId: string,
  pickHeight: number,
  onBuildFailure?: () => void,
  dragId?: string,
): Promise<ServerBase | null> {
  const child = structuredClone(childState);
  const scene = actor.scene;
  child.guid = scene.getUniqueGUID(child.guid);
  // A player draws a movable item even when its container is locked.
  child.locked = false;
  const transformation = structuredClone(actor.transformation);
  transformation.position[1] += 1;
  const returnScale = actor.hasCardFaces && 'returnScale' in child ? child.returnScale : undefined;
  child.transformation = cardPose(transformation, returnScale);
  const mixedContents = can(actor, Capability.MixedContents);
  let spawned: ServerBase | null;
  try {
    spawned = await sceneContext.run(scene, () => ServerActorBuilder.build(child));
  } catch (error) {
    onBuildFailure?.();
    throw error;
  } finally {
    scene.releaseGUID(child.guid);
  }
  if (!spawned) onBuildFailure?.();
  else {
    if (dragId === undefined) spawned.pick(clientId, pickHeight);
    else spawned.pick(clientId, pickHeight, undefined, dragId);
    // Every item in a mixed draw shares the same source, regardless of build order.
    if (mixedContents) spawned.bagDraw = { guid: actor.guid };
  }
  return spawned;
}

export function addReturnSlots(actor: ServerBase, count: number, atEnd: boolean): void {
  const batch = reservations.get(actor);
  if (!batch) return;
  const slots = Array<true>(count).fill(true);
  if (atEnd) batch.slots.push(...slots);
  else batch.slots.unshift(...slots);
}

// A failed draw can return the whole deck at one reserved position.
// Tokens keep the other reservations stable as that position expands.
export function restoreSlot(slot: ReservedSlot, count = 1): number {
  const slots = slot.batch.slots;
  const index = slots.indexOf(slot.token);
  slots.splice(index, 1, ...Array<true>(count).fill(true));
  return slots.slice(0, index).filter(value => value === true).length;
}

export function releaseSlot(actor: ServerBase, slot: ReservedSlot): void {
  if (--slot.batch.pending === 0) reservations.delete(actor);
}
