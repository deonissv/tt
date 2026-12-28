import type { Scene } from '@babylonjs/core/scene';
import type { Texture } from '@babylonjs/core/Materials/Textures/texture';
import type { MultiMaterial } from '@babylonjs/core/Materials/multiMaterial';
import type { StandardMaterial } from '@babylonjs/core/Materials/standardMaterial';
import type { Mesh } from '@babylonjs/core/Meshes/mesh';
import { CARD_MODEL_WIDTH, CardMixin, FlatModel } from '@tt/actors';
import { Loader } from '@tt/loader';
import type { CardGrid, CardState } from '@tt/states';
import { isPositiveFinite } from '@tt/utils';
import { AssetsManager } from './AssetsManages';
import { ClientBase } from './ClientBase';
import { RevealTextures } from './RevealTextures';

const CARD_VERT_START = 0; //model.subMeshes[0].verticesStart
const CARD_VERT_COUNT = 137; // model.subMeshes[0].verticesCount;

// const frontFaces = [30, 31, 32, 33, 34, 35, 36, 24, 25, 26, 27, 28, 29, 37, 38, 39, 40];
// const backFaces = [88, 89, 90, 91, 92, 93, 94, 95, 96, 97, 98, 99, 85, 86, 87, 80, 81, 82, 83, 84];
const CARD_FACE_INDEX_START = 72;
const CARD_FACE_INDEX_COUNT = 51;

const CARD_BACK_INDEX_START = 240;
const CARD_BACK_INDEX_COUNT = 60;

// card width: 3.2 x 2
export class Card extends CardMixin(ClientBase<CardState>) {
  private readonly reveal = new RevealTextures(this);
  private incomplete = false;

  constructor(state: CardState, model: Mesh, faceTexture: Texture, backTexture: Texture) {
    const cardModel = Card.getCardModel(model, faceTexture, backTexture, state);
    super(state, cardModel);
  }

  static async loadAssets(
    faceURL: string,
    backURL: string,
    scene?: Scene,
  ): Promise<{ model: Mesh; face: Texture; back: Texture; incomplete: boolean } | null> {
    // A single usable side is enough to keep the actor visible and pickable.
    const [face, back] = await Promise.all(
      [faceURL, backURL].map(url => Loader.loadTexture(url, scene).catch(() => null)),
    );
    // An invalid image must not remove the card from play. A missing one is retried as a new spawn.
    if (face || back || [faceURL, backURL].some(url => Loader.isUndecodable(url, scene))) {
      const model = await Loader.loadMesh(AssetsManager.CARD_MODEL_URL, scene).catch(() => null);
      if (model) {
        return {
          model,
          face: face ?? RevealTextures.placeholder(model.getScene()),
          back: back ?? RevealTextures.placeholder(model.getScene()),
          incomplete: !face || !back,
        };
      }
    }
    face?.dispose();
    back?.dispose();
    return null;
  }

  static async fromState(state: CardState, scene?: Scene): Promise<Card | null> {
    const assets = await Card.loadAssets(state.faceURL, state.backURL, scene);
    if (!assets) return null;
    const card = new Card(state, assets.model, assets.face, assets.back);
    if (assets.incomplete) {
      card.incomplete = true;
      void card.rerenderCard(state);
    }
    return card;
  }

  private static setFaceGrid(faceTexture: Texture, grid: CardGrid) {
    const [col, row] = Card.getColRow(grid.sequence, grid.cols);

    const cardWidth = 1 / grid.cols;
    const cardHeight = 1 / grid.rows;

    faceTexture.uOffset = col * cardWidth;
    faceTexture.vOffset = -cardHeight - row * cardHeight;

    faceTexture.uScale = cardWidth;
    faceTexture.vScale = cardHeight;
  }

  private static readonly materials = new WeakMap<Mesh, MultiMaterial>();

  static getCardModel(model: Mesh, faceTexture: Texture, backTexture: Texture, grid: CardGrid) {
    Card.setFaceGrid(faceTexture, grid);

    const material = Card.materials.get(model);
    if (material) {
      const face = material.subMaterials[1] as StandardMaterial;
      const back = material.subMaterials[2] as StandardMaterial;
      const previous = new Set([face.diffuseTexture, back.diffuseTexture]);
      face.diffuseTexture = faceTexture;
      back.diffuseTexture = backTexture;
      for (const texture of previous) {
        if (texture !== faceTexture && texture !== backTexture) texture?.dispose();
      }
    } else {
      FlatModel(
        model,
        {
          texture: faceTexture,
          vertStart: CARD_VERT_START,
          vertCount: CARD_VERT_COUNT,
          faceIndexStart: CARD_FACE_INDEX_START,
          faceIndexCount: CARD_FACE_INDEX_COUNT,
        },
        {
          texture: backTexture,
          vertStart: CARD_VERT_START,
          vertCount: CARD_VERT_COUNT,
          faceIndexStart: CARD_BACK_INDEX_START,
          faceIndexCount: CARD_BACK_INDEX_COUNT,
        },
      );

      const created = model.material as MultiMaterial;
      Card.materials.set(model, created);
      model.onDisposeObservable.addOnce(() => created.dispose(false, true, true));
    }
    model.scaling.x = CARD_MODEL_WIDTH;
    Card.updateWidth(model, faceTexture, grid);
    return model;
  }

  private static readonly widthSources = new WeakMap<Mesh, CardGrid>();

  static applyGridWidth(model: Mesh, grid: CardGrid): boolean {
    Card.widthSources.set(model, grid);
    const ratio = grid.faceAspectRatio;
    if (!isPositiveFinite(ratio)) return false;
    model.scaling.x = CARD_MODEL_WIDTH * ratio;
    return true;
  }

  private static updateWidth(model: Mesh, faceTexture: Texture, grid: CardGrid) {
    const material = model.material as MultiMaterial;
    if (Card.applyGridWidth(model, grid)) return;
    const updateWidth = () => {
      // Ignore an image that finished after another reveal or deck rerender.
      if (
        Card.widthSources.get(model) !== grid ||
        model.isDisposed() ||
        model.material !== material ||
        (material.subMaterials[1] as StandardMaterial).diffuseTexture !== faceTexture
      )
        return;
      const { width, height } = faceTexture.getBaseSize();
      if (width > 0 && height > 0) {
        model.scaling.x = CARD_MODEL_WIDTH * (width / grid.cols / (height / grid.rows));
      }
    };

    updateWidth();
    if (!faceTexture.isReady()) faceTexture.onLoadObservable.addOnce(updateWidth);
  }

  static getColRow(sequence: number, cols: number): [number, number] {
    const col = sequence % cols;
    const row = Math.floor(sequence / cols);
    return [col, row];
  }

  /**
   * Rebuilds the card textures after a reveal: a card spawned face-down
   * carried a redacted face until the server says it is public now.
   */
  async rerenderCard(grid: CardGrid): Promise<void> {
    if (this.incomplete) {
      await this.reveal.load(
        [grid.faceURL, grid.backURL],
        (face, back) => {
          this.__state = { ...this.__state, ...grid };
          Card.getCardModel(this.model, face, back, this.__state);
        },
        () => {
          this.incomplete = false;
        },
      );
      return;
    }
    if (
      this.__state.faceURL === grid.faceURL &&
      this.__state.backURL === grid.backURL &&
      this.__state.cols === grid.cols &&
      this.__state.rows === grid.rows &&
      this.__state.sequence === grid.sequence
    ) {
      this.reveal.cancel();
      return;
    }
    await this.reveal.load([grid.faceURL], faceTexture => {
      const material = this.model.material as MultiMaterial;
      const faceMaterial = material.subMaterials[1] as StandardMaterial;
      const previousFace = faceMaterial.diffuseTexture;
      Card.setFaceGrid(faceTexture, grid);
      faceMaterial.diffuseTexture = faceTexture;
      this.__state = { ...this.__state, ...grid };
      Card.updateWidth(this.model, faceTexture, this.__state);
      if (previousFace !== (material.subMaterials[2] as StandardMaterial).diffuseTexture) previousFace?.dispose();
    });
  }
}
