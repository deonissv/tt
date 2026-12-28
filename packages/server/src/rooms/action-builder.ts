import type { CursorsPld, MsgMap, RerenderBagPld, RerenderDeckPld, ServerActionMsg } from '@tt/actions';
import { ServerAction } from '@tt/actions';
import { DEFAULT_POSITION, DEFAULT_ROTATION, DEFAULT_SCALE } from '@tt/actors';
import { can, Capability } from '@tt/rules';
import {
  ActorType,
  type ActorBaseState,
  type CardState,
  type BagState,
  type DeckState,
  type SimulationStateSave,
  type TileStackState,
  type Transformation,
  type UnknownActorState,
} from '@tt/states';
import { vecFloatCompare } from '@tt/utils';
import { facePointsDown } from '../simulation/card-orientation';
import { cardIsFaceDown } from './card-visibility';
import type { ServerBase } from '../simulation/actors';

export class ActionBuilder {
  prevCursors: string | null = null;
  prevSimState: SimulationStateSave | null = null;
  private prevObservedSimState: string | null = null;
  private previousActors?: WeakSet<object>;
  // A draw keeps its identity when its deck collapses, even if a different
  // deck used the same GUID in the previous snapshot.
  private readonly deliveredBagDraws = new WeakSet<object>();
  sim: { actors: readonly Pick<ServerBase, 'guid' | 'picked' | 'heldFromGuid' | 'bagDraw' | 'dragId'>[] };

  getActions(cursors: CursorsPld, simState: SimulationStateSave): ServerActionMsg[] | null {
    const actions: ServerActionMsg[] = [];

    const cursorsAction = this.getCursorsAction(cursors);
    if (cursorsAction) actions.push(cursorsAction);

    const simActions = this.getSimActions(simState);
    if (simActions) actions.push(...simActions);

    if (actions.length === 0) return null;
    return actions;
  }

  getCursorsAction(cursors: CursorsPld): MsgMap[ServerAction.CURSORS] | null {
    if (Object.keys(cursors).length === 0) return null;

    const cursorsUpdate = JSON.stringify(cursors);
    if (cursorsUpdate === this.prevCursors) return null;

    this.prevCursors = cursorsUpdate;
    return {
      type: ServerAction.CURSORS,
      payload: cursors,
    };
  }

  resetBaseline(state: SimulationStateSave): void {
    this.prevSimState = structuredClone(state);
    this.prevObservedSimState = JSON.stringify(state);
    this.previousActors = new WeakSet(this.sim?.actors ?? []);
  }

  getSimActions(simState: SimulationStateSave): ServerActionMsg[] {
    const observedState = JSON.stringify(simState);
    // A draw can reuse a disposed actor's GUID before the next broadcast,
    // even when the replacement has the same serialized state.
    const actors = this.sim?.actors ?? [];
    const newActors = actors.filter(actor => this.previousActors && !this.previousActors.has(actor));
    if (observedState === this.prevObservedSimState && !newActors.length) return [];
    this.prevObservedSimState = observedState;
    this.previousActors = new WeakSet(actors);

    if (!this.prevSimState) {
      this.prevSimState = structuredClone(simState);
      return [];
    }
    const actions = this._getSimActions(this.prevSimState, simState, new Set(newActors.map(actor => actor.guid)));
    if (actions.length > 0) {
      // prevSimState must stay the last state delivered to clients: sub-threshold
      // motion accumulates against it and is broadcast once it crosses the
      // protocol precision instead of being swallowed tick by tick.
      this.prevSimState = this.advanceDeliveredState(this.prevSimState, actions);
    }

    return actions;
  }

  private advanceDeliveredState(prevState: SimulationStateSave, actions: ServerActionMsg[]): SimulationStateSave {
    const next = structuredClone(prevState);
    next.actorStates ??= [];

    for (const action of actions) {
      switch (action.type) {
        case ServerAction.MOVE_ACTOR: {
          const actor = this.deliveredActor(next, action.payload.guid);
          actor.transformation = { ...actor.transformation, position: structuredClone(action.payload.position) };
          break;
        }
        case ServerAction.ROTATE_ACTOR: {
          const actor = this.deliveredActor(next, action.payload.guid);
          actor.transformation = { ...actor.transformation, rotation: structuredClone(action.payload.position) };
          break;
        }
        case ServerAction.SPAWN_ACTOR:
          next.actorStates.push(structuredClone(action.payload));
          break;
        case ServerAction.SPAWN_PICKED_ACTOR:
          next.actorStates.push(structuredClone(action.payload.state));
          break;
        case ServerAction.REMOVE_ACTOR:
          next.actorStates = next.actorStates.filter(actor => actor.guid !== action.payload);
          break;
        case ServerAction.RERENDER_DECK: {
          const deck = this.deliveredActor(next, action.payload.guid) as DeckState;
          deck.cards = structuredClone(action.payload.cards);
          break;
        }
        case ServerAction.RERENDER_TILE_STACK: {
          const stack = this.deliveredActor(next, action.payload.guid) as TileStackState;
          stack.size = action.payload.size;
          break;
        }
        case ServerAction.RERENDER_BAG: {
          const bag = this.deliveredActor(next, action.payload.guid) as BagState;
          bag.containedObjects = structuredClone(action.payload.containedObjects);
          break;
        }
      }
    }

    return next;
  }

  private deliveredActor(state: SimulationStateSave, guid: string): UnknownActorState {
    const actors = (state.actorStates ??= []);
    let actor = actors.find(actorState => actorState.guid === guid);
    if (!actor) {
      actor = { guid } as UnknownActorState;
      actors.push(actor);
    }
    return actor;
  }

  _getSimActions(
    prevState: SimulationStateSave,
    state: SimulationStateSave,
    newGuids = new Set<string>(),
  ): ServerActionMsg[] {
    const removals: ServerActionMsg[] = [];
    const actions: ServerActionMsg[] = [];

    const prevActorStates = prevState.actorStates ?? [];
    const actorStates = state.actorStates ?? [];

    const actors = this.sim.actors;

    const guids = new Set([
      ...prevActorStates.map(actorState => actorState.guid),
      ...actorStates.map(actorState => actorState.guid),
    ]);

    guids.forEach(guid => {
      const actorState = state.actorStates?.find(actorState => actorState.guid === guid);
      const prevActorState = prevState.actorStates?.find(actorState => actorState.guid === guid);
      if (!actorState && !prevActorState) return;

      const replaced = prevActorState && actorState && (prevActorState.type !== actorState.type || newGuids.has(guid));
      if (prevActorState && (!actorState || replaced)) {
        removals.push({ type: ServerAction.REMOVE_ACTOR, payload: guid });
      }
      if (actorState && (!prevActorState || replaced)) {
        const { picked: clientId, heldFromGuid, bagDraw, dragId } = actors.find(a => a.guid === guid)!;
        if (clientId) {
          const firstBagSpawn = bagDraw && !this.deliveredBagDraws.has(bagDraw);
          if (bagDraw) this.deliveredBagDraws.add(bagDraw);
          actions.push({
            type: ServerAction.SPAWN_PICKED_ACTOR,
            payload: {
              clientId,
              ...(dragId !== undefined && { dragId }),
              ...(firstBagSpawn ? { fromBagGuid: bagDraw.guid } : heldFromGuid && { heldFromGuid }),
              state: actorState,
              // state: SimulationRoom.patchStateURLs( @TODO
              //   actorState as unknown as RecursiveObject,
              // ) as unknown as UnknownActorState,
            },
          });
        } else {
          actions.push({
            type: ServerAction.SPAWN_ACTOR,
            payload: actorState,
            // state: SimulationRoom.patchStateURLs( @TODO
            //   actorState as unknown as RecursiveObject,
            // ) as unknown as UnknownActorState,
          });
        }

        return;
      }

      if (prevActorState && actorState) {
        const positionUpdate = this.getActorPositionUpdate(prevActorState, actorState);
        if (positionUpdate) {
          actions.push({
            type: ServerAction.MOVE_ACTOR,
            payload: { guid: guid, position: positionUpdate },
          });
        }

        const rotationUpdate = this.getActorRotationUpdate(prevActorState, actorState);
        if (rotationUpdate) {
          actions.push({
            type: ServerAction.ROTATE_ACTOR,
            payload: { guid: guid, position: rotationUpdate },
          });
        }

        const deckRerender = this.getDeckRerender(prevActorState, actorState);
        if (deckRerender) {
          actions.push({
            type: ServerAction.RERENDER_DECK,
            payload: deckRerender,
          });
        }

        const bagRerender = this.getBagRerender(prevActorState as BagState, actorState as BagState);
        if (bagRerender) {
          actions.push({
            type: ServerAction.RERENDER_BAG,
            payload: bagRerender,
          });
        }

        if (
          prevActorState.type === ActorType.TILE_STACK &&
          actorState.type === ActorType.TILE_STACK &&
          prevActorState.size !== actorState.size
        ) {
          actions.push({
            type: ServerAction.RERENDER_TILE_STACK,
            payload: { guid, size: actorState.size },
          });
        }

        const cardReveal = this.getCardReveal(prevActorState, actorState);
        if (cardReveal) actions.push(cardReveal);
      }
    });

    // A replacement may reuse another actor's GUID. Clients must see both
    // that removal and the held deck's removal before accepting the handoff.
    return removals.length ? removals.concat(actions) : actions;
  }

  /**
   * A card turning face-up reveals its face to every client, so clients that
   * received a redacted spawn need the real textures now.
   */
  private getCardReveal(
    prevState: ActorBaseState,
    currentState: ActorBaseState,
  ): MsgMap[ServerAction.RERENDER_CARD] | null {
    if (prevState.type !== ActorType.CARD || currentState.type !== ActorType.CARD) return null;
    if (!cardIsFaceDown(prevState) || cardIsFaceDown(currentState)) return null;

    return this.cardReveal(currentState as CardState);
  }

  cardReveal(card: CardState): MsgMap[ServerAction.RERENDER_CARD] {
    return {
      type: ServerAction.RERENDER_CARD,
      payload: {
        guid: card.guid,
        grid: {
          faceURL: card.faceURL,
          backURL: card.backURL,
          cols: card.cols,
          rows: card.rows,
          sequence: card.sequence,
        },
      },
    };
  }

  getActorPositionUpdate(prevState: ActorBaseState, currentState: ActorBaseState): Transformation['position'] | null {
    const updatePosition = vecFloatCompare<3>(
      prevState.transformation?.position ?? DEFAULT_POSITION,
      currentState.transformation?.position ?? DEFAULT_POSITION,
    );
    if (!updatePosition) return null;
    return currentState.transformation?.position;
  }

  getActorRotationUpdate(prevState: ActorBaseState, currentState: ActorBaseState): Transformation['rotation'] | null {
    const updateRotation = vecFloatCompare<3>(
      prevState.transformation?.rotation ?? DEFAULT_ROTATION,
      currentState.transformation?.rotation ?? DEFAULT_ROTATION,
    );
    // Joining players receive a redacted snapshot even for a tiny turn past edge-on.
    // Keep the shared rotation baseline on the same side so the next reveal reaches them.
    const flipped =
      can(currentState as UnknownActorState, Capability.CardFaces) &&
      facePointsDown(prevState) !== facePointsDown(currentState);
    if (!updateRotation && !flipped) return null;
    return currentState.transformation?.rotation ?? DEFAULT_ROTATION;
  }

  getActorScaleUpdate(prevState: ActorBaseState, currentState: ActorBaseState): Transformation['scale'] | null {
    const updateScale = vecFloatCompare<3>(
      prevState.transformation?.scale ?? DEFAULT_SCALE,
      currentState.transformation?.scale ?? DEFAULT_SCALE,
    );
    if (!updateScale) return null;
    return currentState.transformation?.scale;
  }

  getDeckRerender(prevState: UnknownActorState, currentState: UnknownActorState): RerenderDeckPld | null {
    if (prevState.type !== ActorType.DECK || currentState.type !== ActorType.DECK) return null;
    const flipped = currentState.cards.length > 0 && facePointsDown(prevState) !== facePointsDown(currentState);
    if (!flipped && JSON.stringify(prevState.cards) === JSON.stringify(currentState.cards)) return null;

    const rerenderPld = this.getRerenderDeckPld(currentState, prevState);
    // return SimulationRoom.patchStateURLs(rerenderPld as unknown as RecursiveObject) as unknown as RerenderDeckPld; @TODO
    return rerenderPld;
  }

  getBagRerender(prevState: BagState, currentState: BagState): RerenderBagPld | null {
    if (prevState.type != ActorType.BAG) return null;
    if (JSON.stringify(prevState.containedObjects) === JSON.stringify(currentState.containedObjects)) return null;

    // The delivered order rides along so client snapshots agree with the server.
    return { guid: currentState.guid, containedObjects: structuredClone(currentState.containedObjects) };
  }

  private getRerenderDeckPld(deckState: DeckState, previousState: DeckState): RerenderDeckPld {
    // A transition to zero cards still needs a rerender to hide the old mesh.
    // Retain its previous grid metadata when there are no current card faces.
    const faceCard = deckState.cards.at(-1) ?? previousState.cards.at(-1)!;
    const backCard = deckState.cards.at(0) ?? previousState.cards.at(0)!;

    return {
      guid: deckState.guid,
      ...(facePointsDown(deckState) && { faceDown: true }),
      grid: {
        faceURL: faceCard.faceURL,
        faceAspectRatio: faceCard.faceAspectRatio,
        backURL: backCard.backURL,
        cols: faceCard.cols,
        rows: faceCard.rows,
        sequence: faceCard.sequence,
      },
      size: deckState.cards.length,
      // The full order rides along so client snapshots agree with the server.
      cards: structuredClone(deckState.cards),
    };
  }
}
