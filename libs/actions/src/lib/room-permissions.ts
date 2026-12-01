import { ClientAction } from './actions';

export const ROOM_PERMISSION_OPTIONS = [
  { key: 'move', label: 'Move objects', description: 'Pick up and move objects on the table.' },
  { key: 'draw', label: 'Draw objects', description: 'Take items from decks, bags, and stacks.' },
  { key: 'flip', label: 'Flip objects', description: 'Turn objects face up or face down.' },
  { key: 'rotate', label: 'Rotate objects', description: 'Rotate objects clockwise or counterclockwise.' },
  { key: 'roll', label: 'Roll dice', description: 'Randomize dice rolls.' },
  { key: 'shuffle', label: 'Shuffle containers', description: 'Shuffle decks and bags.' },
] as const;

export type RoomPermission = (typeof ROOM_PERMISSION_OPTIONS)[number]['key'];
export type RoomPermissions = Record<RoomPermission, boolean>;

export function readRoomPermissions(value: unknown): RoomPermissions {
  const stored = value && typeof value === 'object' ? value : {};
  return Object.fromEntries(
    ROOM_PERMISSION_OPTIONS.map(({ key }) => [key, Reflect.get(stored, key) !== false]),
  ) as RoomPermissions;
}

export function requiredRoomPermissions(action: ClientAction): RoomPermission[] {
  switch (action) {
    case ClientAction.PICK_ACTOR:
    case ClientAction.MOVE_ACTOR:
      return ['move'];
    case ClientAction.PICK_ITEM:
      return ['move', 'draw'];
    case ClientAction.FLIP:
      return ['flip'];
    case ClientAction.CW:
    case ClientAction.CCW:
      return ['rotate'];
    case ClientAction.ROLL:
      return ['roll'];
    case ClientAction.SHUFFLE:
      return ['shuffle'];
    default:
      // Releases and personal settings must remain usable after permissions change.
      return [];
  }
}
