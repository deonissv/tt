import type { CardGrid, CardState, UnknownActorState } from '@tt/states';
import type { Tuple } from '@tt/utils';

export interface DownloadProgressPld {
  loaded: number;
  total: number;
  succeeded: number;
  failed: number;
}

export interface MoveClientActorPld {
  guid: string;
  position: Tuple<number, 3>;
}

export interface RotateClientActorPld {
  guid: string;
  position: Tuple<number, 3>;
}

export interface MoveServerActorPld {
  guid: string;
  position: Tuple<number, 2>;
}

export type CursorsPld = Record<string, Tuple<number, 2>>;

export interface DropActorPld {
  guid: string;
  position: Tuple<number, 3>;
}

export interface SpawnPickedActorPld {
  clientId: string;
  /** Per-client gesture that owns this handoff. */
  dragId?: string;
  /** The original deck when this spawn continues an existing hold. */
  heldFromGuid?: string;
  /** Identifies the bag that supplied a picked item. */
  fromBagGuid?: string;
  state: UnknownActorState;
}

export interface RerenderDeckPld {
  /** Used by the server to redact the grid before delivery. */
  faceDown?: boolean;
  guid: string;
  grid: CardGrid;
  size: number;
  cards: CardState[];
}

export interface RerenderTileStackPld {
  guid: string;
  size: number;
}

export interface RerenderCardPld {
  guid: string;
  grid: CardGrid;
}

export interface RerenderBagPld {
  guid: string;
  containedObjects: UnknownActorState[];
}
