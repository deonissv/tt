import type { MsgMap, ServerActionMsg } from '@tt/actions';
import { ServerAction } from '@tt/actions';
import type { ValidatedUser } from '../auth/validated-user';
import { hideGrid, redactBagContents, redactCardFace, visibleDeckCards } from './card-visibility';

export class Client {
  readonly connectionId = Symbol();
  userId: number;
  username: string;
  code: string;
  roleId: number;

  pickHeight: number;
  rotationStep: number;

  constructor(user: ValidatedUser) {
    this.userId = user.userId;
    this.username = user.username;
    this.code = user.code;
    this.roleId = user.roleId;

    this.pickHeight = 1.5;
    this.rotationStep = Math.PI / 18;
  }

  /**
   * Builds the message this client should receive for a tick, ready to be sent.
   * Returns an empty array when there is nothing to send.
   */
  prepareMessage(
    cursorsAction: MsgMap[ServerAction.CURSORS] | null,
    simActions: ServerActionMsg[],
    holders?: ReadonlyMap<string, symbol>,
  ): ServerActionMsg[] {
    const actions: ServerActionMsg[] = [];
    if (cursorsAction && Object.keys(cursorsAction).length > 1) {
      actions.push(this.cleanUpCursors(cursorsAction));
    }
    for (const action of simActions) {
      // Tabs share a player code. Only the holding connection receives control and the private face.
      if (action.type === ServerAction.SPAWN_PICKED_ACTOR && action.payload.clientId === this.code) {
        const owner = holders?.get(action.payload.state.guid);
        if (owner && owner !== this.connectionId) {
          actions.push({ type: ServerAction.SPAWN_ACTOR, payload: redactCardFace(action.payload.state) });
          continue;
        }
      }
      actions.push(this.hideCardFaces(action));
    }
    return actions;
  }

  /**
   * Strips the face texture from face-down cards this client does not hold,
   * so hidden card faces never reach clients that cannot see them.
   */
  private hideCardFaces(action: ServerActionMsg): ServerActionMsg {
    if (action.type === ServerAction.RERENDER_BAG) {
      const { containedObjects } = action.payload;
      return { ...action, payload: { ...action.payload, containedObjects: redactBagContents(containedObjects) } };
    }
    if (action.type === ServerAction.RERENDER_DECK) {
      const { grid, cards, faceDown, ...rest } = action.payload;
      const hidden = !!faceDown || cards.length === 0;
      return {
        ...action,
        payload: { ...rest, grid: hidden ? hideGrid(grid) : grid, cards: visibleDeckCards(cards, hidden) },
      };
    }
    if (action.type === ServerAction.SPAWN_PICKED_ACTOR) {
      return {
        ...action,
        payload: {
          ...action.payload,
          state: redactCardFace(action.payload.state, this.code, action.payload.clientId),
        },
      };
    }
    if (action.type === ServerAction.SPAWN_ACTOR) {
      return { ...action, payload: redactCardFace(action.payload, this.code, null) };
    }
    return action;
  }

  /**
   * Returns a copy of the cursors action with this client's own cursor removed,
   * so a user is not sent their own cursor position.
   */
  private cleanUpCursors(cursorsAction: MsgMap[ServerAction.CURSORS]): MsgMap[ServerAction.CURSORS] {
    const clientCursors = structuredClone(cursorsAction);
    delete clientCursors.payload[this.code];
    return clientCursors;
  }
}
