import type { Scene } from '@babylonjs/core/scene';
import type { Texture } from '@babylonjs/core/Materials/Textures/texture';
import type { Mesh } from '@babylonjs/core/Meshes/mesh';
import { Loader } from '@tt/loader';
import type { CardGrid, CardState, DeckState } from '@tt/states';
import { AssetsManager } from './AssetsManages';
import { Card } from './Card';
import { ClientBase } from './ClientBase';
import { RevealTextures } from './RevealTextures';

export class Deck extends ClientBase<DeckState> {
  private readonly reveal = new RevealTextures(this);

  constructor(state: DeckState, model: Mesh, faceTexture: Texture | null, backTexture: Texture | null) {
    super(state, model);
    if (state.cards.length === 0) {
      this.setEnabled(false);
      return;
    }
    if (!faceTexture || !backTexture) throw new Error('Non-empty decks require card textures');
    this.renderDeck(faceTexture, backTexture, state.cards.at(-1)!, state.cards.length);
  }

  static async fromState(state: DeckState, scene?: Scene): Promise<Deck | null> {
    if (!state.cards.length) {
      const model = await Loader.loadMesh(AssetsManager.CARD_MODEL_URL, scene);
      return model ? new Deck(state, model, null, null) : null;
    }
    const assets = await Card.loadAssets(state.cards.at(-1)!.faceURL, state.cards[0].backURL, scene);
    if (!assets) return null;
    const deck = new Deck(state, assets.model, assets.face, assets.back);
    if (assets.incomplete) {
      const grid = { ...state.cards.at(-1)!, backURL: state.cards[0].backURL };
      void deck.rerenderDeck(grid, state.cards.length, state.cards);
    }
    return deck;
  }

  renderDeck(faceTexture: Texture, backTexture: Texture, grid: CardGrid, size: number) {
    this.setEnabled(size > 0);
    const cardModel = Card.getCardModel(this.model, faceTexture, backTexture, grid);
    this.__model = cardModel;
    this.model.scaling.y = size;
  }

  async rerenderDeck(grid: CardGrid, size: number, cards: CardState[]) {
    // The delivered order is authoritative for the client's serialized state.
    this.updateState({ guid: this.guid, cards });
    if (size === 0) {
      this.reveal.cancel();
      this.setEnabled(false);
      return;
    }
    // Picking must match the server collider even while the old texture is visible.
    this.model.scaling.y = size;
    Card.applyGridWidth(this.model, grid);
    this.model.computeWorldMatrix(true);
    await this.reveal.load([grid.faceURL, grid.backURL], (face, back) => {
      this.renderDeck(face, back, grid, size);
    });
  }
}
