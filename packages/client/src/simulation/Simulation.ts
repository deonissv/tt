/* eslint-disable @typescript-eslint/unbound-method */
import type { ArcRotateCamera } from '@babylonjs/core/Cameras/arcRotateCamera';
import { PointerEventTypes } from '@babylonjs/core/Events/pointerEvents';
import { HighlightLayer } from '@babylonjs/core/Layers/highlightLayer';
import { Color3 } from '@babylonjs/core/Maths/math.color';
import { Matrix, Vector3 } from '@babylonjs/core/Maths/math.vector';
import type { Viewport } from '@babylonjs/core/Maths/math.viewport';
import type { Mesh } from '@babylonjs/core/Meshes/mesh';

import { Logger } from '@tt/logger';
import type { SimulationSceneBase } from '@tt/simulation';
import { EngineFactory, SimulationBase } from '@tt/simulation';
import type { CardGrid, CardState, UnknownActorState } from '@tt/states';
import { ActorType, type SimulationStateSave } from '@tt/states';

import type { Tuple } from '@tt/utils';
import { FLIP_KEYS, PICK_ITEM_KEYS, ROLL_KEYS, ROTATE_CCW_KEYS, ROTATE_CW_KEYS, SHUFFLE_KEYS } from '../config';
import { Bag, Card, ClientBase, Deck, TileStack } from './actors';
import { ClientActorBuilder } from './ClientActorBuilder';
import { SimulationScene } from './SimulationScene';

export interface SimulationCallbacks {
  onPickItem: (deck: Deck) => void;
  onMoveActor: (actor: ClientBase, position: Tuple<number, 2>) => void;
  onPickActor: (actor: ClientBase) => void;
  onReleaseActor: (actor: ClientBase) => void;
  onRoll: (actor: ClientBase) => void;
  onShuffle: (actor: ClientBase) => void;
  onFlip: (actor: ClientBase) => void;
  onCW: (actor: ClientBase) => void;
  onCCW: (actor: ClientBase) => void;
}

export class Simulation extends SimulationBase {
  static actorBuilder = ClientActorBuilder;

  private _hll: HighlightLayer;
  private _hoveredActor: ClientBase | null = null;
  private _pickedActor: ClientBase | null = null;
  private _pendingSpawns = new Map<
    string,
    {
      bagContents?: UnknownActorState[];
      cardGrid?: CardGrid;
      deck?: { grid: CardGrid; size: number; cards: CardState[] };
      rotation?: Tuple<number, 3>;
    }
  >();
  private _cursorPos: [number, number] = [0, 0];
  cbs: SimulationCallbacks;

  constructor(scene: SimulationSceneBase, cbs: SimulationCallbacks) {
    super();
    this.scene = scene;
    this.engine = scene.getEngine();
    this._hll = new HighlightLayer('hll', this.scene, {
      isStroke: true,
      blurVerticalSize: 0.1,
      blurHorizontalSize: 0.1,
    });
    this.cbs = cbs;
  }

  static async init(
    canvas: HTMLCanvasElement | undefined,
    stateSave: SimulationStateSave,
    cbs: SimulationCallbacks,
    signal?: AbortSignal,
  ): Promise<Simulation> {
    signal?.throwIfAborted();
    const engine = await EngineFactory(canvas);
    if (signal?.aborted) {
      engine.dispose();
      signal.throwIfAborted();
    }
    const scene = new SimulationScene(engine, stateSave?.leftHandedSystem);
    const sim = new Simulation(scene, cbs);

    if (stateSave.table) {
      await this.tableFromState(stateSave.table);
    }

    if (signal?.aborted) {
      scene.dispose();
      engine.dispose();
      signal.throwIfAborted();
    }

    await Promise.all(
      (stateSave?.actorStates ?? []).map(async actorState => {
        try {
          const actor = await this.actorFromState(actorState);
          if (actor) {
            return actor;
          } else {
            Logger.error(`Null actor ${actorState.guid}`);
            return null;
          }
        } catch (e) {
          Logger.error(`Failed to load actor ${actorState.guid}: ${(e as Error).toString()}`);
          return null;
        }
      }),
    );

    if (signal?.aborted) {
      scene.dispose();
      engine.dispose();
      signal.throwIfAborted();
    }

    sim._handlePick();
    sim._handleHoverHighlight();

    sim._bindAction(PICK_ITEM_KEYS, actor => {
      if (
        actor.__state.type === ActorType.BAG ||
        actor.__state.type === ActorType.DECK ||
        actor.__state.type === ActorType.TILE_STACK
      )
        cbs.onPickItem?.(actor as unknown as Deck);
    });
    sim._bindAction(ROLL_KEYS, actor => {
      if (
        actor.__state.type === ActorType.DIE4 ||
        actor.__state.type === ActorType.DIE6 ||
        actor.__state.type === ActorType.DIE8 ||
        actor.__state.type === ActorType.DIE10 ||
        actor.__state.type === ActorType.DIE12 ||
        actor.__state.type === ActorType.DIE20 ||
        actor.__state.type === ActorType.DIE6ROUND
      )
        cbs.onRoll(actor);
    });
    sim._bindAction(SHUFFLE_KEYS, actor => {
      if (
        actor.__state.type === ActorType.BAG ||
        actor.__state.type === ActorType.DECK ||
        actor.__state.type === ActorType.TILE_STACK
      ) {
        cbs.onShuffle(actor);
      }
    });
    sim._bindAction(FLIP_KEYS, actor => {
      cbs.onFlip(actor);
    });
    sim._bindAction(ROTATE_CW_KEYS, actor => {
      cbs.onCW(actor);
    });
    sim._bindAction(ROTATE_CCW_KEYS, actor => {
      cbs.onCCW(actor);
    });

    return sim;
  }

  private _pickMesh(): Mesh | null {
    return this.scene.pick(this.scene.pointerX, this.scene.pointerY).pickedMesh as Mesh | null;
  }

  // Hover and key actions resolve locked actors too: a locked container can
  // still be drawn from (PICK_ITEM), only grabbing it is forbidden.
  private _pickActor(): ClientBase | null {
    const pickedMesh = this._pickMesh();
    const actorCandidate = pickedMesh?.parent;
    if (!(actorCandidate instanceof ClientBase)) return null;

    return actorCandidate;
  }

  private get _camera(): ArcRotateCamera {
    return this.scene.activeCamera as ArcRotateCamera;
  }

  get viewport(): Viewport {
    const engine = this.scene.getEngine();
    return this._camera.viewport.toGlobal(engine.getRenderWidth(), engine.getRenderHeight());
  }

  get rawCursor(): Tuple<number, 2> {
    return [this.scene.pointerX, this.scene.pointerY];
  }

  getCursor(): Tuple<number, 2> {
    const camera = this._camera;
    const ray = this.scene.createPickingRay(this.scene.pointerX, this.scene.pointerY, Matrix.Identity(), camera);
    const t = -ray.origin.y / ray.direction.y;
    const groundPoint = ray.origin.add(ray.direction.scale(t));

    return [groundPoint.x, groundPoint.z];
  }

  getScreenCursor(cursor: Tuple<number, 2>): Tuple<number, 2> {
    const viewport = this.viewport;
    const groundPoint = new Vector3(cursor[0], 0, cursor[1]);

    const viewMatrix = this._camera.getViewMatrix();
    const projectionMatrix = this._camera.getProjectionMatrix();

    const screenVector = Vector3.Project(
      groundPoint,
      Matrix.IdentityReadOnly,
      viewMatrix.multiply(projectionMatrix),
      viewport,
    );

    return [screenVector.x, screenVector.y];
  }

  private _handleHoverHighlight() {
    this.scene.onPointerObservable.add(evt => {
      if (evt.type !== PointerEventTypes.POINTERMOVE) return;

      // Locked objects remain targets for draw actions, but have no hover outline.
      const target = this._pickActor();
      const hoveredActor = target?.pickable ? target : null;

      if (this._hoveredActor && !hoveredActor) {
        this.unhighlightActor(this._hoveredActor);
        this._hoveredActor = null;
        return;
      }

      if (hoveredActor) {
        if (this._hoveredActor) {
          if (this._hoveredActor.guid == hoveredActor.guid) return;
          this.unhighlightActor(this._hoveredActor);
        }
        this.highlightActor(hoveredActor);
        this._hoveredActor = hoveredActor;
      }
    });
  }

  private highlightActor(actor: ClientBase) {
    this._hll.addMesh(actor.__model, Color3.White(), false);
  }

  private unhighlightActor(actor: ClientBase) {
    this._hll.removeMesh(actor.__model);
  }

  private _handlePick() {
    this.scene.onPointerObservable.add(evt => {
      switch (evt.type) {
        case PointerEventTypes.POINTERDOWN: {
          if (evt.event.button !== 0) return;
          if (this._pickedActor) return;

          this._cursorPos = this.getCursor();
          this._pickedActor = this._pickActor();
          // A locked object can be hovered and drawn from, never grabbed.
          if (!this._pickedActor?.pickable) {
            this._pickedActor = null;
            return;
          }
          this.cbs.onPickActor(this._pickedActor);
          break;
        }
        case PointerEventTypes.POINTERUP: {
          if (!this._pickedActor) return;
          this.cbs.onReleaseActor(this._pickedActor);
          this._pickedActor = null;
          break;
        }
        case PointerEventTypes.POINTERMOVE: {
          if (!this._pickedActor) return;
          const prevCursorPos = this._cursorPos;
          this._cursorPos = this.getCursor();

          const cursorDX = this._cursorPos[0] - prevCursorPos[0];
          const cursorDY = this._cursorPos[1] - prevCursorPos[1];
          this.cbs.onMoveActor(this._pickedActor, [cursorDX, cursorDY]);
        }
      }
    });
  }

  private _bindAction(key: string[], action: (actor: ClientBase) => void) {
    this.scene.onKeyboardObservable.add(kbInfo => {
      const evt = kbInfo.event;
      if (key.includes(evt.code) && kbInfo.type === 1) {
        const target = this._pickedActor ?? this._pickActor();
        if (!target) return;
        action.call(target, target);
      }
    });
  }

  handleMoveActor(guid: string, position: Tuple<number, 3>) {
    const actor = this.actors.find(a => a.guid === guid);
    if (actor) {
      (actor as unknown as ClientBase).move(...position);
    }
  }

  async handleSpawnActor(state: UnknownActorState) {
    await this._spawnActor(state, false);
  }

  async handleSpawnPickedActor(state: UnknownActorState) {
    await this._spawnActor(state, true);
  }

  private async _spawnActor(state: UnknownActorState, picked: boolean) {
    const token: {
      bagContents?: UnknownActorState[];
      cardGrid?: CardGrid;
      deck?: { grid: CardGrid; size: number; cards: CardState[] };
      rotation?: Tuple<number, 3>;
    } = {};
    this._pendingSpawns.set(state.guid, token);
    try {
      const actor = await ClientActorBuilder.build(state);
      if (this._pendingSpawns.get(state.guid) !== token) {
        actor?.dispose();
        return;
      }
      if (actor instanceof Deck && token.deck)
        await actor.rerenderDeck(token.deck.grid, token.deck.size, token.deck.cards);
      if (actor instanceof Bag && token.bagContents) actor.rerenderBag(token.bagContents);
      if (actor && token.rotation) actor.rotation = Vector3.FromArray(token.rotation);
      if (actor instanceof Card && token.cardGrid) await actor.rerenderCard(token.cardGrid);
      if (this._pendingSpawns.get(state.guid) !== token) return;
      if (actor && picked) {
        this._cursorPos = this.getCursor();
        this._pickedActor = actor;
      }
    } finally {
      if (this._pendingSpawns.get(state.guid) === token) this._pendingSpawns.delete(state.guid);
    }
  }

  handleRotateActor(guid: string, position: Tuple<number, 3>) {
    const pending = this._pendingSpawns.get(guid);
    if (pending) pending.rotation = position;
    const actor = this.actors.find(a => a.guid === guid);
    if (actor) {
      actor.rotation = Vector3.FromArray(position);
    }
  }

  handleDeckRerender(guid: string, grid: CardGrid, size: number, cards: CardState[]) {
    const pending = this._pendingSpawns.get(guid);
    if (pending) pending.deck = { grid, size, cards };
    const actor = this.actors.find(a => a.guid === guid);
    if (actor instanceof Deck) void actor.rerenderDeck(grid, size, cards);
  }

  handleTileStackRerender(guid: string, size: number) {
    const actor = this.actors.find(a => a.guid === guid);
    if (actor instanceof TileStack) actor.rerenderStack(size);
  }

  handleCardRerender(guid: string, grid: CardGrid) {
    const pending = this._pendingSpawns.get(guid);
    if (pending) {
      pending.cardGrid = grid;
      return;
    }
    const actor = this.actors.find(a => a.guid === guid);
    if (actor instanceof Card) void actor.rerenderCard(grid);
  }

  handleBagRerender(guid: string, containedObjects: UnknownActorState[]) {
    const pending = this._pendingSpawns.get(guid);
    if (pending) pending.bagContents = containedObjects;
    const actor = this.actors.find(a => a.guid === guid);
    if (actor instanceof Bag) actor.rerenderBag(containedObjects);
  }

  handleRemoveActor(guid: string) {
    this._pendingSpawns.delete(guid);
    const actor = this.actors.find(a => a.guid === guid);
    if (!actor) return;

    if (this._hoveredActor?.guid === guid) {
      this.unhighlightActor(this._hoveredActor);
      this._hoveredActor = null;
    }
    if (this._pickedActor?.guid === guid) this._pickedActor = null;

    actor.dispose();
  }
}
