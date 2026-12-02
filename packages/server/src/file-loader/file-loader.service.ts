import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

import { AssetFetcher } from './asset-fetcher';

@Injectable()
export class FileLoaderService extends AssetFetcher {
  staticHost: string;

  constructor(configService: ConfigService) {
    super();
    this.staticHost = configService.getOrThrow<string>('VITE_STATIC_HOST');
  }
}
