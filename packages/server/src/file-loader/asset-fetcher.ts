import { Logger } from '@nestjs/common';
import { MimeResolver, MimeType } from '@tt/mime-resolver';
import { getB64URL, wait } from '@tt/utils';
import { sceneContext } from '../simulation/scene-context';

export interface FetchedFile {
  url: string;
  mime: MimeType;
  invalidate: () => void;
}

const ASSET_TIMEOUT_MS = 25_000;
const RETRY_ATTEMPTS = 5;
const RETRY_DELAY_MS = 300;
const RETRYABLE_CLIENT_ERRORS = new Set([408, 429]);

export class AssetFetcher {
  static logger = new Logger('AssetFetcher');

  public Assets = new Map<string, Promise<FetchedFile | null>>();

  async _fetchFile(url: string): Promise<ArrayBuffer | null> {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), ASSET_TIMEOUT_MS);
    try {
      return await this.fetchWithRetries(url, controller.signal);
    } finally {
      clearTimeout(timeout);
    }
  }

  private async fetchWithRetries(url: string, signal: AbortSignal): Promise<ArrayBuffer | null> {
    for (let attempt = 0; attempt < RETRY_ATTEMPTS; attempt++) {
      try {
        await wait(attempt * RETRY_DELAY_MS);
        const response = await fetch(url, { signal });
        if (!response.ok) {
          await response.body?.cancel();
          // A drawn item leaves its container while loading. Report a missing asset without delay.
          if (response.status < 500 && !RETRYABLE_CLIENT_ERRORS.has(response.status)) return null;
          continue;
        }
        const arrayBuffer = await response.arrayBuffer();
        return arrayBuffer.byteLength ? arrayBuffer : null;
      } catch (e) {
        if (signal.aborted) return null;
        AssetFetcher.logger.warn(`Failed attempt to fetch: ${url} - ${(e as Error).message.toString().slice(0, 100)}`);
      }
    }
    return null;
  }

  async fetchFile(url: string): Promise<FetchedFile | null> {
    const cached = this.Assets.get(url);
    if (cached) return cached;

    const pending: Promise<FetchedFile | null> = sceneContext.exit(() =>
      this.fetchAndEncode(url, () => {
        if (this.Assets.get(url) === pending) this.Assets.delete(url);
      }),
    );
    this.Assets.set(url, pending);
    return pending;
  }

  private async fetchAndEncode(url: string, invalidate: () => void): Promise<FetchedFile | null> {
    const arrayBuffer = await this._fetchFile(url);
    if (arrayBuffer == null) {
      Logger.error(`Empty arrayBuffer: ${url}`);
      this.Assets.delete(url);
      return null;
    }

    const mime = MimeResolver.getMime(arrayBuffer) ?? MimeType.OBJ;
    const b64 = getB64URL(arrayBuffer);
    Logger.log(`Fetched file: ${url}`);
    return { url: b64, mime, invalidate };
  }

  async load(url: string): Promise<FetchedFile | null> {
    const fetched = await this.fetchFile(url);
    if (!fetched) {
      throw new Error(`Failed to load file: ${url}`);
    }
    return fetched;
  }
}
