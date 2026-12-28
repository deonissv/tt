import { ActorType, type CardState, type DeckState, type DieBaseState, type UnknownActorState } from '@tt/states';
import type { Tuple } from '@tt/utils';

export enum Capability {
  Pickable = 'PICKABLE',
  Flippable = 'FLIPPABLE',
  Rotatable = 'ROTATABLE',
  Rollable = 'ROLLABLE',
  Container = 'CONTAINER',
  DeckMerge = 'DECK_MERGE',
  Shuffleable = 'SHUFFLEABLE',
  /** Made of playing cards: the side that is up decides what players see and draw. */
  CardFaces = 'CARD_FACES',
  /** While it lies face down, only the player holding it sees its face. */
  HeldReveal = 'HELD_REVEAL',
  /** Drawing from it while it is held passes the hold on to the drawn item. */
  HoldHandoff = 'HOLD_HANDOFF',
  /** Holds any kind of item, including ones that can be drawn from in turn. */
  MixedContents = 'MIXED_CONTENTS',
}

export interface PlayerCtx {
  code: string;
}

const STANDARD = new Set([Capability.Pickable, Capability.Flippable, Capability.Rotatable]);
const DIE = new Set([...STANDARD, Capability.Rollable]);

// Locking only pins an object in place. Tabletop Simulator still lets players
// draw from a locked deck or bag (the drawn item itself is not locked), so
// drawing stays available while every movement capability stays blocked.
// A locked card also still has a face to hide.
const KEPT_WHILE_LOCKED: ReadonlySet<Capability> = new Set([
  Capability.Container,
  Capability.CardFaces,
  Capability.HeldReveal,
  Capability.HoldHandoff,
  Capability.MixedContents,
]);

/**
 * Actor-type extension checklist: add the ActorType entry, state schema,
 * persisted-state parser validators, this capability row, server binding
 * factory, and client view factory. Behavior routing remains capability-based
 * and never needs an actor class.
 */
export const BASE_CAPABILITIES: Record<ActorType, ReadonlySet<Capability>> = {
  [ActorType.ACTOR]: STANDARD,
  [ActorType.BAG]: new Set([...STANDARD, Capability.Container, Capability.Shuffleable, Capability.MixedContents]),
  [ActorType.CARD]: new Set([...STANDARD, Capability.DeckMerge, Capability.CardFaces, Capability.HeldReveal]),
  [ActorType.DECK]: new Set([
    ...STANDARD,
    Capability.DeckMerge,
    Capability.CardFaces,
    Capability.Container,
    Capability.Shuffleable,
    Capability.HoldHandoff,
  ]),
  [ActorType.TILE]: STANDARD,
  [ActorType.DIE6ROUND]: DIE,
  [ActorType.DIE4]: DIE,
  [ActorType.DIE6]: DIE,
  [ActorType.DIE8]: DIE,
  [ActorType.DIE10]: DIE,
  [ActorType.DIE12]: DIE,
  [ActorType.DIE20]: DIE,
  [ActorType.TILE_STACK]: new Set([...STANDARD, Capability.Container]),
  [ActorType.PAWN_TOKEN]: STANDARD,
};

export function containerSize(state: UnknownActorState): number | null {
  switch (state.type) {
    case ActorType.BAG:
      return state.containedObjects.length;
    case ActorType.DECK:
      return state.cards.length;
    case ActorType.TILE_STACK:
      return state.size;
    default:
      return null;
  }
}

export function isContainerEmpty(state: UnknownActorState): boolean {
  const size = containerSize(state);
  return size === null || size < (state.type === ActorType.TILE_STACK ? 2 : 1);
}

export function can(
  state: UnknownActorState,
  capability: Capability.CardFaces,
  _ctx?: PlayerCtx,
): state is CardState | DeckState;
export function can(state: UnknownActorState, capability: Capability.HeldReveal, _ctx?: PlayerCtx): state is CardState;
export function can(state: UnknownActorState, capability: Capability, _ctx?: PlayerCtx): boolean;
export function can(state: UnknownActorState, capability: Capability, _ctx?: PlayerCtx): boolean {
  if (!BASE_CAPABILITIES[state.type]?.has(capability)) return false;
  if (state.locked && !KEPT_WHILE_LOCKED.has(capability)) return false;
  if (capability === Capability.Container && isContainerEmpty(state)) return false;

  if (capability === Capability.Shuffleable) {
    const size = containerSize(state);
    return size !== null && size > 1;
  }

  return true;
}

export function dieValue(state: DieBaseState, rotation: Tuple<number, 3>): number | null {
  return state.rotationValues.reduce(
    (closest, row) => {
      const dx = rotation[0] - row.rotation[0];
      const dy = rotation[1] - row.rotation[1];
      const dz = rotation[2] - row.rotation[2];
      const distance = dx * dx + dy * dy + dz * dz;
      return distance < closest.distance ? { value: row.value, distance } : closest;
    },
    { value: null as number | null, distance: Infinity },
  ).value;
}
