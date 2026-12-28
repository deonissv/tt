import { Injectable, Logger, NotFoundException, StreamableFile } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import path from 'node:path';

const PROXY_FOLDER = path.resolve(__dirname, '..', 'proxy');

@Injectable()
export class ProxyService {
  static logger = new Logger('ProxyService');

  writeToFile = async (roomCode: string, url: string, buffer: Uint8Array) => {
    const filename = encodeURIComponent(url);
    ProxyService.logger.log(`Transformed URL: ${filename}`);

    const fileFolder = path.resolve(PROXY_FOLDER, roomCode);
    await fs.mkdir(fileFolder, { recursive: true });
    // Concurrent texture retries must publish whole responses, even when their lengths differ.
    const temporary = path.join(fileFolder, randomUUID());
    try {
      await fs.writeFile(temporary, buffer);
      await fs.rename(temporary, path.join(fileFolder, filename));
    } finally {
      await fs.rm(temporary, { force: true });
    }

    ProxyService.logger.log(`Successfully saved file: ${filename}`);
  };

  async proxy(roomCode: string, url: string) {
    try {
      const response = await fetch(url);
      if (!response.ok) throw new NotFoundException();
      const file = await response.arrayBuffer();

      const buffer = new Uint8Array(file);
      try {
        await this.writeToFile(roomCode, url, buffer);
      } catch (error) {
        ProxyService.logger.error(`Error saving file: ${JSON.stringify(error)}`);
      }

      return new StreamableFile(buffer);
    } catch (error) {
      ProxyService.logger.error(`Error proxying request: ${JSON.stringify(error)}`);
      throw new NotFoundException();
    }
  }
}
