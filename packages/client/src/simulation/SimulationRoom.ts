import { AuthService, RoomService } from '@services';
import type { ActionMsg, ClientActionMsg, CursorsPld, DownloadProgressPld } from '@tt/actions';
import { ClientAction, ServerAction } from '@tt/actions';
import { Channel } from '@tt/channel';
import type { Tuple } from '@tt/utils';
import type { Dispatch, SetStateAction } from 'react';
import { Simulation, type SimulationCallbacks } from './Simulation';
import type { ClientBase } from './actors';

const FRAME_RATE = 30;

class RoomActions implements SimulationCallbacks {
  actions: ClientActionMsg[] = [];

  onRoll = (actor: Pick<ClientBase, 'guid'>) => {
    this.actions.push({
      type: ClientAction.ROLL,
      payload: actor.guid,
    });
  };

  onPickItem = (actor: ClientBase, dragId?: string) => {
    this.actions.push({
      dragId,
      type: ClientAction.PICK_ITEM,
      payload: actor.guid,
    });
  };

  onMoveActor = (actor: Pick<ClientBase, 'guid'>, position: Tuple<number, 2>) => {
    this.actions.push({
      type: ClientAction.MOVE_ACTOR,
      payload: { guid: actor.guid, position },
    });
  };

  onPickActor = (actor: ClientBase, dragId?: string) => {
    this.actions.push({
      dragId,
      type: ClientAction.PICK_ACTOR,
      payload: actor.guid,
    });
  };

  onReleaseActor: SimulationCallbacks['onReleaseActor'] = actor => {
    this.actions.push({
      type: ClientAction.RELEASE_ACTOR,
      cancel: actor.cancel,
      payload: actor.guid,
    });
  };

  onShuffle = (actor: Pick<ClientBase, 'guid'>) => {
    this.actions.push({
      type: ClientAction.SHUFFLE,
      payload: actor.guid,
    });
  };

  onFlip = (actor: Pick<ClientBase, 'guid'>) => {
    this.actions.push({
      type: ClientAction.FLIP,
      payload: actor.guid,
    });
  };

  onCW = (actor: Pick<ClientBase, 'guid'>) => {
    this.actions.push({
      type: ClientAction.CW,
      payload: actor.guid,
    });
  };

  onCCW = (actor: Pick<ClientBase, 'guid'>) => {
    this.actions.push({
      type: ClientAction.CCW,
      payload: actor.guid,
    });
  };
}

export class SimulationRoom {
  readonly ws: WebSocket;
  readonly simulation: Simulation;
  readonly clientId: string;
  readonly roomId: string;

  cursor: Tuple<number, 2>;
  updateTimeout: NodeJS.Timeout;
  lastUpdate: string;

  private constructor(
    ws: typeof SimulationRoom.prototype.ws,
    simulation: typeof SimulationRoom.prototype.simulation,
    clientId: typeof SimulationRoom.prototype.roomId,
    roomId: typeof SimulationRoom.prototype.roomId,
    private readonly queue: RoomActions,
  ) {
    this.ws = ws;
    this.simulation = simulation;
    this.clientId = clientId;
    this.roomId = roomId;
    this.cursor = [0, 0];

    this.updateTimeout = setInterval(() => {
      this.sendUpdate();
    }, 1000 / FRAME_RATE);
  }

  sendUpdate() {
    const cursor = this.simulation.getCursor();
    const updateStringified = JSON.stringify(cursor);
    const { actions } = this.queue;
    if (this.lastUpdate === updateStringified && actions.length === 0) return;

    actions.push({ type: ClientAction.CURSOR, payload: cursor });
    Channel.send(this.ws, actions);
    this.lastUpdate = updateStringified;
    this.queue.actions = [];
  }

  static async init(
    canvas: HTMLCanvasElement,
    roomId: typeof SimulationRoom.prototype.roomId,
    setCursors: Dispatch<SetStateAction<CursorsPld>>,
    setDownloadProgress: Dispatch<SetStateAction<Tuple<number, 2> | null>>,
    onRoomClosed: () => void,
    signal?: AbortSignal,
  ): Promise<[SimulationRoom, DownloadProgressPld]> {
    const [ws, simState] = await RoomService.connect(roomId, setDownloadProgress);
    if (signal?.aborted) {
      ws.close();
      signal.throwIfAborted();
    }
    const clientId = AuthService.getJWT()!.code;

    const queue = new RoomActions();
    let sim: Simulation | null = null;
    const buffer: ActionMsg[] = [];

    const handleActtion = (action: ActionMsg) => {
      if (sim == null) {
        buffer.push(action);
        return;
      }

      switch (action.type) {
        case ServerAction.CURSORS: {
          setCursors(_ => ({ ...action.payload }));
          break;
        }
        case ServerAction.MOVE_ACTOR: {
          sim.handleMoveActor(action.payload.guid, action.payload.position);
          break;
        }
        case ServerAction.SPAWN_ACTOR: {
          void sim.handleSpawnActor(action.payload);
          break;
        }
        case ServerAction.SPAWN_PICKED_ACTOR: {
          if (action.payload.clientId === clientId) {
            void sim.handleSpawnPickedActor(
              action.payload.state,
              action.payload.heldFromGuid,
              action.payload.fromBagGuid,
              action.payload.dragId,
            );
          } else {
            void sim.handleSpawnActor(action.payload.state);
          }

          break;
        }
        case ServerAction.ROTATE_ACTOR: {
          sim.handleRotateActor(action.payload.guid, action.payload.position);
          break;
        }
        case ServerAction.RERENDER_DECK: {
          sim.handleDeckRerender(action.payload.guid, action.payload.grid, action.payload.size, action.payload.cards);
          break;
        }
        case ServerAction.RERENDER_TILE_STACK: {
          sim.handleTileStackRerender(action.payload.guid, action.payload.size);
          break;
        }
        case ServerAction.RERENDER_CARD: {
          sim.handleCardRerender(action.payload.guid, action.payload.grid);
          break;
        }
        case ServerAction.RERENDER_BAG: {
          sim.handleBagRerender(action.payload.guid, action.payload.containedObjects);
          break;
        }
        case ServerAction.REMOVE_ACTOR: {
          sim.handleRemoveActor(action.payload);
          break;
        }
        case ServerAction.CLOSED: {
          ws.close();
          onRoomClosed();
          break;
        }
      }
    };

    ws.addEventListener('message', event => {
      const message = Channel.read(event);

      message.forEach(action => {
        handleActtion(action);
      });
    });

    try {
      sim = await Simulation.init(canvas, simState, queue, signal);
      signal?.throwIfAborted();
    } catch (error) {
      ws.close();
      throw error;
    }
    buffer.forEach(action => {
      handleActtion(action);
    });
    sim.start();

    return [new SimulationRoom(ws, sim, clientId, roomId, queue), simState.downloadProgress];
  }

  closeRoom() {
    Channel.send(this.ws, [{ type: ClientAction.CLOSE, payload: null }]);
  }

  onSetPickHeight(height: number) {
    Channel.send(this.ws, [{ type: ClientAction.SET_PICK_HEIGHT, payload: height }]);
  }

  onSetRotateStep(step: number) {
    Channel.send(this.ws, [{ type: ClientAction.SET_ROTATION_STEP, payload: step }]);
  }

  destructor() {
    if (this.updateTimeout) clearInterval(this.updateTimeout);
    this.queue.actions = [];
    this.ws.close();
    this.simulation.dispose();
  }
}
