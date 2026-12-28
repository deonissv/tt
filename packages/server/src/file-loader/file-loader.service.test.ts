import { NullEngine, Scene } from '@babylonjs/core';
import { ConfigService } from '@nestjs/config';
import { MimeResolver, MimeType } from '@tt/mime-resolver';
import { vi } from 'vitest';
import { sceneContext } from '../simulation/scene-context';
import { FileLoaderService } from './file-loader.service';

describe('FileLoaderService', () => {
  let service: FileLoaderService;

  beforeEach(() => {
    service = new FileLoaderService(new ConfigService({ VITE_STATIC_HOST: 'http://example.com' }));
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('creates shared asset requests outside the originating room context', async () => {
    const engine = new NullEngine();
    const scene = new Scene(engine);
    const contexts: (Scene | undefined)[] = [];
    vi.spyOn(service, '_fetchFile').mockImplementation(() => {
      contexts.push(sceneContext.getStore());
      return Promise.resolve(new ArrayBuffer(8));
    });
    try {
      await sceneContext.run(scene, () => service.fetchFile('model.obj'));
      await service.fetchFile('model.obj');
      expect(contexts).toEqual([undefined]);
    } finally {
      scene.dispose();
      engine.dispose();
    }
  });

  it('should successfully load and cache a file', async () => {
    const url = 'http://example.com/file.obj';
    const arrayBuffer = new ArrayBuffer(8);
    const b64 = 'data:;base64,AAAAAAAAAAA=';

    global.fetch = vi.fn().mockResolvedValue({
      ok: true,
      arrayBuffer: vi.fn().mockResolvedValue(arrayBuffer),
    });

    vi.spyOn(MimeResolver, 'getMime').mockReturnValue(MimeType.OBJ);

    const result = await service.load(url);

    expect(result).toMatchObject({ url: b64, mime: MimeType.OBJ });
    expect(result?.invalidate).toBeTypeOf('function');
    expect(global.fetch).toHaveBeenCalledTimes(1);
    expect(service.Assets.has(url)).toBe(true);
  });

  it('should throw an error when the file cannot be fetched', async () => {
    const url = 'http://example.com/file.obj';

    global.fetch = vi.fn().mockRejectedValue(new Error('Network error'));

    await expect(service.load(url)).rejects.toThrow(`Failed to load file: ${url}`);
    expect(global.fetch).toHaveBeenCalledTimes(5);
    expect(service.Assets.has(url)).toBe(false);
  });

  it('should use the cache for subsequent requests', async () => {
    const url = 'http://example.com/file.obj';
    const arrayBuffer = new ArrayBuffer(8);

    global.fetch = vi.fn().mockResolvedValue({
      ok: true,
      arrayBuffer: vi.fn().mockResolvedValue(arrayBuffer),
    });

    vi.spyOn(MimeResolver, 'getMime').mockReturnValue(MimeType.OBJ);

    await service.load(url);
    await service.load(url);

    expect(global.fetch).toHaveBeenCalledTimes(1);
    expect(service.Assets.has(url)).toBe(true);
  });

  it('should handle multiple concurrent requests for the same file', async () => {
    const url = 'http://example.com/file.obj';
    const arrayBuffer = new ArrayBuffer(8);
    const b64 = 'data:;base64,AAAAAAAAAAA=';

    global.fetch = vi.fn().mockResolvedValue({
      ok: true,
      arrayBuffer: vi.fn().mockResolvedValue(arrayBuffer),
    });

    vi.spyOn(MimeResolver, 'getMime').mockReturnValue(MimeType.OBJ);

    const [result1, result2] = await Promise.all([service.load(url), service.load(url)]);

    expect(result1).toMatchObject({ url: b64, mime: MimeType.OBJ });
    expect(result1?.invalidate).toBeTypeOf('function');
    expect(result2).toMatchObject({ url: b64, mime: MimeType.OBJ });
    expect(result2?.invalidate).toBeTypeOf('function');
    expect(global.fetch).toHaveBeenCalledTimes(1);
    expect(service.Assets.has(url)).toBe(true);
  });

  it('aborts a stalled asset fetch and releases the cache entry before room shutdown times out', async () => {
    vi.useFakeTimers();
    const url = 'http://example.com/stalled.obj';
    const fetch = vi.fn(
      (_url: string, options?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          options?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
        }),
    );
    vi.stubGlobal('fetch', fetch);
    try {
      const pending = service.fetchFile(url);
      await vi.advanceTimersByTimeAsync(29_999);
      expect(service.Assets.has(url)).toBe(false);
      await expect(pending).resolves.toBeNull();
      expect(fetch).toHaveBeenCalledOnce();
    } finally {
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });

  it('should retry fetching the file up to the maximum attempts', async () => {
    const url = 'http://example.com/file.obj';

    global.fetch = vi.fn().mockRejectedValue(new Error('Network error'));

    await expect(service.load(url)).rejects.toThrow(`Failed to load file: ${url}`);
    expect(global.fetch).toHaveBeenCalledTimes(5);
    expect(service.Assets.has(url)).toBe(false);
  });

  it.each([
    [404, 1, 'error'],
    [410, 1, 'error'],
    [200, 1, ''],
    [429, 5, 'error'],
    [503, 5, 'error'],
  ])('retries HTTP %i only while it can recover (%i requests)', async (status, requests, body) => {
    vi.useFakeTimers();
    const fetch = vi.fn(() => Promise.resolve(new Response(body, { status })));
    vi.stubGlobal('fetch', fetch);
    try {
      const result = service._fetchFile('http://example.com/missing.obj');
      await vi.advanceTimersByTimeAsync(5000);
      expect(await result).toBeNull();
      expect(fetch).toHaveBeenCalledTimes(requests);
    } finally {
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });

  it('should delete the cache entry if fetching fails', async () => {
    const url = 'http://example.com/file.obj';

    global.fetch = vi.fn().mockRejectedValue(new Error('Network error'));

    await expect(service.load(url)).rejects.toThrow(`Failed to load file: ${url}`);
    expect(service.Assets.has(url)).toBe(false);
  });
});
