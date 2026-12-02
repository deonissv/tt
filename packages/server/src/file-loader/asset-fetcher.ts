import { Logger } from '@nestjs/common';
import { MimeResolver, MimeType } from '@tt/mime-resolver';
import { getB64URL, wait } from '@tt/utils';

export interface FetchedFile {
  url: string;
  mime: MimeType;
}

const RETRY_ATTEMPTS = 5;
const RETRY_DELAY = 300; // ms

/**
 * Framework-free asset fetcher: retrying HTTP fetch with per-process caching
 * and base64 data-URL conversion. Shared by the main thread (via
 * FileLoaderService) and each sim worker thread (which registers its own
 * instance with the Loader).
 */
export class AssetFetcher {
  static logger = new Logger('AssetFetcher');

  public Assets = new Map<string, Promise<FetchedFile | null>>();

  async _fetchFile(url: string): Promise<ArrayBuffer | null> {
    let attempts = 0;
    for (attempts = 0; attempts < RETRY_ATTEMPTS; attempts++) {
      try {
        await wait(attempts * RETRY_DELAY);
        const response = await fetch(url);
        const arrayBuffer = await response.arrayBuffer();
        if (arrayBuffer) {
          return arrayBuffer;
        }
      } catch (e) {
        AssetFetcher.logger.warn(`Failed attempt to fetch: ${url} - ${(e as Error).message.toString().slice(0, 100)}`);
      }
    }
    return null;
  }

  async fetchFile(url: string): Promise<FetchedFile | null> {
    if (!this.Assets.has(url)) {
      const promiseCb = async (): Promise<FetchedFile | null> => {
        const arrayBuffer = await this._fetchFile(url);
        if (arrayBuffer == null) {
          Logger.error(`Empty arrayBuffer: ${url}`);
          this.Assets.delete(url);
          return null;
        }

        const mime = MimeResolver.getMime(arrayBuffer) ?? MimeType.OBJ;
        const b64 = getB64URL(arrayBuffer);

        Logger.log(`Fetched file: ${url}`);
        return { url: b64, mime };
      };
      this.Assets.set(url, promiseCb());
    }
    return this.Assets.get(url)!;
  }

  async load(url: string): Promise<FetchedFile | null> {
    const fetched = await this.fetchFile(url);
    if (!fetched) {
      throw new Error(`Failed to load file: ${url}`);
    }
    return fetched;
  }
}
