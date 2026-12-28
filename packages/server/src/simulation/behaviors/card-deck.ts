import { cardPose } from '../card-orientation';
import { Quaternion, Ray, Vector3, type Mesh } from '@babylonjs/core';
import { Capability } from '@tt/rules';
import { ActorType, type CardState, type DeckState } from '@tt/states';
import { can } from '../actor-rules';
import { Card, getFaceAspectRatio } from '../actors/card';
import { Deck } from '../actors/deck';
import { ServerBase } from '../actors/serverBase';
import { addReturnSlots, hasPendingDraws, restoreSlot, type ReservedSlot } from './container';

export function transferredRotation(source: ServerBase, replacement: ServerBase, rotation: Quaternion): Quaternion {
  // Match cardPose's local half-turn when a handoff overrides the saved pose.
  if (source.scaling.y * replacement.scaling.y < 0) return rotation.multiply(new Quaternion(0, 0, 1, 0));
  return rotation.clone();
}

export function transferRotation(source: Card | Deck, replacement: ServerBase): void {
  replacement.__targetRotation = source.__targetRotation
    ? transferredRotation(source, replacement, source.__targetRotation)
    : null;
  replacement.flipped = source.flipped;
  replacement.continueHoverFrom(source);
}

function cloneModel(source: Card | Deck, guid: string, cardCount: number): Mesh {
  const model = source.model.clone(`${guid}: model`, null, true, false);
  model.parent = null;
  model.scaling.y = cardCount;
  return model;
}

const bottomOf = (actor: ServerBase) => actor.model.getBoundingInfo().boundingBox.minimumWorld.y;

// The mesh grows around its center. Keep its bottom at the original support
// height before the next physics step, including flipped and scaled decks.
function restOn(deck: Deck, supportY: number): void {
  deck.model.computeWorldMatrix(true);
  deck.position.y += supportY - bottomOf(deck);
}

/** A deck ceases to exist when it has fewer than two cards. Bags stay containers. */
export async function normalizeDeck(deck: Deck): Promise<Card | Deck | null> {
  if (deck.isDisposed()) return null;
  if (hasPendingDraws(deck)) return deck;
  const state = deck.toState();
  if (state.cards.length > 1) return deck;
  let remainder: Card | null = null;
  if (state.cards.length === 1) {
    const faceAspectRatio = await getFaceAspectRatio(state.cards[0]);
    // Draws can change the remainder while its face metadata is loading.
    if (deck.isDisposed()) return null;
    if (hasPendingDraws(deck)) return deck;
    if (deck.toState().cards !== state.cards) return await normalizeDeck(deck);
    const scene = deck.scene;
    const guid = scene.getUniqueGUID(state.cards[0].guid);
    try {
      remainder = new Card(
        {
          ...structuredClone(state.cards[0]),
          faceAspectRatio,
          guid,
          locked: deck.__state.locked,
          sleeping: false,
          transformation: cardPose(deck.transformation, state.cards[0].returnScale),
        },
        cloneModel(deck, guid, 1),
      );
      if (deck.picked !== null) {
        remainder.pick(deck.picked, deck.pickHeight, deck.guid, deck.dragId);
        remainder.holdOwner = deck.holdOwner;
        remainder.bagDraw = deck.bagDraw;
        remainder.__targetPosition = deck.__targetPosition?.clone() ?? null;
      }
      transferRotation(deck, remainder);
    } finally {
      scene.releaseGUID(guid);
    }
  }
  deck.dispose();
  return remainder;
}

export function dropActor(actor: ServerBase, expectedTarget?: ServerBase | null, returnSlot?: ReservedSlot): void {
  // A batched drag can reach the destination before Havok lifts the source.
  const drop = actor.__targetPosition;
  let pendingHeight: number | undefined;
  if (drop && can(actor, Capability.DeckMerge) && (drop.x !== actor.position.x || drop.y !== actor.position.z)) {
    pendingHeight = actor.heldHeight;
    actor.position.x = drop.x;
    actor.position.z = drop.y;
  }
  actor.release();
  returnCards(actor, pendingHeight, expectedTarget, drop !== null, returnSlot);
}

export function retryDeckDrop(deck: Deck): void {
  if (!deck.deferredDrop || hasPendingDraws(deck)) return;
  const { target, height } = deck.deferredDrop;
  if (deck.size && deck.picked === null) returnCards(deck, height, target, true);
  deck.deferredDrop = undefined;
}

function dropSurface(
  scene: ServerBase['scene'],
  position: Vector3,
  sourceTop: number,
  pendingHeight?: number,
  source?: ServerBase,
) {
  let clearance = 0;
  const ray = new Ray(new Vector3(position.x, sourceTop + 0.01, position.z), Vector3.Down());
  // Select the nearest surface before checking eligibility. Held and locked
  // actors block drops onto cards underneath them.
  const surfaces = scene.rootNodes
    .filter((actor): actor is ServerBase => actor instanceof ServerBase)
    .flatMap(actor => {
      if (actor === source || actor.isDisposed()) return [];
      actor.model.computeWorldMatrix(true);
      // A card drawn after release can intersect the upper half of the remainder.
      // It is above the original drop, not a new support underneath it.
      if (
        source instanceof Deck &&
        source.deferredDrop &&
        actor.model.getBoundingInfo().boundingBox.minimumWorld.y > position.y
      )
        return [];
      const top = actor.model.getBoundingInfo().boundingBox.maximumWorld.y;
      if (pendingHeight !== undefined) ray.origin.y = Math.max(sourceTop, top) + 0.01;
      const hit = ray.intersectsMesh(actor.model);
      const height = hit.hit ? ray.origin.y - hit.distance : null;
      // A batched drag can move sideways before physics lifts the source.
      // Its edges can intersect a support even when the center ray misses.
      // Only then use the box top: a table's rim is higher than its felt.
      if (pendingHeight !== undefined && source && actor.model.intersectsMesh(source.model, true)) {
        const bottom = source.model.getBoundingInfo().boundingBox.minimumWorld.y;
        clearance = Math.max(clearance, (height ?? top) - bottom);
      }
      return height === null ? [] : [{ actor, height }];
    });
  surfaces.sort((a, b) => b.height - a.height || a.actor.guid.localeCompare(b.actor.guid));
  const support = surfaces.find(surface => surface.height <= position.y);
  const surfaceY = Math.max(0, support?.height ?? 0);
  const lift = pendingHeight === undefined ? 0 : Math.max(0, surfaceY + pendingHeight - position.y);
  const target = surfaces.find(
    ({ actor }) =>
      pendingHeight === undefined || actor.model.getBoundingInfo().boundingBox.minimumWorld.y <= sourceTop + lift,
  )?.actor;
  return { target, clearance };
}

export function pendingDropTarget(deck: Deck, x: number, z: number, drop: 'card' | 'deck'): ServerBase | null {
  const source = drop === 'deck' ? deck : undefined;
  const position = new Vector3(x, source ? source.position.y : deck.position.y + 1, z);
  const moved = x !== deck.position.x || z !== deck.position.z;
  const height = source && !moved ? undefined : deck.heldHeight;
  const top = source ? source.model.getBoundingInfo().boundingBox.maximumWorld.y : position.y;
  const { target } = dropSurface(deck.scene, position, top, height, source);
  if (target === deck) return deck;
  if (target?.picked !== null || !can(target, Capability.DeckMerge)) return null;
  return target;
}

/** Drop onto the nearest card/deck beneath the held object's center. */
export function returnCards(
  source: ServerBase,
  pendingHeight?: number,
  expectedTarget?: ServerBase | null,
  releasedDrag = false,
  returnSlot?: ReservedSlot,
): Deck | null {
  if (source.isDisposed() || !can(source, Capability.DeckMerge)) return null;
  source.model.computeWorldMatrix(true);
  const sourceTop = source.model.getBoundingInfo().boundingBox.maximumWorld.y;
  const { target, clearance } = dropSurface(source.scene, source.position, sourceTop, pendingHeight, source);
  if (
    (expectedTarget !== undefined && expectedTarget !== target) ||
    target?.picked !== null ||
    !can(target, Capability.DeckMerge) ||
    (hasPendingDraws(target) && !releasedDrag) ||
    (pendingHeight === undefined && source.position.y < target.position.y - 0.1)
  ) {
    if (clearance > 0) {
      source.position.y += clearance;
      source.model.computeWorldMatrix(true);
      // Release aimed the body at its old position, which would pull it back down.
      source.body.setTargetTransform(source.position, source.physicsRotation);
    }
    return null;
  }

  if (hasPendingDraws(source)) {
    if (releasedDrag && source instanceof Deck) source.deferredDrop = { target, height: pendingHeight };
    return null;
  }

  const cardsOf = (actor: ServerBase<CardState | DeckState>): CardState[] => {
    const state = actor.toState();
    return structuredClone(state.type === ActorType.DECK ? state.cards : [state]);
  };
  const incoming = cardsOf(source);
  for (const card of incoming) {
    if (source instanceof Card || !card.returnScale) card.returnScale = source.transformation.scale;
  }
  source.model.computeWorldMatrix(true);
  // Array order is bottom-to-top in local deck space. Preserve visible order
  // when the source and destination have opposite orientations.
  const faceUp = target.model.up.y > 0;
  if (source.model.up.y > 0 !== faceUp) incoming.reverse();
  const above = pendingHeight !== undefined || source.position.y > target.position.y;
  const cards = cardsOf(target);
  const atEnd = above === faceUp;
  let index = atEnd ? cards.length : 0;
  if (returnSlot) index = restoreSlot(returnSlot, incoming.length);
  cards.splice(index, 0, ...incoming);
  // Keep the destination alive until concurrent draws have settled.
  if (target instanceof Deck && hasPendingDraws(target)) {
    const supportY = bottomOf(target);
    if (!returnSlot) addReturnSlots(target, incoming.length, atEnd);
    target.replaceCards(cards);
    restOn(target, supportY);
    target._forceUpdate();
    target.model.computeWorldMatrix(true);
    source.dispose();
    return target;
  }
  const guid = source.scene.getUniqueGUID();
  try {
    const model = cloneModel(target, guid, cards.length);
    const { name, mass } = target;
    const { colorDiffuse, locked } = target.__state;
    const deck = new Deck(
      {
        name,
        mass,
        colorDiffuse,
        locked,
        type: ActorType.DECK,
        guid,
        cards,
        transformation: target.transformation,
      },
      model,
    );
    transferRotation(target, deck);
    restOn(deck, bottomOf(target));
    deck.model.computeWorldMatrix(true);
    source.dispose();
    target.dispose();
    return deck;
  } finally {
    source.scene.releaseGUID(guid);
  }
}
