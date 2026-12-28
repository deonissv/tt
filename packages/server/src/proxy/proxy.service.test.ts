import { NotFoundException, StreamableFile } from '@nestjs/common';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { ProxyService } from './proxy.service';

describe('ProxyService HTTP failures', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('keeps one complete asset when card texture retries repeat or overlap', async () => {
    const service = new ProxyService();
    const folder = await mkdtemp(path.join(__dirname, 'retry-'));
    const room = path.basename(folder);
    const url = 'https://example.com/card.png';
    const filename = encodeURIComponent(url);
    const fetcher = vi.fn(() => Promise.resolve(new Response('invalid image')));
    vi.stubGlobal('fetch', fetcher);

    try {
      await service.proxy(room, url);
      await Promise.all([service.proxy(room, url), service.proxy(room, url)]);
      expect(await readFile(path.join(folder, filename), 'utf8')).toBe('invalid image');

      fetcher.mockResolvedValueOnce(new Response('new'));
      await service.proxy(room, url);
      expect(await readFile(path.join(folder, filename), 'utf8')).toBe('new');
      expect(await readdir(folder)).toEqual([filename]);
    } finally {
      await rm(folder, { recursive: true, force: true });
    }
  });

  it('does not persist an upstream error and retries the next request', async () => {
    const service = new ProxyService();
    const write = vi.spyOn(service, 'writeToFile').mockResolvedValue(undefined);
    const fetcher = vi
      .fn()
      .mockResolvedValueOnce(new Response('temporarily unavailable', { status: 503 }))
      .mockResolvedValueOnce(new Response('asset'));
    vi.stubGlobal('fetch', fetcher);

    await expect(service.proxy('room', 'https://example.com/asset')).rejects.toBeInstanceOf(NotFoundException);
    expect(write).not.toHaveBeenCalled();
    const result = await service.proxy('room', 'https://example.com/asset');
    expect(result).toBeInstanceOf(StreamableFile);
    expect(write).toHaveBeenCalledWith('room', 'https://example.com/asset', new TextEncoder().encode('asset'));
    expect(write).toHaveBeenCalledOnce();
    expect(fetcher).toHaveBeenCalledTimes(2);
  });
});
