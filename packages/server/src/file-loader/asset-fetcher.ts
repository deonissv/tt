import { Logger } from '@nestjs/common';
import { MimeResolver, MimeType } from '@tt/mime-resolver';
import { getB64URL, wait } from '@tt/utils';

export interface FetchedFile {
  url: string;
  mime: MimeType;
}

const RETRY_ATTEMPTS = 5;
const RETRY_DELAY_MS = 300;

export class AssetFetcher {
  static logger = new Logger('AssetFetcher');

  public Assets = new Map<string, Promise<FetchedFile | null>>();

  async _fetchFile(url: string): Promise<ArrayBuffer | null> {
    for (let attempt = 0; attempt < RETRY_ATTEMPTS; attempt++) {
      try {
        await wait(attempt * RETRY_DELAY_MS);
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
    const cached = this.Assets.get(url);
    if (cached) return cached;

    const pending = this.fetchAndEncode(url);
    this.Assets.set(url, pending);
    return pending;
  }

  private async fetchAndEncode(url: string): Promise<FetchedFile | null> {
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
  }

  async load(url: string): Promise<FetchedFile | null> {
    const fetched = await this.fetchFile(url);
    if (!fetched) {
      throw new Error(`Failed to load file: ${url}`);
    }
    return fetched;
  }
}
