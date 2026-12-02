import type { HavokPlugin } from '@babylonjs/core';
import type { HavokPhysicsWithBindings, HP_BodyId } from '@babylonjs/havok';
import {
  PhysicsActivationControl,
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
import type { SimulationSceneBase } from '@tt/simulation';
import type { ActorBaseState, ActorStateUpdate } from '@tt/states';
import { alignToAxis, flip, move, pick, release, rotate } from '../behaviors/transform';

// A hovered actor pursues its target orientation in small steps until this
// close to it, then is held briefly so residual velocities drain before the
// physics body is dropped back onto the table.
const CONVERGED_ROTATION_RADIANS = 0.005;
const HOVERED_ROTATION_STEP_RADIANS = 0.2;
const HOVERED_SETTLE_FRAMES = 10;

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
      // centerOfMass: Vector3.Zero(),
      // inertia: Vector3.Zero(),
      inertia: Vector3.FromArray([0.3, 0.3, 0.3]),
      inertiaOrientation: Quaternion.Identity(),
    });
    this.body.shape!.material.restitution = 1;
    this.body.shape!.material.friction = 1;

    const transformObserver = this._scene.onAfterPhysicsObservable.add(() => this.updateTransformTarget());
    this.onDisposeObservable.add(() => {
      this._scene.onAfterPhysicsObservable.remove(transformObserver);
      this.scene.journal.mark(this.guid);
    });
    this.body.setCollisionCallbackEnabled(true);
    this.body.disablePreStep = false;
    this._setTransformations(state.transformation);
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

  private updateTransformTarget() {
    if (this.picked === null) {
      // Flip and rotate actions also target a hovered actor that is not held.
      // The actor is lifted like a held flip because rotating at surface
      // contact leaves the body without a clean landing contact.
      if (this.__targetRotation !== null) {
        if (this.__hoverAnchor === null) {
          this.body.setLinearVelocity(Vector3.Zero());
          this.body.setAngularVelocity(Vector3.Zero());
          this.body.setGravityFactor(0);
          this.hk.setActivationControl(this.body, PhysicsActivationControl.ALWAYS_ACTIVE);
          this.body.setCollisionCallbackEnabled(false);
          this.body.shape!.isTrigger = true;
          // Clear the swept geometry, including thin and off-center meshes.
          const bounds = this.body.getBoundingBox();
          const radius = Math.max(...bounds.vectorsWorld.map(point => Vector3.Distance(this.position, point)));
          this.__hoverAnchor = this.position.add(new Vector3(0, 2 * radius + 0.05, 0));
          this.__hoverSettled = 0;
        }

        // Finish lifting before rotating so the mesh clears the table.
        if (Vector3.Distance(this.position, this.__hoverAnchor) > 0.01) {
          this.body.setTargetTransform(this.__hoverAnchor, this.absoluteRotationQuaternion);
          return;
        }

        const dot = Math.abs(Quaternion.Dot(this.absoluteRotationQuaternion, this.__targetRotation));
        const angle = 2 * Math.acos(Math.min(1, dot));
        let goal = this.__targetRotation;
        if (angle >= CONVERGED_ROTATION_RADIANS) {
          const fraction = Math.min(1, HOVERED_ROTATION_STEP_RADIANS / angle);
          goal = Quaternion.Slerp(this.absoluteRotationQuaternion, this.__targetRotation, fraction);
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
      let upHeight = this.defaultY + this.pickHeight;
      if (this.flipped) upHeight += 2 * this.defaultY;

      this.shapeLocalResult.reset();
      this.hitWorldResult.reset();

      this.hk.shapeCast(
        {
          shape: this.body.shape!,
          startPosition: this.position,
          endPosition: this.position.add(new Vector3(0, -999, 0)),
          shouldHitTriggers: true,
          rotation: this.absoluteRotationQuaternion,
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
      this.body.setTargetTransform(pos, this.__targetRotation ?? this.absoluteRotationQuaternion);
    }
  }

  get hk(): HavokPlugin {
    return this.scene._physicsEngine?.getPhysicsPlugin() as HavokPlugin;
  }

  get sleeping(): boolean {
    // A held actor is under active control (per-frame target transforms keep
    // re-activating the body), so its activation bit would flap between
    // poller samples; report it awake while held.
    if (this.picked !== null) return false;
    // Babylon exposes startAsleep but not the current activation state. Keep
    // the Havok body lookup here so snapshots record real sleep, not velocity.
    const havok = global.havok as HavokPhysicsWithBindings;
    const data = this.body._pluginData as { hpBodyId: HP_BodyId };
    return havok.HP_Body_GetActivationState(data.hpBodyId)[1] === havok.ActivationState.INACTIVE;
  }

  get scene(): SimulationSceneBase {
    return this._scene as SimulationSceneBase;
  }

  getPickRotation(): Quaternion {
    return alignToAxis(this.absoluteRotationQuaternion, Vector3.Up());
  }

  /**
   * Whether this actor can still produce a pose or state change on its own:
   * held (target transform active) or physics still settling. Change tracking
   * treats activity like a journal mark, with one trailing update after rest.
   */
  isActive(): boolean {
    if (this.picked !== null || this.__targetPosition !== null || this.__targetRotation !== null) return true;

    // Tiny velocities still accumulate visible motion. Only Havok sleep ends
    // activity; a velocity cutoff can miss slow drift before the body sleeps.
    if (this.body.getMotionType() === PhysicsMotionType.DYNAMIC) return !this.sleeping;
    return this.body.getLinearVelocity().lengthSquared() > 0 || this.body.getAngularVelocity().lengthSquared() > 0;
  }

  pick(clientId: string, pickHeight: number) {
    pick(this, clientId, pickHeight, () => this.getPickRotation());
  }

  release() {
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
