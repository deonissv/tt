import { CreateBox } from '@babylonjs/core';
import { ConfigService } from '@nestjs/config';
import { Loader } from '@tt/loader';
import { MimeType } from '@tt/mime-resolver';
import { ActorType, type CardState } from '@tt/states';
import { getPhSim } from '../../../test/testUtils';
import { FileLoaderService } from '../../file-loader/file-loader.service';
import { initHavok } from '../../utils';
import { Card, getFaceAspectRatio } from './card';

const state: CardState = {
  guid: 'card',
  name: 'Card',
  type: ActorType.CARD,
  faceURL: 'face.png',
  backURL: 'back.png',
  cols: 10,
  rows: 7,
  sequence: 42,
};
// A square PNG. Header dimensions suffice for public geometry.
const png =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aD1sAAAAASUVORK5CYII=';

describe('server card geometry', () => {
  it('evicts malformed metadata even when the response arrives after the deck load deadline', async () => {
    const service = new FileLoaderService(new ConfigService({ VITE_STATIC_HOST: 'http://example.com' }));
    let finish!: (response: Response) => void;
    const late = new Promise<Response>(resolve => (finish = resolve));
    const fetch = vi
      .fn()
      .mockReturnValueOnce(late)
      .mockResolvedValueOnce(new Response(Buffer.from(png.split(',')[1], 'base64')));
    vi.useFakeTimers();
    vi.stubGlobal('fetch', fetch);
    const loader = vi.spyOn(Loader, 'fetchFile').mockImplementation(url => service.load(url));
    try {
      const initial = getFaceAspectRatio(state);
      await vi.advanceTimersByTimeAsync(5000);
      expect(await initial).toBe(1);
      finish(new Response('invalid'));
      await vi.advanceTimersByTimeAsync(0);
      const drawn = getFaceAspectRatio(state);
      await vi.advanceTimersByTimeAsync(5000);
      expect(await drawn).toBeCloseTo(0.7);
      expect(fetch).toHaveBeenCalledTimes(2);
    } finally {
      loader.mockRestore();
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });

  it.each([503, 200])('rechecks face geometry on draw after an invalid HTTP %i response', async status => {
    const service = new FileLoaderService(new ConfigService({ VITE_STATIC_HOST: 'http://example.com' }));
    let recovered = false;
    const fetch = vi.fn(() =>
      Promise.resolve(
        recovered ? new Response(Buffer.from(png.split(',')[1], 'base64')) : new Response('error', { status }),
      ),
    );
    vi.useFakeTimers();
    vi.stubGlobal('fetch', fetch);
    const loader = vi.spyOn(Loader, 'fetchFile').mockImplementation(url => service.load(url));
    try {
      const initial = getFaceAspectRatio(state);
      await vi.advanceTimersByTimeAsync(5000);
      const faceAspectRatio = await initial;
      expect(faceAspectRatio).toBe(1);

      recovered = true;
      const drawn = getFaceAspectRatio({ ...state, faceAspectRatio });
      await vi.advanceTimersByTimeAsync(5000);
      expect(await drawn).toBeCloseTo(0.7);
      expect(fetch.mock.calls.length).toBeGreaterThan(1);
      fetch.mockClear();
      const cached = getFaceAspectRatio(state);
      await vi.advanceTimersByTimeAsync(0);
      expect(await cached).toBeCloseTo(0.7);
      expect(fetch).not.toHaveBeenCalled();
    } finally {
      loader.mockRestore();
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });

  it.each(['stalled', 'missing', 'rejected'] as const)(
    'does not repeat the metadata deadline on every draw while a face is %s',
    async failure => {
      const dead = { ...state, faceURL: `dead-${failure}` };
      vi.useFakeTimers();
      const loader = vi.spyOn(Loader, 'fetchFile').mockImplementation(() => {
        if (failure === 'stalled') return new Promise(() => undefined);
        // The file loader spends seconds on retries before it reports a dead link.
        return new Promise((resolve, reject) => {
          setTimeout(() => (failure === 'missing' ? resolve(null) : reject(new Error('dead link'))), 3000);
        });
      });
      try {
        const loading = getFaceAspectRatio(dead);
        await vi.advanceTimersByTimeAsync(5000);
        const faceAspectRatio = await loading;

        const drawn = vi.fn();
        void getFaceAspectRatio({ ...dead, faceAspectRatio }).then(drawn);
        await vi.advanceTimersByTimeAsync(500);
        expect(drawn).toHaveBeenCalledWith(1);
      } finally {
        loader.mockRestore();
        vi.useRealTimers();
      }
    },
  );

  it('spawns after the metadata deadline even when the image request never settles', async () => {
    const sim = getPhSim();
    vi.useFakeTimers();
    try {
      vi.spyOn(Loader, 'loadMesh').mockResolvedValue(CreateBox('card', {}, sim.scene));
      vi.spyOn(Loader, 'fetchFile').mockImplementation(
        () =>
          new Promise(() => {
            /* Request stays pending. */
          }),
      );
      const pending = Card.fromState(state);
      await vi.advanceTimersByTimeAsync(5_000);
      const actor = await pending;
      expect(actor).not.toBeNull();
      expect(actor!.toState().faceAspectRatio).toBe(1);
      expect(actor!.model.scaling.x).toBeCloseTo(1.6);
    } finally {
      vi.useRealTimers();
      sim.scene.dispose();
      sim.engine.dispose();
    }
  });

  it('keeps a loading card in the scene that owns its mesh when another room starts', async () => {
    const first = getPhSim();
    let second: ReturnType<typeof getPhSim> | undefined;
    try {
      const mesh = CreateBox('card', {}, first.scene);
      vi.spyOn(Loader, 'loadMesh').mockResolvedValue(mesh);
      let finish!: (value: { url: string; mime: MimeType }) => void;
      vi.spyOn(Loader, 'fetchFile').mockImplementation(() => new Promise(resolve => (finish = resolve)));
      const loading = Card.fromState(state);
      await vi.waitFor(() => expect(Loader.fetchFile).toHaveBeenCalled());
      second = getPhSim();
      finish({ url: png, mime: MimeType.PNG });
      const actor = await loading;
      expect(actor!.getScene()).toBe(first.scene);
      expect(first.scene.actors).toContain(actor);
      expect(second.scene.actors).not.toContain(actor);
    } finally {
      first.scene.dispose();
      first.engine.dispose();
      second?.scene.dispose();
      second?.engine.dispose();
    }
  });

  it.each(['missing', 'rejected', 'invalid'] as const)('spawns even when face metadata is %s', async failure => {
    const sim = getPhSim();
    try {
      vi.spyOn(Loader, 'loadMesh').mockResolvedValue(CreateBox('card', {}, sim.scene));
      const fetch = vi.spyOn(Loader, 'fetchFile');
      if (failure === 'missing') fetch.mockResolvedValue(null);
      else if (failure === 'rejected') fetch.mockRejectedValue(new Error('unavailable'));
      else fetch.mockResolvedValue({ url: 'data:text/plain;base64,bm90IGFuIGltYWdl', mime: MimeType.PNG });
      const actor = await Card.fromState(state);
      expect(actor).not.toBeNull();
      expect(actor!.toState().faceAspectRatio).toBe(1);
      expect(actor!.model.scaling.x).toBeCloseTo(1.6);
    } finally {
      sim.scene.dispose();
      sim.engine.dispose();
    }
  });

  beforeAll(async () => {
    await initHavok();
  });
  afterEach(() => vi.restoreAllMocks());
  it('publishes the original face-cell aspect independently of face atlas coordinates', async () => {
    const sim = getPhSim();
    try {
      vi.spyOn(Loader, 'loadMesh').mockResolvedValue(CreateBox('card', {}, sim.scene));
      vi.spyOn(Loader, 'fetchFile').mockResolvedValue({ url: png, mime: MimeType.PNG });
      const actor = await Card.fromState(state);
      expect(actor!.toState()).toMatchObject({ faceURL: 'face.png', cols: 10, rows: 7 });
      expect(actor!.toState().faceAspectRatio).toBeCloseTo(0.7);
      expect(state).not.toHaveProperty('faceAspectRatio');
    } finally {
      sim.scene.dispose();
      sim.engine.dispose();
    }
  });
});
