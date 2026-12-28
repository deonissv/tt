import { PhysicsActivationControl, Quaternion, Vector2, Vector3 } from '@babylonjs/core';
import { PRECISION_EPSILON } from '@tt/utils';
import type { ServerBase } from '../actors';

export function alignToAxis(quaternion: Quaternion, target: Vector3): Quaternion {
  // An upright die face has a zero rotation, which cannot define a rotation axis.
  if (target.lengthSquared() === 0) return quaternion;
  const current = Vector3.Up().applyRotationQuaternion(quaternion);
  target.normalize();

  if (Vector3.Distance(current, target) < PRECISION_EPSILON) return quaternion;
  if (Vector3.Distance(current, target.scale(-1)) < PRECISION_EPSILON) {
    const perpendicular = Vector3.Cross(current, Vector3.Right());
    if (perpendicular.length() < PRECISION_EPSILON) perpendicular.copyFromFloats(0, 0, 1);
    return Quaternion.RotationAxis(perpendicular, Math.PI).multiply(quaternion);
  }

  const axis = Vector3.Cross(current, target).normalize();
  const angle = Math.acos(Vector3.Dot(current, target));
  return Quaternion.RotationAxis(axis, angle).multiply(quaternion).normalize();
}

/** Lift an actor out of normal physics so it can follow a target transform. */
export function suspend(actor: ServerBase): void {
  actor.body.setLinearVelocity(Vector3.Zero());
  actor.body.setAngularVelocity(Vector3.Zero());
  // The lift target is set after the next physics step. Until then, a trigger
  // must not fall into the surface it was resting on.
  actor.body.setGravityFactor(0);
  actor.hk.setActivationControl(actor.body, PhysicsActivationControl.ALWAYS_ACTIVE);
  actor.body.setCollisionCallbackEnabled(false);
  actor.body.shape!.isTrigger = true;
}

export function pick(actor: ServerBase, clientId: string, pickHeight: number, getRotation: () => Quaternion): void {
  if (actor.picked) return;

  suspend(actor);
  actor.pickHeight = pickHeight;
  actor.__targetPosition = new Vector2(actor.position.x, actor.position.z);
  actor.__hoverAnchor = null;

  actor.__targetRotation = getRotation();
  actor.picked = clientId;
  actor.scene.journal.mark(actor.guid);
}

export function release(actor: ServerBase): void {
  const rotation = actor.__targetRotation ?? actor.physicsRotation;
  // Apply the held orientation before the next step so the card drops without spin.
  if (actor.__targetRotation) {
    if (actor.hasCardFaces) {
      // Euler conversion can lose which face is up near a vertical pitch.
      actor.rotationQuaternion = rotation.clone();
      actor.computeWorldMatrix(true);
    } else {
      actor.rotation = rotation.toEulerAngles();
    }
    actor._forceUpdate();
  }
  actor.body.setTargetTransform(actor.position, rotation);
  actor.body.setLinearVelocity(Vector3.Zero());
  actor.body.setAngularVelocity(Vector3.Zero());
  actor.body.setGravityFactor(1);
  actor.hk.setActivationControl(actor.body, PhysicsActivationControl.SIMULATION_CONTROLLED);
  actor.picked = null;
  actor.pickHeight = 0;
  actor.__targetPosition = null;
  actor.__targetRotation = null;
  actor.__hoverAnchor = null;
  actor.body.setCollisionCallbackEnabled(true);
  actor.body.shape!.isTrigger = false;
  actor.scene.journal.mark(actor.guid);
}

export function move(actor: ServerBase, dx: number, dy: number): void {
  actor.__targetPosition?.addInPlaceFromFloats(dx, dy);
  actor.scene.journal.mark(actor.guid);
}

function nextTurnBase(actor: ServerBase): Quaternion {
  // A card can receive more input before physics applies a handoff or a previous turn.
  if (actor.picked === null || actor.hasCardFaces) {
    return actor.__targetRotation ?? actor.physicsRotation;
  }
  return actor.physicsRotation;
}

export function flip(actor: ServerBase): void {
  const rotation = Quaternion.RotationAxis(Vector3.Right(), Math.PI);
  const current = nextTurnBase(actor);
  actor.__targetRotation = current.multiply(rotation);
  actor.flipped = !actor.flipped;
  actor.scene.journal.mark(actor.guid);
}

export function rotate(actor: ServerBase, angle: number): void {
  const current = nextTurnBase(actor);
  actor.__targetRotation = current.multiply(Quaternion.RotationAxis(Vector3.Up(), angle));
  actor.scene.journal.mark(actor.guid);
}
