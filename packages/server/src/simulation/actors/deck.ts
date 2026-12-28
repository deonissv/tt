import { PhysicsShapeMesh, Quaternion, Vector3, type Mesh, type Vector2 } from '@babylonjs/core';
import { Loader } from '@tt/loader';
import { containerSize } from '@tt/rules';
import type { CardState, DeckState } from '@tt/states';
import { shuffle as shuffleItems } from '@tt/utils';
import {
  releaseSlot,
  reserveReturn,
  reserveSlot,
  restoreSlot,
  spawnDrawnItem,
  type ReservedSlot,
} from '../behaviors/container';
import {
  dropActor,
  normalizeDeck,
  pendingDropTarget,
  retryDeckDrop,
  transferredRotation,
  transferRotation,
} from '../behaviors/card-deck';
import { AssetsManager } from './assets-manager';
import { getCardWidthScale, getFaceAspectRatio } from './card';
import { ServerBase } from './serverBase';

export class Deck extends ServerBase<DeckState> {
  deferredDrop?: { target: ServerBase; height?: number };
  private pendingHandoff?: {
    drag: Vector2;
    destination: Vector2;
    dropRotation?: Quaternion;
    returnSlot?: ReservedSlot;
    dropTarget?: ServerBase | null;
    rollbackTarget?: ServerBase | null;
    rotation: Quaternion;
    flipped: boolean;
  };

  override pick(...args: Parameters<ServerBase['pick']>): void {
    if (this.picked === null) {
      this.pendingHandoff = undefined;
      this.deferredDrop = undefined;
    }
    super.pick(...args);
  }

  override move(dx: number, dy: number): void {
    const pending = this.pendingHandoff;
    if (pending?.drag === this.__targetPosition) {
      pending.destination.addInPlaceFromFloats(dx, dy);
      return;
    }
    super.move(dx, dy);
  }

  override flip(): void {
    const pending = this.pendingHandoff;
    if (pending?.drag !== this.__targetPosition) {
      this.pendingHandoff = undefined;
      return super.flip();
    }
    pending.rotation.multiplyInPlace(Quaternion.RotationAxis(Vector3.Right(), Math.PI));
    pending.flipped = !pending.flipped;
  }

  override rotateCW(angle: number): void {
    const pending = this.pendingHandoff;
    if (pending?.drag !== this.__targetPosition) {
      this.pendingHandoff = undefined;
      return super.rotateCW(angle);
    }
    pending.rotation.multiplyInPlace(Quaternion.RotationAxis(Vector3.Up(), angle));
  }

  override rotateCCW(angle: number): void {
    this.rotateCW(-angle);
  }

  override releasePendingDraw(): boolean {
    const pending = this.pendingHandoff;
    if (pending?.drag !== this.__targetPosition) return false;
    const { x, y: z } = pending.destination;
    pending.dropTarget = pendingDropTarget(this, x, z, 'card');
    // On failure the deck itself drops, so it cannot be its own support.
    pending.rollbackTarget = pendingDropTarget(this, x, z, 'deck');
    pending.dropRotation = (this.__targetRotation ?? this.physicsRotation).clone();
    this.release();
    const target = pending.dropTarget;
    if (target instanceof Deck) {
      target.model.computeWorldMatrix(true);
      pending.returnSlot = reserveReturn(target, this, target.model.up.y > 0);
    }
    return true;
  }

  constructor(state: DeckState, model: Mesh) {
    model.scaling.x = getCardWidthScale(state.cards.at(-1));
    super(state, model);
  }

  get size(): number {
    return containerSize(this.toState()) ?? 0;
  }

  getPickRotation(): Quaternion {
    return this.physicsRotation;
  }

  static async fromState(state: DeckState): Promise<Deck | null> {
    const model = await Loader.loadMesh(AssetsManager.CARD_MODEL_URL);

    if (!model) {
      return null;
    }

    model.scaling.y = state.cards.length;

    // Keep every face's dimensions available when drawing or shuffling changes
    // which card determines the deck's rendered width.
    const cards = await Promise.all(
      state.cards.map(async card => {
        const faceAspectRatio = await getFaceAspectRatio(card);
        return { ...card, faceAspectRatio };
      }),
    );
    return new this({ ...state, cards }, model);
  }

  async pickItem(
    clientId: string,
    pickHeight: number,
    dragId?: string,
    owner?: symbol,
    connected: () => boolean = () => true,
  ): Promise<ServerBase | null> {
    const state = this.toState();
    if (this.isDisposed() || state.cards.length < 1) return null;
    // Each pick creates a new position vector. Dragging updates it in place.
    const heldByDrawer = () => this.picked === clientId && (!this.holdOwner || this.holdOwner === owner);
    const originalDrag = heldByDrawer() ? this.__targetPosition : null;
    if (originalDrag && this.pendingHandoff?.drag === originalDrag) return null;
    // A handoff can apply a flip before the next render refreshes the mesh.
    this.model.computeWorldMatrix(true);
    const faceUp = this.model.up.y > 0;
    const child = structuredClone(faceUp ? state.cards.at(-1)! : state.cards.at(0)!);
    const cards = structuredClone(faceUp ? state.cards.slice(0, -1) : state.cards.slice(1));
    const slot = reserveSlot(this, state.cards.length, faceUp);
    this.replaceCards(cards);
    const handoff: Deck['pendingHandoff'] = originalDrag
      ? { drag: originalDrag, destination: originalDrag.clone(), rotation: Quaternion.Identity(), flipped: false }
      : undefined;
    if (handoff) this.pendingHandoff = handoff;
    const restoreCard = (card: CardState): void => {
      const current = [...this.toState().cards];
      current.splice(restoreSlot(slot), 0, card);
      this.replaceCards(current);
    };
    try {
      let drawn: ServerBase | null = null;
      try {
        drawn = await spawnDrawnItem(
          this,
          child,
          clientId,
          pickHeight,
          () => {
            restoreCard(child);
            if (this.__targetPosition === handoff?.drag) {
              handoff.drag.copyFrom(handoff.destination);
              this.__targetRotation = (this.__targetRotation ?? this.physicsRotation).multiply(handoff.rotation);
              if (handoff.flipped) this.flipped = !this.flipped;
            }
          },
          originalDrag ? this.dragId : dragId,
        );
      } finally {
        // A deferred drop may target this deck. Other draws keep their own reservations.
        releaseSlot(this, slot);
        // A failed draw leaves the deck as the original gesture's drop object.
        if (!drawn && handoff?.dropRotation && this.pendingHandoff === handoff) {
          this.__targetPosition = handoff.destination;
          this.__targetRotation = handoff.dropRotation.multiply(handoff.rotation);
          if (handoff.flipped) this.flipped = !this.flipped;
          const slot = handoff.rollbackTarget === handoff.dropTarget ? handoff.returnSlot : undefined;
          dropActor(this, handoff.rollbackTarget, slot);
        }
      }
      if (drawn) drawn.holdOwner = owner;
      if (drawn && (originalDrag || heldByDrawer())) {
        if (handoff?.dropRotation) {
          drawn.__targetPosition = handoff.destination;
          drawn.__targetRotation = transferredRotation(this, drawn, handoff.dropRotation).multiply(handoff.rotation);
          drawn.flipped = handoff.flipped;
          dropActor(drawn, handoff.dropTarget, handoff.returnSlot);
        } else if (this.__targetPosition === handoff?.drag) {
          // Until the client receives the spawn, it still addresses the deck.
          drawn.continueHoldFrom(this.guid);
          drawn.holdOwner = this.holdOwner;
          drawn.bagDraw = this.bagDraw;
          drawn.__targetPosition = handoff.destination;
          this.computeWorldMatrix(true);
          drawn.rotationQuaternion = transferredRotation(this, drawn, this.physicsRotation);
          drawn.computeWorldMatrix(true);
          transferRotation(this, drawn);
          const target = this.__targetRotation ?? this.physicsRotation;
          drawn.__targetRotation = transferredRotation(this, drawn, target).multiply(handoff.rotation);
          if (handoff.flipped) drawn.flipped = !drawn.flipped;
          this.release();
        } else {
          // The player released or started another drag during the build.
          drawn.release();
        }
      }
      // Normalizing the remainder can await metadata across several broadcasts.
      if (drawn?.picked === clientId && !connected()) drawn.release();
      return drawn;
    } finally {
      if (this.pendingHandoff === handoff) this.pendingHandoff = undefined;
      const target = handoff?.dropTarget;
      if (target instanceof Deck && target !== this && handoff?.returnSlot) {
        releaseSlot(target, handoff.returnSlot);
        retryDeckDrop(target);
        await normalizeDeck(target);
      }
      retryDeckDrop(this);
      await normalizeDeck(this);
    }
  }

  shuffle() {
    const cards = structuredClone(this.toState().cards);
    shuffleItems(cards);
    this.replaceCards(cards);
  }

  replaceCards(cards: CardState[]): void {
    this.updateState({ guid: this.guid, cards });
    this.resizeToCards(cards);
  }

  private resizeToCards(cards: CardState[]): void {
    const width = getCardWidthScale(cards.at(-1));
    if (this.model.scaling.x === width && this.model.scaling.y === cards.length) return;
    this.model.scaling.x = width;
    this.model.scaling.y = cards.length;
    // Empty decks are removed after pending draws settle. Avoid a degenerate shape.
    if (cards.length === 0) return;

    // Havok bakes mesh scaling when the shape is constructed.
    const previousShape = this.body.shape!;
    const shape = new PhysicsShapeMesh(this.model, this.scene);
    shape.material = previousShape.material;
    shape.isTrigger = previousShape.isTrigger;
    shape.filterMembershipMask = previousShape.filterMembershipMask;
    shape.filterCollideMask = previousShape.filterCollideMask;
    this.body.shape = shape;
    previousShape.dispose();
    this.defaultY = this.body.getBoundingBox().extendSize.y;
    this.flipOffset = this.getFlipOffset();
  }
}
