import { ActorType, type CardGrid, type CardState, type Transformation, type UnknownActorState } from '@tt/states';
import { facePointsDown } from '../simulation/card-orientation';

export function cardIsFaceDown(state: { type: ActorType; transformation?: Transformation }): boolean {
  return state.type === ActorType.CARD && facePointsDown(state);
}

export function hideGrid<T extends CardGrid>(grid: T): T {
  const hidden = { ...grid, faceURL: grid.backURL, cols: 1, rows: 1, sequence: 0 };
  if ('guid' in grid && 'name' in grid) return { ...hidden, name: grid.guid };
  return hidden;
}

// Deck order is local bottom-to-top. Only the last face can be visible,
// regardless of how individual cards were oriented before they were merged.
export function visibleDeckCards(cards: CardState[], faceDown: boolean): CardState[] {
  return cards.map((card, index) => {
    if (index !== cards.length - 1) return hideGrid(card);
    // Initial loads and rerenders must use the same exposed back on a mixed deck.
    return faceDown ? { ...hideGrid(card), faceURL: cards[0].backURL } : card;
  });
}

// Nothing inside a bag is exposed, even when the bag itself is held.
export function redactBagContents(contents: UnknownActorState[]): UnknownActorState[] {
  return contents.map(item => {
    if (item.type === ActorType.CARD) return hideGrid(item);
    if (item.type === ActorType.DECK) return { ...item, cards: item.cards.map(hideGrid) };
    if (item.type === ActorType.BAG) return { ...item, containedObjects: redactBagContents(item.containedObjects) };
    return item;
  });
}

export function redactCardFace(
  state: UnknownActorState,
  receiverCode?: string,
  holderCode?: string | null,
): UnknownActorState {
  if (state.type === ActorType.BAG) return { ...state, containedObjects: redactBagContents(state.containedObjects) };
  if (state.type === ActorType.DECK && state.cards.length) {
    return { ...state, cards: visibleDeckCards(state.cards, facePointsDown(state)) };
  }
  if (state.type !== ActorType.CARD || !cardIsFaceDown(state) || (holderCode && holderCode === receiverCode))
    return state;
  return hideGrid(state);
}
