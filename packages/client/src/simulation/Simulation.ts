/* eslint-disable @typescript-eslint/unbound-method */
import type { ArcRotateCamera } from '@babylonjs/core/Cameras/arcRotateCamera';
import { PointerEventTypes } from '@babylonjs/core/Events/pointerEvents';
import { HighlightLayer } from '@babylonjs/core/Layers/highlightLayer';
import { Color3 } from '@babylonjs/core/Maths/math.color';
import { Matrix, Vector3 } from '@babylonjs/core/Maths/math.vector';
import type { Viewport } from '@babylonjs/core/Maths/math.viewport';
import type { Mesh } from '@babylonjs/core/Meshes/mesh';

import { Loader } from '@tt/loader';
import { Logger } from '@tt/logger';
import type { SimulationSceneBase } from '@tt/simulation';
import { EngineFactory, SimulationBase } from '@tt/simulation';
import type { CardGrid, CardState, UnknownActorState } from '@tt/states';
import { BASE_CAPABILITIES, can, Capability } from '@tt/rules';
import { ActorType, type SimulationStateSave } from '@tt/states';

import { UUIDv4, type Tuple } from '@tt/utils';
import { FLIP_KEYS, PICK_ITEM_KEYS, ROLL_KEYS, ROTATE_CCW_KEYS, ROTATE_CW_KEYS, SHUFFLE_KEYS } from '../config';
import { Bag, Card, ClientBase, Deck, TileStack } from './actors';
import { ClientActorBuilder } from './ClientActorBuilder';
import { SimulationScene } from './SimulationScene';

// A transferred hold has an identity and state before its mesh finishes loading.
type ActionTarget = Pick<ClientBase, 'guid' | '__state'>;

export interface SimulationCallbacks {
  onPickItem: (deck: Deck, dragId?: string) => void;
  onMoveActor: (actor: ActionTarget, position: Tuple<number, 2>) => void;
  onPickActor: (actor: ClientBase, dragId?: string) => void;
  onReleaseActor: (actor: Pick<ClientBase, 'guid'> & { cancel?: boolean }) => void;
  onRoll: (actor: ActionTarget) => void;
  onShuffle: (actor: ActionTarget) => void;
  onFlip: (actor: ActionTarget) => void;
  onCW: (actor: ActionTarget) => void;
  onCCW: (actor: ActionTarget) => void;
}

interface PendingSpawn {
  retry?: ReturnType<typeof setTimeout>;
  delay?: number;
  bagContents?: UnknownActorState[];
  stackSize?: number;
  cardGrid?: CardGrid;
  deck?: { grid: CardGrid; size: number; cards: CardState[] };
  position?: Tuple<number, 3>;
  rotation?: Tuple<number, 3>;
}

export class Simulation extends SimulationBase {
  static actorBuilder = ClientActorBuilder;

  private _hll: HighlightLayer;
  private _hoveredActor: ClientBase | null = null;
  private _pickedActor: ClientBase | null = null;
  private readonly _dragPrefix = UUIDv4() + '/';
  private _dragSequence = 0;
  private _lastIssuedDrag = 0;
  private _firstHoverDraw?: number;

  private nextDrag(): void {
    this._dragSequence = ++this._lastIssuedDrag;
    this._firstHoverDraw = undefined;
  }

  private get _dragId() {
    return this._dragPrefix + this._dragSequence;
  }

  private _heldContainerDraw?: { guid: string; dragId: string; released: boolean };
  private _removedPickGuid?: string;
  private _grabbedGuid?: string;
  private _pendingHold?: ActionTarget;
  private _pendingSpawns = new Map<string, PendingSpawn>();
  private _cursorPos: [number, number] = [0, 0];
  cbs: SimulationCallbacks;

  constructor(scene: SimulationSceneBase, cbs: SimulationCallbacks) {
    super();
    this.scene = scene;
    Loader.bindScene(scene);
    this.engine = scene.getEngine();
    this._hll = new HighlightLayer('hll', this.scene, {
      isStroke: true,
      blurVerticalSize: 0.1,
      blurHorizontalSize: 0.1,
    });
    this.cbs = cbs;
  }

  override dispose(): void {
    for (const token of this._pendingSpawns.values()) clearTimeout(token.retry);
    this._pendingSpawns.clear();
    super.dispose();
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
      sim.dispose();
      signal.throwIfAborted();
    }

    await Promise.all(
      (stateSave?.actorStates ?? []).map(async actorState => {
        try {
          if (can(actorState, Capability.CardFaces)) {
            return await sim.handleSpawnActor(actorState);
          }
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
      sim.dispose();
      signal.throwIfAborted();
    }

    sim._handlePick();
    sim._handleHoverHighlight();

    sim._bindAction(PICK_ITEM_KEYS, actor => sim._pickItem(actor));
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

  /** The held actor, including a drawn one whose mesh is still loading. */
  private get _held(): ActionTarget | undefined {
    return this._pickedActor ?? this._pendingHold;
  }

  private _pickItem(actor: ActionTarget) {
    const state = actor.__state as UnknownActorState;
    // Not can(): that is false for an empty container, and the server decides whether anything is left to draw.
    if (!BASE_CAPABILITIES[state.type].has(Capability.Container)) return;
    if (!can(state, Capability.HoldHandoff)) {
      this._heldContainerDraw =
        actor === this._held ? { guid: actor.guid, dragId: this._dragId, released: false } : undefined;
    }
    let dragId = this._dragId;
    if (!this._held) {
      // A request alone cannot displace a successful draw that is still loading.
      const sequence = ++this._lastIssuedDrag;
      this._firstHoverDraw ??= sequence;
      dragId = this._dragPrefix + sequence;
    }
    this.cbs.onPickItem?.(actor as unknown as Deck, dragId);
  }

  // A pick sent before the removal arrived can land on a redrawn card reusing
  // the same GUID. The server then holds a card this client never saw it pick.
  private _releaseRemovedPick() {
    const guid = this._removedPickGuid;
    this._removedPickGuid = undefined;
    // Spawned holds were already granted by the server. Only a grab can still be in flight.
    if (guid && guid === this._grabbedGuid) this.cbs.onReleaseActor({ guid, cancel: true });
  }

  private _handlePick() {
    this.scene.onPointerObservable.add(evt => {
      switch (evt.type) {
        case PointerEventTypes.POINTERDOWN: {
          if (evt.event.button !== 0) return;
          if (this._held) return;

          this._cursorPos = this.getCursor();
          this._removedPickGuid = undefined;
          this._pickedActor = this._pickActor();
          // A locked object can be hovered and drawn from, never grabbed.
          if (!this._pickedActor?.pickable) {
            this._pickedActor = null;
            return;
          }
          this.nextDrag();
          this._grabbedGuid = this._pickedActor.guid;
          this.cbs.onPickActor(this._pickedActor, this._dragId);
          break;
        }
        case PointerEventTypes.POINTERUP: {
          const held = this._held;
          if (!held && !this._removedPickGuid) return;
          // A depleted deck can disappear without a replacement before pointer-up.
          this._releaseRemovedPick();
          this.nextDrag();
          if (!held) return;
          if (this._heldContainerDraw?.guid === held.guid) this._heldContainerDraw.released = true;
          this.cbs.onReleaseActor(held);
          this._pendingHold = undefined;
          this._pickedActor = null;
          break;
        }
        case PointerEventTypes.POINTERMOVE: {
          const held = this._held;
          if (!held) return;
          const prevCursorPos = this._cursorPos;
          this._cursorPos = this.getCursor();

          const cursorDX = this._cursorPos[0] - prevCursorPos[0];
          const cursorDY = this._cursorPos[1] - prevCursorPos[1];
          this.cbs.onMoveActor(held, [cursorDX, cursorDY]);
        }
      }
    });
  }

  private _bindAction(key: string[], action: (actor: ActionTarget) => void) {
    this.scene.onKeyboardObservable.add(kbInfo => {
      const evt = kbInfo.event;
      if (key.includes(evt.code) && kbInfo.type === 1) {
        const target = this._held ?? this._pickActor();
        if (!target) return;
        action.call(target, target);
      }
    });
  }

  handleMoveActor(guid: string, position: Tuple<number, 3>) {
    const pending = this._pendingSpawns.get(guid);
    if (pending) pending.position = position;
    const actor = this.actors.find(a => a.guid === guid);
    if (actor) {
      (actor as unknown as ClientBase).move(...position);
    }
  }

  async handleSpawnActor(state: UnknownActorState) {
    await this._spawnActor(state, false);
  }

  async handleSpawnPickedActor(
    state: UnknownActorState,
    heldFromGuid?: string,
    fromContainerGuid?: string,
    dragId?: string,
  ) {
    // Tabs share a player code, but only the initiating tab controls a draw.
    if (dragId !== undefined && !dragId.startsWith(this._dragPrefix)) return this.handleSpawnActor(state);
    // Empty containers send no response. The first successful hover request
    // owns the gesture, even if a later request was already sent.
    if (dragId && this._firstHoverDraw !== undefined) {
      const sequence = Number(dragId.slice(this._dragPrefix.length));
      if (sequence >= this._firstHoverDraw && sequence <= this._lastIssuedDrag) {
        // A previous hover response may have finished loading since this request.
        // Leave its drag active so the stale-response path cancels the extra hold.
        if (!this._held) this._dragSequence = sequence;
        this._firstHoverDraw = undefined;
      }
    }
    // The same source can be grabbed again before the first spawn reaches us.
    // A prior deck release already followed its alias on the server. An independent
    // bag draw still needs its own release, without consuming the newer drag.
    if (dragId !== undefined && dragId !== this._dragId) {
      if (!heldFromGuid) this.cbs.onReleaseActor({ guid: state.guid, cancel: true });
      return this.handleSpawnActor(state);
    }
    // Tile draws and older bag responses only carry the gesture ID.
    // The active container can itself have been drawn from a bag.
    if (!heldFromGuid && !fromContainerGuid && dragId && this._heldContainerDraw?.dragId === dragId) {
      fromContainerGuid = this._heldContainerDraw.guid;
    }
    await this._spawnActor(state, true, heldFromGuid, fromContainerGuid);
  }

  private async _spawnActor(
    state: UnknownActorState,
    picked: boolean,
    heldFromGuid?: string,
    fromContainerGuid?: string,
    token: PendingSpawn = {},
  ) {
    const startingDrag = this._dragId;
    // Reserve the cursor before loading so a nested draw can take over.
    const containerDraw = picked && (can(state, Capability.HoldHandoff) || fromContainerGuid !== undefined);
    if (containerDraw) {
      const previous = this._held;
      const draw = this._heldContainerDraw?.guid === fromContainerGuid ? this._heldContainerDraw : undefined;
      if (draw?.released || (previous && (!draw || previous.guid !== fromContainerGuid))) {
        this.cbs.onReleaseActor({ guid: state.guid, cancel: true });
        return this.handleSpawnActor(state);
      }
      if (draw) draw.released = true;
      if (previous) this.cbs.onReleaseActor(previous);
      this._pickedActor = null;
      this._releaseRemovedPick();
      this._cursorPos = this.getCursor();
      this._pendingHold = { guid: state.guid, __state: state };
    } else if (
      heldFromGuid &&
      (this._removedPickGuid === heldFromGuid ||
        this._pickedActor?.guid === heldFromGuid ||
        this._pendingHold?.guid === heldFromGuid)
    ) {
      this._pickedActor = null;
      this._removedPickGuid = undefined;
      this._pendingHold = { guid: state.guid, __state: state };
    }
    clearTimeout(this._pendingSpawns.get(state.guid)?.retry);
    this._pendingSpawns.set(state.guid, token);
    try {
      const actor = await ClientActorBuilder.build(state, this.scene).catch((error: unknown) => {
        Logger.error(`Failed to spawn actor ${state.guid}: ${String(error)}`);
        return null;
      });
      if (this._pendingSpawns.get(state.guid) !== token) {
        actor?.dispose();
        return;
      }
      if (!actor && can(state, Capability.CardFaces)) {
        // Release any invisible hold now. Retry as an observer with the queued updates.
        const delay = token.delay ?? 1000;
        token.delay = Math.min(delay * 2, 30000);
        token.retry = setTimeout(() => {
          token.retry = undefined;
          if (!this.scene.isDisposed && this._pendingSpawns.get(state.guid) === token) {
            let latest = state;
            if (state.type === ActorType.DECK && token.deck) latest = { ...state, cards: token.deck.cards };
            if (state.type === ActorType.CARD && token.cardGrid) latest = { ...state, ...token.cardGrid };
            void this._spawnActor(latest, false, undefined, undefined, token);
          }
        }, delay);
      }
      if (actor && token.position) actor.move(...token.position);
      if (actor && token.rotation) actor.rotation = Vector3.FromArray(token.rotation);
      if (actor instanceof Deck && token.deck)
        await actor.rerenderDeck(token.deck.grid, token.deck.size, token.deck.cards);
      if (actor instanceof TileStack && token.stackSize !== undefined) actor.rerenderStack(token.stackSize);
      if (actor instanceof Bag && token.bagContents) actor.rerenderBag(token.bagContents);
      if (actor instanceof Card && token.cardGrid) await actor.rerenderCard(token.cardGrid);
      if (this._pendingSpawns.get(state.guid) !== token) return;
      const needsHold = containerDraw || !!heldFromGuid;
      // A loose draw can finish loading after the next gesture has already
      // reserved the cursor for another spawn.
      if (picked && !needsHold && (!actor || startingDrag !== this._dragId)) {
        this.cbs.onReleaseActor({ guid: state.guid, cancel: true });
        return;
      }
      if (actor && picked && (!needsHold || this._pendingHold?.guid === state.guid)) {
        if (!needsHold) this._cursorPos = this.getCursor();
        this._pickedActor = actor;
        this._pendingHold = undefined;
      }
    } finally {
      if (this._pendingSpawns.get(state.guid) === token) {
        if (!token.retry) this._pendingSpawns.delete(state.guid);
        // A missing mesh or texture must not leave the server holding an invisible card.
        if (this._pendingHold?.guid === state.guid) {
          this._pendingHold = undefined;
          this.nextDrag();
          this.cbs.onReleaseActor({ guid: state.guid, cancel: true });
        }
      }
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
    const pending = this._pendingSpawns.get(guid);
    if (pending) pending.stackSize = size;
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
    clearTimeout(this._pendingSpawns.get(guid)?.retry);
    this._pendingSpawns.delete(guid);
    if (this._pickedActor?.guid === guid || this._pendingHold?.guid === guid) {
      this._removedPickGuid = guid;
      this._pendingHold = undefined;
      this._pickedActor = null;
    }
    const actor = this.actors.find(a => a.guid === guid);
    if (!actor) return;

    if (this._hoveredActor?.guid === guid) {
      this.unhighlightActor(this._hoveredActor);
      this._hoveredActor = null;
    }

    actor.dispose();
  }
}
