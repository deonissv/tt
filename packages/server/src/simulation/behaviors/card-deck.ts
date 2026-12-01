import { Axis, Vector3 } from '@babylonjs/core';
import { ActorType, type CardState, type DeckState, type Transformation } from '@tt/states';
import { Card } from '../actors/card';
import { Deck } from '../actors/deck';
import type { ServerBase } from '../actors/serverBase';
import { hasPendingDraws } from './container';

export function isCardDeck(actor: ServerBase): actor is Card | Deck {
  return actor instanceof Card || actor instanceof Deck;
}

function transformation(actor: ServerBase): Transformation {
  return {
    ...actor.transformation,
    rotation: actor.rotationQuaternion?.toEulerAngles().asArray() ?? actor.transformation.rotation,
  };
}

/** A deck ceases to exist when it has fewer than two cards. Bags stay containers. */
export function normalizeDeck(deck: Deck): Card | Deck | null {
  if (deck.isDisposed()) return null;
  if (hasPendingDraws(deck)) return deck;
  const state = deck.toState();
  if (state.cards.length > 1) return deck;
  let remainder: Card | null = null;
  if (state.cards.length === 1) {
    const scene = deck.scene;
    const guid = scene.getUniqueGUID(state.cards[0].guid);
    try {
      const model = deck.model.clone(`${guid}: model`, null, true, false);
      model.parent = null;
      model.scaling.y = 1;
      remainder = new Card(
        { ...structuredClone(state.cards[0]), guid, locked: state.locked, transformation: transformation(deck) },
        model,
      );
    } finally {
      scene.releaseGUID(guid);
    }
  }
  deck.dispose();
  return remainder;
}

/** Drop onto the nearest card/deck beneath the held object's center. */
export function returnCards(source: ServerBase): Deck | null {
  if (!isCardDeck(source) || source.isDisposed() || source.__state.locked || hasPendingDraws(source)) return null;
  const targets = source.scene.actors.filter((actor): actor is Card | Deck => {
    if (!(actor instanceof Card || actor instanceof Deck) || actor === source || actor.picked !== null) return false;
    if (actor.__state.locked || hasPendingDraws(actor)) return false;
    actor.model.computeWorldMatrix(true);
    const bounds = actor.model.getBoundingInfo().boundingBox;
    return (
      source.position.y >= actor.position.y - 0.1 &&
      source.position.x >= bounds.minimumWorld.x &&
      source.position.x <= bounds.maximumWorld.x &&
      source.position.z >= bounds.minimumWorld.z &&
      source.position.z <= bounds.maximumWorld.z
    );
  });
  targets.sort((a, b) => b.position.y - a.position.y || a.guid.localeCompare(b.guid));
  const target = targets[0];
  if (!target) return null;

  const cardsOf = (actor: Card | Deck): CardState[] => {
    return structuredClone(actor instanceof Deck ? actor.toState().cards : [actor.toState()]);
  };
  let incoming = cardsOf(source);
  source.model.computeWorldMatrix(true);
  const up = (actor: Card | Deck) => Vector3.TransformNormal(Axis.Y, actor.model.getWorldMatrix());
  // Array order is bottom-to-top in local deck space. Preserve visible order
  // when the source and destination have opposite orientations.
  if (Vector3.Dot(up(source), up(target)) < 0) incoming = incoming.reverse();
  const above = source.position.y > target.position.y;
  const faceUp = Vector3.Dot(up(target), Axis.Y) > 0;
  const cards = above === faceUp ? [...cardsOf(target), ...incoming] : [...incoming, ...cardsOf(target)];
  const guid = source.scene.getUniqueGUID();
  try {
    const model = target.model.clone(`${guid}: model`, null, true, false);
    model.parent = null;
    model.scaling.y = cards.length;
    const deck = new Deck(
      {
        ...(target as ServerBase<CardState | DeckState>).toState(),
        type: ActorType.DECK,
        guid,
        cards,
        transformation: transformation(target),
      },
      model,
    );
    source.dispose();
    target.dispose();
    return deck;
  } finally {
    source.scene.releaseGUID(guid);
  }
}
