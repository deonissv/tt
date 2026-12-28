import type { Transformation } from '@tt/states';

/**
 * A card's face points down when its local up axis flips below the table
 * plane. With Babylon's yaw-pitch-roll order the up axis Y component is
 * cos(pitch) * cos(roll), multiplied by Y scale for mirrored saves. This is the
 * serialized-state equivalent of the
 * world-up test the live draw path performs on actors.
 */
export function facePointsDown(state: { transformation?: Transformation }): boolean {
  const rotation = state.transformation?.rotation;
  const [x, , z] = rotation ?? [0, 0, 0];
  const scaleY = state.transformation?.scale?.[1] ?? 1;
  return Math.cos(x) * Math.cos(z) * scaleY < 0;
}

/** A mirrored Y scale reverses local up. Compensate with a half-turn about local Z. */
export function cardPose(deck: Transformation | undefined, scale: Transformation['scale']): Transformation | undefined {
  if (!scale) return deck;
  const [pitch, yaw, roll] = deck?.rotation ?? [0, 0, 0];
  const mirrored = (deck?.scale?.[1] ?? 1) * scale[1] < 0;
  return { ...deck, scale, rotation: [pitch, yaw, mirrored ? roll + Math.PI : roll] };
}
