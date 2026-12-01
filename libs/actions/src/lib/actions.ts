// actions sent by client
export enum ClientAction {
  NICKNAME = 'NICKNAME',
  CLOSE = 'CLOSE',

  MOVE_ACTOR = 'CLIENT_MOVE_ACTOR',

  PICK_ITEM = 'PICK_ITEM',
  ROLL = 'ROLL',
  CURSOR = 'CURSOR',
  PICK_ACTOR = 'PICK_ACTOR',
  RELEASE_ACTOR = 'RELEASE_ACTOR',
  SHUFFLE = 'SHUFFLE',
  FLIP = 'FLIP',
  CW = 'CW',
  CCW = 'CCW',
  SET_PICK_HEIGHT = 'SET_PICK_HEIGHT',
  SET_ROTATION_STEP = 'SET_ROTATION_STEP',
}

// actions sent by server
export enum ServerAction {
  CLIENT_ID = 'CLIENT_ID',
  STATE = 'STATE',
  DOWNLOAD_PROGRESS = 'DOWNLOAD_PROGRESS',
  CLOSED = 'CLOSED',
  PERMISSION_DENIED = 'PERMISSION_DENIED',

  MOVE_ACTOR = 'SERVER_MOVE_ACTOR',
  ROTATE_ACTOR = 'ROTATE_ACTOR',

  CURSORS = 'CURSORS',
  SPAWN_PICKED_ACTOR = 'SPAWN_PICKED_ACTOR', // spawning absolutely new actor
  SPAWN_ACTOR = 'SPAWN_ACTOR', // spawning absolutely new actor
  DROP_ACTOR = 'DROP_ACTOR', // spawning actor that is present in original state save. e.g. dropping item deck / state
  REMOVE_ACTOR = 'REMOVE_ACTOR',
  RERENDER_DECK = 'RERENDER_DECK',
  RERENDER_TILE_STACK = 'RERENDER_TILE_STACK',
  RERENDER_CARD = 'RERENDER_CARD',
  RERENDER_BAG = 'RERENDER_BAG',
}

export type SimAction = ClientAction | ServerAction;
