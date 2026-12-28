import type { Quaternion } from '@babylonjs/core';
import type { Mesh } from '@babylonjs/core/Meshes/mesh';
import { CARD_MODEL_WIDTH, CardMixin } from '@tt/actors';
import { Loader } from '@tt/loader';
import type { SimulationSceneBase } from '@tt/simulation';
import type { CardState } from '@tt/states';
import { isPositiveFinite, type Constructor } from '@tt/utils';
import { imageSize } from 'image-size';
import { AssetsManager } from './assets-manager';
import { ServerBase } from './serverBase';

const faceDimensions = new WeakMap<object, { width: number; height: number }>();
const FACE_METADATA_TIMEOUT_MS = 5_000;
// A dead image link must not hold up every draw. Later attempts only wait for a prompt recovery.
const FACE_METADATA_RETRY_MS = 250;
const unavailableFaces = new Set<string>();

export function getCardWidthScale(state?: Pick<CardState, 'faceAspectRatio'>): number {
  const ratio = state?.faceAspectRatio;
  return CARD_MODEL_WIDTH * (isPositiveFinite(ratio) ? ratio : 1);
}

// Validate even late responses so the next draw never reuses a failed decode.
async function loadFaceDimensions(url: string): Promise<{ width: number; height: number } | null> {
  const face = await Loader.fetchFile(url);
  if (!face) return null;
  const cached = faceDimensions.get(face);
  if (cached) return cached;
  try {
    const dimensions = imageSize(Buffer.from(face.url.slice(face.url.indexOf(',') + 1), 'base64'));
    if (dimensions.width > 0 && dimensions.height > 0) {
      faceDimensions.set(face, dimensions);
      return dimensions;
    }
  } catch {
    // Invalid image data can arrive in an otherwise successful response.
  }
  face.invalidate?.();
  return null;
}

export async function getFaceAspectRatio(state: CardState): Promise<number> {
  const saved = state.faceAspectRatio;
  const fallback = isPositiveFinite(saved) ? saved : 1;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    const dimensions = await Promise.race([
      loadFaceDimensions(state.faceURL),
      new Promise<null>(resolve => {
        const delay = unavailableFaces.has(state.faceURL) ? FACE_METADATA_RETRY_MS : FACE_METADATA_TIMEOUT_MS;
        timeout = setTimeout(() => resolve(null), delay);
      }),
    ]);
    if (!dimensions) {
      unavailableFaces.add(state.faceURL);
      return fallback;
    }
    unavailableFaces.delete(state.faceURL);
    const ratio = dimensions.width / state.cols / (dimensions.height / state.rows);
    return isPositiveFinite(ratio) ? ratio : fallback;
  } catch {
    // Missing image metadata must not prevent the card's mesh from spawning.
    unavailableFaces.add(state.faceURL);
    return fallback;
  } finally {
    clearTimeout(timeout);
  }
}

class CardBase extends ServerBase<CardState> {
  override toState<T extends typeof this>(): T['__state'] {
    return { ...super.toState<T>(), name: this.__state.name };
  }

  constructor(state: CardState, model: Mesh) {
    model.scaling.x = getCardWidthScale(state);
    super(state, model);
  }
}

export class Card extends CardMixin<Constructor<ServerBase<CardState>>>(CardBase) {
  getPickRotation(): Quaternion {
    return this.physicsRotation;
  }

  static async fromState(state: CardState, allocateGuid = false): Promise<Card | null> {
    const model = await Loader.loadMesh(AssetsManager.CARD_MODEL_URL);

    if (!model) {
      return null;
    }

    const faceAspectRatio = await getFaceAspectRatio(state);
    if (!allocateGuid) return new this({ ...state, faceAspectRatio }, model);

    // A contained card's preferred GUID may already belong to a live or loading actor.
    const scene = model.getScene() as SimulationSceneBase;
    const guid = scene.getUniqueGUID(state.guid);
    try {
      return new this({ ...state, faceAspectRatio, guid }, model);
    } finally {
      scene.releaseGUID(guid);
    }
  }
}
