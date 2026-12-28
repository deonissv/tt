import type { HavokPlugin } from '@babylonjs/core';
import type { HavokPhysicsWithBindings, HP_BodyId } from '@babylonjs/havok';
import {
  PhysicsBody,
  PhysicsMotionType,
  PhysicsShapeMesh,
  Quaternion,
  ShapeCastResult,
  Vector3,
  type Mesh,
  type Vector2,
} from '@babylonjs/core';

import { SharedBase } from '@tt/actors';
import { can, Capability } from '@tt/rules';
import type { SimulationSceneBase } from '@tt/simulation';
import type { ActorBaseState, ActorStateUpdate, Transformation, UnknownActorState } from '@tt/states';
import { facePointsDown } from '../card-orientation';
import { alignToAxis, flip, move, pick, release, rotate, suspend } from '../behaviors/transform';

const CONVERGED_ROTATION_RADIANS = 0.005;
const HOVERED_ROTATION_STEP_RADIANS = 0.2;
const HOVERED_SETTLE_FRAMES = 10;

// Babylon snaps near-vertical pitch to a right angle, losing which face is up.
// Preserve the yaw-pitch-roll decomposition until the actual singularity.
function cardRotation(rotation: Quaternion): [number, number, number] {
  const angles = rotation.toEulerAngles();
  if (Math.abs(angles.x) !== Math.PI / 2) return angles.asArray();
  const { x, y, z, w } = rotation;
  const upY = w * w + y * y - x * x - z * z;
  const rightY = 2 * (x * y + z * w);
  const cosPitch = Math.hypot(upY, rightY);
  if (cosPitch < Number.EPSILON) return angles.asArray();
  return [
    Math.atan2(2 * (x * w - y * z), cosPitch),
    Math.atan2(2 * (z * x + y * w), w * w + z * z - x * x - y * y),
    Math.atan2(rightY, upY),
  ];
}

export class ServerBase<T extends ActorBaseState = ActorBaseState> extends SharedBase<T> {
  defaultY: number;
  obstacleHeight: number | null = null;

  __targetPosition: Vector2 | null = null;
  __targetRotation: Quaternion | null = null;
  __hoverAnchor: Vector3 | null = null;
  private __hoverSettled = 0;

  flipped = false;
  flipOffset = 0;
  pickHeight = 0;
  holdOwner?: symbol;
  dragId?: string;
  heldFromGuid?: string;
  bagDraw?: { readonly guid: string };

  shapeLocalResult = new ShapeCastResult();
  hitWorldResult = new ShapeCastResult();

  constructor(state: T, modelMesh: Mesh, colliderMesh?: Mesh) {
    super(state, modelMesh, colliderMesh);

    const body = new PhysicsBody(this, PhysicsMotionType.DYNAMIC, state.sleeping === true, this._scene);
    body.shape = new PhysicsShapeMesh(this.__model, this._scene);
    body.shape.material.restitution = 0;

    this.body = this.physicsBody!;
    this.body.setMassProperties({
      mass: 50,
      inertia: Vector3.FromArray([0.3, 0.3, 0.3]),
      inertiaOrientation: Quaternion.Identity(),
    });
    this.body.shape!.material.restitution = 1;
    this.body.shape!.material.friction = 1;

    const transformObserver = this._scene.onAfterPhysicsObservable.add(() => this.updateTransformTarget());
    this.onDisposeObservable.addOnce(() => {
      this._scene.onAfterPhysicsObservable.remove(transformObserver);
      this.scene.journal.mark(this.guid);
    });
    this.body.setCollisionCallbackEnabled(true);
    this.body.disablePreStep = false;
    this._setTransformations(state.transformation);
    // Keep Havok from rounding nearly vertical cards to face-up during Euler synchronization.
    if (this.hasCardFaces && !this.rotationQuaternion) {
      const orientation = this.rotation.toQuaternion();
      if (Math.abs(orientation.toEulerAngles().x) === Math.PI / 2) this.rotationQuaternion = orientation;
    }
    this._forceUpdate();

    this.defaultY = this.body.getBoundingBox().extendSize.y;
    this.flipOffset = this.getFlipOffset();

    if (state.locked) this.lock();
    this.scene.journal.mark(this.guid);
  }

  override updateState(update: ActorStateUpdate): void {
    super.updateState(update);
    this.scene.journal.mark(this.guid);
  }

  override dispose(doNotRecurse?: boolean, disposeMaterialAndTextures?: boolean): void {
    this.clearHeldGuid();
    // Babylon clears the body’s shape during disposal. Each actor owns its current shape.
    const shape = this.body.shape;
    super.dispose(doNotRecurse, disposeMaterialAndTextures);
    shape?.dispose();
  }

  // Reads the stored state directly: toState() needs the transformation that depends on this.
  get hasCardFaces(): boolean {
    return can(this.__state as UnknownActorState, Capability.CardFaces);
  }

  override get transformation(): Required<Transformation> {
    const transform = super.transformation;
    // Without an initial Euler rotation Havok updates only the quaternion.
    // Draws, saves and visibility checks must agree on which face is up.
    if (this.rotationQuaternion && this.hasCardFaces) {
      transform.rotation = cardRotation(this.rotationQuaternion);
    }
    return transform;
  }

  override toStateUpdate(previous?: ActorBaseState): ActorStateUpdate | null {
    let update = super.toStateUpdate(previous);
    if (!previous || !this.hasCardFaces) return update;
    // A turn below the movement threshold can still change the next draw.
    const transformation = this.transformation;
    if (facePointsDown(previous) !== facePointsDown({ transformation })) {
      update = {
        ...update,
        guid: this.guid,
        transformation: { ...update?.transformation, rotation: transformation.rotation },
      };
    }
    const sleeping = this.sleeping;
    if (sleeping === (previous.sleeping ?? false)) return update;
    return { ...update, guid: this.guid, sleeping };
  }

  get heldHeight(): number {
    return this.pickHeight + this.defaultY * (this.flipped ? 3 : 1);
  }

  continueHoverFrom(source: ServerBase): void {
    if (!source.__hoverAnchor || source.picked !== null) return;
    suspend(this);
    this.__hoverAnchor = source.__hoverAnchor.clone();
    this.__hoverSettled = source.__hoverSettled;
  }

  private updateTransformTarget() {
    if (this.picked === null) {
      if (this.__targetRotation !== null) {
        if (this.__hoverAnchor === null) {
          suspend(this);
          // Clear the swept geometry, including thin and off-center meshes.
          const bounds = this.body.getBoundingBox();
          // Rotating at table height can leave thin or off-center meshes embedded in the table.
          const radius = Math.max(...bounds.vectorsWorld.map(point => Vector3.Distance(this.position, point)));
          this.__hoverAnchor = this.position.add(new Vector3(0, 2 * radius + 0.05, 0));
          this.__hoverSettled = 0;
        }

        if (Vector3.Distance(this.position, this.__hoverAnchor) > 0.01) {
          this.body.setTargetTransform(this.__hoverAnchor, this.physicsRotation);
          return;
        }

        const dot = Math.abs(Quaternion.Dot(this.physicsRotation, this.__targetRotation));
        const angle = 2 * Math.acos(Math.min(1, dot));
        let goal = this.__targetRotation;
        if (angle >= CONVERGED_ROTATION_RADIANS) {
          const fraction = Math.min(1, HOVERED_ROTATION_STEP_RADIANS / angle);
          goal = Quaternion.Slerp(this.physicsRotation, this.__targetRotation, fraction);
          this.__hoverSettled = 0;
        } else if (++this.__hoverSettled >= HOVERED_SETTLE_FRAMES) {
          this.release();
          return;
        }
        this.body.setTargetTransform(this.__hoverAnchor, goal);
      }
      return;
    }

    if (this.__targetPosition !== null) {
      let upHeight = this.heldHeight;

      this.shapeLocalResult.reset();
      this.hitWorldResult.reset();

      this.hk.shapeCast(
        {
          shape: this.body.shape!,
          startPosition: this.position,
          endPosition: this.position.add(new Vector3(0, -999, 0)),
          shouldHitTriggers: true,
          rotation: this.physicsRotation,
          ignoreBody: this.body,
        },
        this.shapeLocalResult,
        this.hitWorldResult,
      );

      if (this.shapeLocalResult.hasHit && this.hitWorldResult.hasHit) {
        upHeight += Math.max(0, this.hitWorldResult.hitPoint.y);
      } else {
        this.obstacleHeight = null;
      }
      const pos = new Vector3(this.__targetPosition.x, upHeight, this.__targetPosition.y);
      this.body.setTargetTransform(pos, this.__targetRotation ?? this.physicsRotation);
    }
  }

  get physicsRotation(): Quaternion {
    // Decomposing a mirrored world matrix moves the reflection to Y. Root
    // cards and decks must use the same local orientation as their saved pose.
    if (this.hasCardFaces) {
      return this.rotationQuaternion?.clone() ?? this.rotation.toQuaternion();
    }
    return this.absoluteRotationQuaternion;
  }

  get hk(): HavokPlugin {
    return this.scene._physicsEngine?.getPhysicsPlugin() as HavokPlugin;
  }

  get sleeping(): boolean {
    // Havok can briefly report sleep between drag updates.
    if (this.picked !== null) return false;
    const havok = global.havok as HavokPhysicsWithBindings;
    const data = this.body._pluginData as { hpBodyId: HP_BodyId };
    return havok.HP_Body_GetActivationState(data.hpBodyId)[1] === havok.ActivationState.INACTIVE;
  }

  get scene(): SimulationSceneBase {
    return this._scene as SimulationSceneBase;
  }

  getPickRotation(): Quaternion {
    return alignToAxis(this.physicsRotation, Vector3.Up());
  }

  isActive(): boolean {
    if (this.picked !== null || this.__targetPosition !== null || this.__targetRotation !== null) return true;

    // A velocity cutoff would miss slow drift before Havok puts the body to sleep.
    if (this.body.getMotionType() === PhysicsMotionType.DYNAMIC) return !this.sleeping;
    return this.body.getLinearVelocity().lengthSquared() > 0 || this.body.getAngularVelocity().lengthSquared() > 0;
  }

  pick(clientId: string, pickHeight: number, heldFromGuid?: string, dragId?: string) {
    if (this.picked !== null) return;
    pick(this, clientId, pickHeight, () => this.getPickRotation());
    this.dragId = dragId;
    if (heldFromGuid) this.continueHoldFrom(heldFromGuid);
  }

  /** Releases a hold whose drawn card is still loading. Returns false when there is none. */
  releasePendingDraw(): boolean {
    return false;
  }

  continueHoldFrom(guid: string) {
    this.clearHeldGuid();
    this.heldFromGuid = guid;
    this.scene.reserveGUID(guid);
  }

  private clearHeldGuid() {
    if (this.heldFromGuid) this.scene.releaseGUID(this.heldFromGuid);
    this.heldFromGuid = undefined;
  }

  release() {
    this.holdOwner = undefined;
    this.dragId = undefined;
    this.bagDraw = undefined;
    this.clearHeldGuid();
    release(this);
  }

  move(dx: number, dy: number) {
    move(this, dx, dy);
  }

  getFlipOffset() {
    const bbox = this.body.getBoundingBox();
    const center = this.body.getObjectCenterWorld().y;
    const lCenter = (bbox.maximumWorld.y + bbox.minimumWorld.y) / 2;
    const offset = lCenter - center;
    return 2 * offset;
  }

  flip() {
    flip(this);
  }

  rotateCW(rotationAngle: number) {
    rotate(this, rotationAngle);
  }

  rotateCCW(rotationAngle: number) {
    rotate(this, -rotationAngle);
  }

  lock() {
    this.model.isPickable = false;
    this.body.setMotionType(0);
  }
}
