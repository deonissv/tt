import { NullEngine, Scene } from '@babylonjs/core';
import { MimeType } from '@tt/mime-resolver';
import { Loader, type FileFetcher } from '../src';

type FetchedFile = NonNullable<Awaited<ReturnType<FileFetcher>>>;

const fetchedFile = (url: string): FetchedFile => ({ url, mime: MimeType.OBJ });

describe('Loader.cachedFileFetcher', () => {
  afterEach(() => {
    Loader.Assets.clear();
  });

  it('refetches an empty model when its source recovers', async () => {
    const engine = new NullEngine();
    const scene = new Scene(engine);
    const fetcher = vi
      .fn<FileFetcher>()
      .mockResolvedValueOnce(fetchedFile('data:# empty'))
      .mockResolvedValueOnce(fetchedFile('data:o triangle\nv 0 0 0\nv 1 0 0\nv 0 1 0\nf 1 2 3'));
    const original = Loader.fetchFile;
    Loader.registerFileFetcher(Loader.cachedFileFetcher(fetcher));
    try {
      expect(await Loader.loadMesh('card.obj')).toBeNull();
      const mesh = await Loader.loadMesh('card.obj');
      expect(fetcher).toHaveBeenCalledTimes(2);
      expect(mesh?.getTotalVertices()).toBe(3);
    } finally {
      Loader.registerFileFetcher(original);
      scene.dispose();
      engine.dispose();
    }
  });

  it('evicts a fetched image that fails asynchronous decoding', async () => {
    const engine = new NullEngine();
    const scene = new Scene(engine);
    const original = Loader.fetchFile;
    const fetcher = vi
      .fn<FileFetcher>()
      .mockResolvedValueOnce(fetchedFile('broken'))
      .mockResolvedValueOnce(fetchedFile('valid'));
    Loader.registerFileFetcher(Loader.cachedFileFetcher(fetcher));
    const create = engine.createTexture.bind(engine);
    vi.spyOn(engine, 'createTexture').mockImplementationOnce((...args) => {
      const error = args[6];
      args[5] = null;
      queueMicrotask(() => error?.('decode failed', new Error('truncated')));
      return create(...args);
    });
    try {
      const first = await Loader.loadTexture('face.png');
      expect(first === null).toBe(true);
      const second = await Loader.loadTexture('face.png');
      expect(second?.isReady()).toBe(true);
      expect(fetcher).toHaveBeenCalledTimes(2);
    } finally {
      Loader.registerFileFetcher(original);
      scene.dispose();
      engine.dispose();
    }
  });

  it('fetches each URL once and replays the same result', async () => {
    const fetcher = vi.fn((url: string) => Promise.resolve(fetchedFile(url)));
    const cached = Loader.cachedFileFetcher(fetcher);

    const first = await cached('a.obj');
    const second = await cached('a.obj');

    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(second).toBe(first);
  });

  it('keeps different URLs separate', async () => {
    const fetcher = vi.fn((url: string) => Promise.resolve(fetchedFile(url)));
    const cached = Loader.cachedFileFetcher(fetcher);

    await Promise.all([cached('a.obj'), cached('b.obj')]);

    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it('does not repopulate the cache after its session is aborted', async () => {
    const controller = new AbortController();
    const fetcher = vi.fn((url: string) => Promise.resolve(fetchedFile(url)));
    const cached = Loader.cachedFileFetcher(fetcher, controller.signal);
    await cached('a.obj');
    controller.abort();
    Loader.Assets.clear();

    await expect(cached('a.obj')).resolves.toBeNull();
    await expect(cached('b.obj')).resolves.toBeNull();
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(Loader.Assets.size).toBe(0);
  });

  it('resolves an in-flight canceled fetch as a missing asset', async () => {
    const controller = new AbortController();
    let reject!: (error: Error) => void;
    const cached = Loader.cachedFileFetcher(() => new Promise((_resolve, fail) => (reject = fail)), controller.signal);
    const pending = cached('a.obj');
    controller.abort();
    reject(new DOMException('Canceled', 'AbortError'));
    await expect(pending).resolves.toBeNull();
    expect(Loader.Assets.size).toBe(0);
  });

  it('does not cache a null answer so the next call can retry', async () => {
    let fail = true;
    const fetcher = vi.fn(() => Promise.resolve(fail ? null : fetchedFile('a.obj')));
    const cached = Loader.cachedFileFetcher(fetcher);

    await expect(cached('a.obj')).resolves.toBeNull();
    fail = false;
    await expect(cached('a.obj')).resolves.toEqual(fetchedFile('a.obj'));

    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it('does not cache a rejected fetch so the next call can retry', async () => {
    let fail = true;
    const fetcher = vi.fn(() =>
      fail ? Promise.reject(new Error('network down')) : Promise.resolve(fetchedFile('a.obj')),
    );
    const cached = Loader.cachedFileFetcher(fetcher);

    await expect(cached('a.obj')).rejects.toThrow('network down');
    fail = false;
    await expect(cached('a.obj')).resolves.toEqual(fetchedFile('a.obj'));

    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it('shares one in-flight promise for concurrent requests', async () => {
    const fetcher = vi.fn(
      () =>
        new Promise<FetchedFile | null>(resolve => {
          setTimeout(() => resolve(fetchedFile('a.obj')), 5);
        }),
    );
    const cached = Loader.cachedFileFetcher(fetcher);

    const [a, b] = await Promise.all([cached('a.obj'), cached('a.obj')]);

    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(b).toBe(a);
  });
  it('clears successful results when a new fetcher is registered', async () => {
    const first = vi.fn(() => Promise.resolve(fetchedFile('old.obj')));
    Loader.registerFileFetcher(Loader.cachedFileFetcher(first));
    await Loader.fetchFile('a.obj');

    const next = vi.fn(() => Promise.resolve(fetchedFile('new.obj')));
    Loader.registerFileFetcher(Loader.cachedFileFetcher(next));
    expect(Loader.Assets.size).toBe(0);
    await expect(Loader.fetchFile('a.obj')).resolves.toEqual(fetchedFile('new.obj'));
    expect(next).toHaveBeenCalledTimes(1);
  });

  it('fetches again after cleanup without restoring a late successful result', async () => {
    let finish!: (file: FetchedFile) => void;
    const fetcher = vi.fn(
      () =>
        new Promise<FetchedFile>(resolve => {
          finish = resolve;
        }),
    );
    const cached = Loader.cachedFileFetcher(fetcher);
    const pending = cached('a.obj');
    Loader.Assets.clear();
    finish(fetchedFile('a.obj'));
    await pending;
    expect(Loader.Assets.size).toBe(0);
    const next = cached('a.obj');
    finish(fetchedFile('a.obj'));
    await next;
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it.each(['null', 'rejection'])('does not evict a new session request after an old %s failure', async failure => {
    let finish!: (file: FetchedFile | null) => void;
    let fail!: (error: Error) => void;
    const cached = Loader.cachedFileFetcher(
      () =>
        new Promise<FetchedFile | null>((resolve, reject) => {
          finish = resolve;
          fail = reject;
        }),
    );
    const old = cached('a.obj');
    const outcome = old.catch(() => null);
    const finishOld = finish;
    const failOld = fail;
    Loader.Assets.clear();
    const current = cached('a.obj');
    if (failure === 'null') finishOld(null);
    else failOld(new Error('old request failed'));
    await outcome;
    expect(cached('a.obj')).toBe(current);
    finish(fetchedFile('a.obj'));
    await current;
  });
});
