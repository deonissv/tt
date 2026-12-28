import type { Scene } from '@babylonjs/core/scene';
import { SceneLoader } from '@babylonjs/core/Loading/sceneLoader';
import { StandardMaterial } from '@babylonjs/core/Materials/standardMaterial';
import { Texture } from '@babylonjs/core/Materials/Textures/texture';
import { Color3 } from '@babylonjs/core/Maths/math.color';
import type { AbstractMesh } from '@babylonjs/core/Meshes/abstractMesh';
import { Mesh } from '@babylonjs/core/Meshes/mesh';

import { OBJFileLoader } from '@babylonjs/loaders';
import { Logger } from '@tt/logger';
import { MimeType } from '@tt/mime-resolver';
import type { Material, Model } from '@tt/states';

OBJFileLoader.SKIP_MATERIALS = true;

interface FetchedFile {
  url: string;
  mime: MimeType;
  invalidate?(): void;
}

export type FileFetcher = (url: string) => Promise<FetchedFile | null>;

export class Loader {
  // Servers can supply the scene for the current asynchronous room build.
  static sceneProvider?: () => Scene | undefined;

  public static Assets = new Map<string, Promise<FetchedFile | null>>();
  static fetchFile: FileFetcher = (_url: string) => {
    throw new Error('FileFetcher should be registered');
  };

  private static readonly undecodable = new WeakMap<Scene, Set<string>>();

  /** Whether the last download succeeded but was not an image, unlike a missing asset. */
  static isUndecodable(url: string, scene?: Scene): boolean {
    return !!scene && !!this.undecodable.get(scene)?.has(url);
  }

  private static readonly sessions = new WeakMap<Scene, FileFetcher>();
  private static readonly caches = new WeakMap<FileFetcher, typeof Loader.Assets>();

  static bindScene(scene: Scene): void {
    this.sessions.set(scene, this.fetchFile);
  }

  static registerFileFetcher(fetcher: FileFetcher) {
    this.Assets = this.caches.get(fetcher) ?? new Map<string, Promise<FetchedFile | null>>();
    this.fetchFile = fetcher;
  }

  /** Reuses pending and successful fetches until the session cache is cleared. */
  static cachedFileFetcher(fetcher: FileFetcher, signal?: AbortSignal): FileFetcher {
    const cache = new Map<string, Promise<FetchedFile | null>>();
    const cachedFetcher: FileFetcher = (url: string) => {
      if (signal?.aborted) return Promise.resolve(null);
      const cached = cache.get(url);
      if (cached) return cached;

      const pending = fetcher(url).then(
        result => {
          if (!result && cache.get(url) === pending) cache.delete(url);
          return result;
        },
        error => {
          if (cache.get(url) === pending) cache.delete(url);
          if (signal?.aborted) return null;
          throw error;
        },
      );
      cache.set(url, pending);
      return pending;
    };
    this.caches.set(cachedFetcher, cache);
    this.Assets = cache;
    return cachedFetcher;
  }

  static _getModelExtension(mime: MimeType): string {
    // @TODO: add more extensions
    // type ModelExtensions = '.obj' | '.gltf' | '.glb';

    switch (mime) {
      case MimeType.OBJ:
      default:
        return '.obj';
    }
  }

  static async loadModel(model: Model): Promise<[Mesh | null, Mesh | null]> {
    Logger.log(`Loading model`);
    const modelMesh = await this.loadMesh(model.meshURL);
    Logger.log(`Loading collider: ${model.colliderURL}`);
    const colliderMesh = model.colliderURL ? await this.loadMesh(model.colliderURL) : null;
    Logger.log(`Loading material: ${JSON.stringify(model)}`);
    const loadedMaterial = await this.loadModelMaterial(model);

    if (modelMesh?.material) {
      modelMesh.material = loadedMaterial;
    }
    return [modelMesh, colliderMesh];
  }

  static async _loadMesh(meshURL: string, scene = this.sceneProvider?.()): Promise<Mesh | null> {
    const fetcher = (scene && this.sessions.get(scene)) ?? this.fetchFile;
    const cache = this.caches.get(fetcher);
    const request = fetcher(meshURL);
    const fetchedFile = await request;
    // Do not evict a newer session's fetch when a stale import fails.
    const invalidModel = (): null => {
      if (cache?.get(meshURL) === request) cache.delete(meshURL);
      return null;
    };
    if (!fetchedFile) {
      Logger.error(`Empty fetch response: ${meshURL}`);
      return null;
    }

    if (fetchedFile.mime == MimeType.HTML) {
      Logger.error(`HTML mime type: ${meshURL}`);
      return invalidModel();
    }

    const extension = this._getModelExtension(fetchedFile.mime);
    Logger.log(`Extension found: ${meshURL} - ${extension}`);

    const container = await SceneLoader.LoadAssetContainerAsync('', fetchedFile.url, scene, undefined, extension).catch(
      e => {
        Logger.error(`Failed to load asset container: ${meshURL} - ${(e as Error).toString().slice(0, 100)}`);
        return null;
      },
    );
    if (!container) {
      Logger.warn(`Empty container: ${meshURL}`);
      return invalidModel();
    }

    const nonEmptyMeshes = this.filterEmptyMeshes(container.meshes);
    const mesh = Mesh.MergeMeshes(nonEmptyMeshes as Mesh[], false, true, undefined, true, true);
    if (!mesh) {
      Logger.error(`Empty mesh: ${meshURL}`);
      container.dispose();
      return invalidModel();
    }

    mesh.setEnabled(false);
    mesh.name = meshURL;
    return mesh;
  }

  static async loadMesh(meshURL: string, scene?: Scene): Promise<Mesh | null> {
    Logger.log(`Loading mesh: ${meshURL}`);
    const mesh = await this._loadMesh(meshURL, scene);

    if (!mesh) {
      Logger.error(`No mesh found: ${meshURL}`);

      return null;
    }

    const clonedMesh = mesh.clone(mesh.name, null, true, true);
    mesh.dispose();
    Logger.log(`Mesh loaded: ${meshURL}`);
    return clonedMesh;
  }

  static async loadModelMaterial(modelMaterial: Material, name = ''): Promise<StandardMaterial> {
    Logger.log(`Loading material: ${JSON.stringify(modelMaterial)}`);

    const material = new StandardMaterial(name, this.sceneProvider?.());
    material.diffuseColor = new Color3(1, 1, 1);
    material.diffuseTexture = modelMaterial.diffuseURL ? await this.loadTexture(modelMaterial.diffuseURL) : null;
    material.ambientTexture = modelMaterial.ambientURL ? await this.loadTexture(modelMaterial.ambientURL) : null;
    material.specularTexture = modelMaterial.specularURL ? await this.loadTexture(modelMaterial.specularURL) : null;
    material.emissiveTexture = modelMaterial.emissiveURL ? await this.loadTexture(modelMaterial.emissiveURL) : null;
    material.reflectionTexture = modelMaterial.reflectionURL
      ? await this.loadTexture(modelMaterial.reflectionURL)
      : null;
    material.bumpTexture = modelMaterial.normalURL ? await this.loadTexture(modelMaterial.normalURL) : null;
    material.opacityTexture = modelMaterial.opacityURL ? await this.loadTexture(modelMaterial.opacityURL) : null;
    material.lightmapTexture = modelMaterial.lightMapURL ? await this.loadTexture(modelMaterial.lightMapURL) : null;

    return material;
  }

  static async _loadTexture(textureURL: string, scene = this.sceneProvider?.()): Promise<Texture | null> {
    const fetcher = (scene && this.sessions.get(scene)) ?? this.fetchFile;
    const request = fetcher(textureURL);
    const file = await request;
    if (scene) this.undecodable.get(scene)?.delete(textureURL);
    if (!file || scene?.isDisposed) return null;
    const cache = this.caches.get(fetcher);
    if (!cache) return new Texture(file.url, scene);

    // Fetch success does not imply a decodable image. Keep the old material until ready.
    let finish!: (success: boolean) => void;
    const ready = new Promise<boolean>(resolve => (finish = resolve));
    const observer = scene?.onDisposeObservable.addOnce(() => finish(false));
    const texture = new Texture(file.url, scene, { onLoad: () => finish(true), onError: () => finish(false) });
    const decoded = await ready;
    if (observer) scene?.onDisposeObservable.remove(observer);
    if (decoded && !scene?.isDisposed) return texture;
    texture.dispose();
    if (scene) this.undecodable.set(scene, (this.undecodable.get(scene) ?? new Set()).add(textureURL));
    if (cache.get(textureURL) === request) cache.delete(textureURL);
    return null;
  }

  static async loadTexture(textureURL: string, scene?: Scene): Promise<Texture | null> {
    Logger.log(`Loading texture: ${textureURL}`);
    const material = await this._loadTexture(textureURL, scene);
    if (!material) {
      return null;
    }

    material.name = textureURL;
    return material;
  }

  private static filterEmptyMeshes(meshes: AbstractMesh[]): AbstractMesh[] {
    return meshes.filter(mesh => mesh.getTotalVertices() > 0);
  }
}
