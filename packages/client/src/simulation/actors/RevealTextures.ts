import { Texture } from '@babylonjs/core/Materials/Textures/texture';
import type { Scene } from '@babylonjs/core/scene';
import type { TransformNode } from '@babylonjs/core/Meshes/transformNode';
import { Loader } from '@tt/loader';

// A reveal is sent once. Retry transient failures without blocking spawn processing.
export class RevealTextures {
  static placeholder(scene: Scene): Texture {
    const texture = new Texture(null, scene);
    texture.isBlocking = false;
    return texture;
  }

  private version = 0;
  private timer?: ReturnType<typeof setTimeout>;

  constructor(private readonly actor: TransformNode) {
    actor.onDisposeObservable.addOnce(() => this.cancel());
  }

  cancel(): void {
    this.version++;
    clearTimeout(this.timer);
  }

  async load(urls: string[], apply: (...textures: Texture[]) => void, onComplete?: () => void): Promise<void> {
    this.cancel();
    const version = this.version;
    const current = () => version === this.version && !this.actor.isDisposed();
    const installed: (Texture | null)[] = urls.map(() => null);
    const attempt = async (delay: number): Promise<void> => {
      if (!current()) return;
      const scene = this.actor.getScene();
      const fetched = await Promise.all(
        urls.map((url, index) =>
          installed[index] ? Promise.resolve(null) : Loader.loadTexture(url, scene).catch(() => null),
        ),
      );
      if (!current()) {
        for (const texture of fetched) texture?.dispose();
        return;
      }
      if (fetched.some(Boolean)) {
        fetched.forEach((texture, index) => {
          if (texture) installed[index] = texture;
        });
        apply(...installed.map(texture => texture ?? RevealTextures.placeholder(scene)));
      }
      if (!installed.includes(null)) {
        onComplete?.();
      } else {
        this.timer = setTimeout(() => void attempt(Math.min(delay * 2, 30000)), delay);
      }
    };
    await attempt(1000);
  }
}
