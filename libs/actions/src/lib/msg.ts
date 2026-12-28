import type { SimulationState, UnknownActorState } from '@tt/states';
import type { Tuple } from '@tt/utils';

import type { ClientAction, ServerAction, SimAction } from './actions';
import type {
  CursorsPld,
  DownloadProgressPld,
  DropActorPld,
  MoveClientActorPld,
  MoveServerActorPld,
  RerenderBagPld,
  RerenderDeckPld,
  RerenderCardPld,
  RerenderTileStackPld,
  RotateClientActorPld,
  SpawnPickedActorPld,
} from './payloads';

interface ActionPayloads {
  // handshake
  [ClientAction.NICKNAME]: string;
  [ServerAction.CLIENT_ID]: string;
  [ServerAction.STATE]: SimulationState;
  [ServerAction.DOWNLOAD_PROGRESS]: DownloadProgressPld;

  [ClientAction.MOVE_ACTOR]: MoveServerActorPld;
  [ServerAction.MOVE_ACTOR]: MoveClientActorPld;
  [ServerAction.ROTATE_ACTOR]: RotateClientActorPld;

  [ClientAction.CLOSE]: null;
  [ClientAction.PICK_ITEM]: string;
  [ClientAction.CURSOR]: Tuple<number, 2>;
  [ClientAction.PICK_ACTOR]: string;
  [ClientAction.RELEASE_ACTOR]: string;
  [ClientAction.ROLL]: string;
  [ClientAction.SHUFFLE]: string;
  [ClientAction.FLIP]: string;
  [ClientAction.CW]: string;
  [ClientAction.CCW]: string;
  [ClientAction.SET_PICK_HEIGHT]: number;
  [ClientAction.SET_ROTATION_STEP]: number;

  [ServerAction.CLOSED]: null;
  [ServerAction.CURSORS]: CursorsPld;
  [ServerAction.SPAWN_ACTOR]: UnknownActorState;
  [ServerAction.SPAWN_PICKED_ACTOR]: SpawnPickedActorPld;
  [ServerAction.DROP_ACTOR]: DropActorPld;
  [ServerAction.REMOVE_ACTOR]: string;
  [ServerAction.RERENDER_DECK]: RerenderDeckPld;
  [ServerAction.RERENDER_TILE_STACK]: RerenderTileStackPld;
  [ServerAction.RERENDER_CARD]: RerenderCardPld;
  [ServerAction.RERENDER_BAG]: RerenderBagPld;
}

export type MsgMap = {
  [K in SimAction]: { type: K; payload: ActionPayloads[K] } & (K extends
    ClientAction.PICK_ACTOR | ClientAction.PICK_ITEM
    ? { dragId?: string }
    : unknown) &
    (K extends ClientAction.RELEASE_ACTOR ? { cancel?: boolean } : unknown);
};

export type ServerActionMsg = MsgMap[ServerAction];
export type ClientActionMsg = MsgMap[ClientAction];

export type ActionMsg = MsgMap[SimAction];
export type MSG = ActionMsg[];
