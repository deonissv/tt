import { AssetUrlService } from './asset-url.service';

const STATIC_HOST = 'http://static.host';
const API_HOST = 'http://api.host';
const PROXY_HOST = `${API_HOST}/proxy`;
const ROOM_CODE = 'test-room';

function makeService() {
  const configService = {
    getOrThrow: (key: string) => {
      if (key === 'VITE_STATIC_HOST') return STATIC_HOST;
      if (key === 'VITE_API_HOST') return API_HOST;
      throw new Error(`Unknown config key: ${key}`);
    },
  };
  // eslint-disable-next-line @typescript-eslint/no-unsafe-argument
  return new AssetUrlService(configService as any);
}

describe('AssetUrlService', () => {
  let service: AssetUrlService;

  beforeEach(() => {
    service = makeService();
  });

  describe('getAssetURL', () => {
    it('should return proxied and encoded URL', () => {
      const url = 'http://example.com/image.png';
      expect(service.getAssetURL(url, ROOM_CODE)).toBe(`${PROXY_HOST}/${ROOM_CODE}/${encodeURIComponent(url)}`);
    });
  });

  describe('patchStateURLs', () => {
    it.each([123, 'image.png', `${STATIC_HOST}/assets/image.png`])('should leave %s unchanged', value => {
      expect(service.patchStateURLs(value as any, ROOM_CODE)).toBe(value);
    });

    it('should proxy only external http URLs at every level of a nested structure', () => {
      const url = 'http://example.com/image.png';
      const staticUrl = `${STATIC_HOST}/assets/image.png`;
      const proxied = service.getAssetURL(url, ROOM_CODE);

      expect(service.patchStateURLs(url, ROOM_CODE)).toBe(proxied);
      expect(
        service.patchStateURLs(
          {
            str: url,
            staticAsset: staticUrl,
            alreadyProxied: proxied,
            arr: [url, staticUrl, proxied],
            nested: { url },
          },
          ROOM_CODE,
        ),
      ).toEqual({
        str: proxied,
        staticAsset: staticUrl,
        alreadyProxied: proxied,
        arr: [proxied, staticUrl, proxied],
        nested: { url: proxied },
      });
    });
  });
});
