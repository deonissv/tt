import type { Tuple } from '@tt/utils';

export const DEFAULT_MASS = 1;
export const DEFAULT_SCALE: Tuple<number, 3> = [1, 1, 1];
export const DEFAULT_ROTATION: Tuple<number, 3> = [0, 0, 0];
export const DEFAULT_POSITION: Tuple<number, 3> = [0, 0, 0];

/** Card mesh width for a square face. The client and the server collider must agree on it. */
export const CARD_MODEL_WIDTH = 1.6;
export const PICK_HIGHT = 1;
export const ROTATION_STEP = Math.PI / 18;
export const MASS_DEFAULT = 1;
