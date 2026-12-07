import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { scanVideos, type ScanArgs, type ScannedVideo } from '../../src/core/scanner.js';
import { createVideoFilter, DEFAULT_VIDEO_EXTENSIONS } from '../../src/domain/video-filter.js';
import type { IFileSystem } from '../../src/ports/file-system.js';
import { createInMemoryFileSystem } from '../fakes/in-memory-file-system.js';
import { createRecordingLogger } from '../fakes/recording-logger.js';

describe('scanVideos', () => {
  it('finds videos in nested directories and ignores other files', async () => {
    const fs = createInMemoryFileSystem({
      '/root/a.mp4': {},
      '/root/notes.txt': {},
      '/root/x/b.mkv': {},
      '/root/x/y/z/c.MOV': {},
      '/root/x/y/photo.jpg': {},
    });

    const found = await collect(fs, { root: '/root' });

    expect(found.sort()).toEqual(['/root/a.mp4', '/root/x/b.mkv', '/root/x/y/z/c.MOV']);
  });

  it('skips directories that cannot be listed and keeps scanning', async () => {
    const fs = createInMemoryFileSystem(
      { '/root/locked/a.mp4': {}, '/root/open/b.mp4': {} },
      { unlistablePaths: ['/root/locked'] },
    );
    const { logger, entries } = createRecordingLogger();

    const found = await collect(fs, { root: '/root' }, logger);

    expect(found).toEqual(['/root/open/b.mp4']);
    expect(entries).toContainEqual(
      expect.objectContaining({ level: 'warn', path: '/root/locked' }),
    );
  });

  it('opens the root and every listed entry once', async () => {
    const fs = createInMemoryFileSystem({ '/root/a.mp4': {}, '/root/x/b.mp4': {} });
    const openFile = vi.spyOn(fs, 'openFile');

    await collect(fs, { root: '/root' });

    expect(openFile.mock.calls.map(([entryPath]) => entryPath).sort()).toEqual([
      '/root',
      '/root/a.mp4',
      '/root/x',
      '/root/x/b.mp4',
    ]);
  });

  it('reports the metadata from openFile together with the path', async () => {
    const fs = createInMemoryFileSystem({ '/root/a.mp4': { size: 42, mtimeMs: 7 } });

    expect(await collectVideos(fs, { root: '/root' })).toEqual([
      expect.objectContaining({ path: '/root/a.mp4', size: 42, mtimeMs: 7 }),
    ]);
  });

  it('skips entries that cannot be opened, e.g. deleted after the listing', async () => {
    const fs = createInMemoryFileSystem({ '/root/gone.mp4': {}, '/root/kept.mp4': {} });
    const openFile = fs.openFile.bind(fs);
    fs.openFile = (entryPath) =>
      entryPath === '/root/gone.mp4'
        ? Promise.reject(new Error('ENOENT: /root/gone.mp4'))
        : openFile(entryPath);
    const { logger, entries } = createRecordingLogger();

    const found = await collect(fs, { root: '/root' }, logger);

    expect(found).toEqual(['/root/kept.mp4']);
    expect(entries).toContainEqual(
      expect.objectContaining({ level: 'warn', path: '/root/gone.mp4' }),
    );
  });

  it('skips macOS volume bookkeeping folders', async () => {
    const fs = createInMemoryFileSystem({
      '/root/a.mp4': {},
      '/root/.Trashes/501/deleted.mp4': {},
    });

    expect(await collect(fs, { root: '/root' })).toEqual(['/root/a.mp4']);
  });

  it("follows a symlink to a video outside the tree, with the target's metadata", async () => {
    const fs = createInMemoryFileSystem({
      '/root/real.mp4': {},
      '/root/link.mp4': { linkTo: '/archive/a.mp4' },
      '/archive/a.mp4': { size: 42, mtimeMs: 7 },
    });

    const found = await collectVideos(fs, { root: '/root' });

    expect(found.map((video) => video.path).sort()).toEqual(['/root/link.mp4', '/root/real.mp4']);
    expect(found.find((video) => video.path === '/root/link.mp4')).toMatchObject({
      size: 42,
      mtimeMs: 7,
    });
  });

  it("follows a symlink to a folder outside the tree, under the link's path", async () => {
    const fs = createInMemoryFileSystem({
      '/root/a.mp4': {},
      '/root/archive': { linkTo: '/mnt/archive' },
      '/mnt/archive/b.mp4': {},
      '/mnt/archive/2020/c.mp4': {},
    });

    expect((await collect(fs, { root: '/root' })).sort()).toEqual([
      '/root/a.mp4',
      '/root/archive/2020/c.mp4',
      '/root/archive/b.mp4',
    ]);
  });

  it('skips symlinks into the source tree, so each video is found once at its real path', async () => {
    const fs = createInMemoryFileSystem({
      '/root/2024/a.mp4': {},
      '/root/favourites/a.mp4': { linkTo: '/root/2024/a.mp4' },
      '/root/favourites/year': { linkTo: '/root/2024' },
      '/root/2024/up': { linkTo: '/root' },
    });

    expect(await collect(fs, { root: '/root' })).toEqual(['/root/2024/a.mp4']);
  });

  it('walks a folder outside the tree once, even through several links or a loop', async () => {
    const fs = createInMemoryFileSystem({
      '/root/one': { linkTo: '/mnt/archive' },
      '/root/two': { linkTo: '/mnt/archive' },
      '/mnt/archive/a.mp4': {},
      '/mnt/archive/again': { linkTo: '/mnt/archive' },
      '/mnt/archive/sub/b.mp4': {},
      '/mnt/archive/sub/back': { linkTo: '/mnt/archive/sub' },
    });

    const { logger, entries } = createRecordingLogger();

    const found = await collect(fs, { root: '/root' }, logger);

    expect(found.map((videoPath) => path.posix.basename(videoPath)).sort()).toEqual([
      'a.mp4',
      'b.mp4',
    ]);
    expect(entries).toContainEqual(
      expect.objectContaining({
        level: 'debug',
        message: 'skipping already visited folder outside the source tree',
        path: '/root/two',
        target: '/mnt/archive',
      }),
    );
  });

  it('treats a folder whose name starts with two dots as inside the source tree', async () => {
    const fs = createInMemoryFileSystem({
      '/root/..cache/a.mp4': {},
      '/root/link': { linkTo: '/root/..cache' },
    });

    expect(await collect(fs, { root: '/root' })).toEqual(['/root/..cache/a.mp4']);
  });

  it('does not walk the source tree again through a link to its parent', async () => {
    const fs = createInMemoryFileSystem({
      '/data/videos/a.mp4': {},
      '/data/videos/up': { linkTo: '/data' },
      '/data/other/b.mp4': {},
    });

    expect(await collect(fs, { root: '/data/videos' })).toEqual([
      '/data/videos/a.mp4',
      '/data/videos/up/other/b.mp4',
    ]);
  });

  it('logs and skips broken symlinks and links that point at each other', async () => {
    const fs = createInMemoryFileSystem({
      '/root/a.mp4': {},
      '/root/broken.mp4': { linkTo: '/nowhere/x.mp4' },
      '/root/ping.mp4': { linkTo: '/root/pong.mp4' },
      '/root/pong.mp4': { linkTo: '/root/ping.mp4' },
    });
    const { logger, entries } = createRecordingLogger();

    expect(await collect(fs, { root: '/root' }, logger)).toEqual(['/root/a.mp4']);
    expect(entries).toContainEqual(
      expect.objectContaining({ level: 'warn', path: '/root/broken.mp4' }),
    );
  });

  it('follows a symlinked root', async () => {
    const fs = createInMemoryFileSystem({
      '/videos': { linkTo: '/mnt/videos' },
      '/mnt/videos/a.mp4': {},
    });

    expect(await collect(fs, { root: '/videos' })).toEqual(['/videos/a.mp4']);
  });

  it('throws when the root does not exist', async () => {
    const fs = createInMemoryFileSystem({ '/root/a.mp4': {} });

    await expect(collect(fs, { root: '/missing' })).rejects.toThrow(/ENOENT/);
  });

  it('throws when the root exists but cannot be listed', async () => {
    const fs = createInMemoryFileSystem({ '/root/a.mp4': {} }, { unlistablePaths: ['/root'] });

    await expect(collect(fs, { root: '/root' })).rejects.toThrow(/EACCES/);
  });

  it('throws when the root is a file', async () => {
    const fs = createInMemoryFileSystem({ '/root/a.mp4': {} });

    await expect(collect(fs, { root: '/root/a.mp4' })).rejects.toThrow(/not a directory/);
  });

  it('describes the entries of a directory in parallel, at most entryConcurrency at a time', async () => {
    const files = Object.fromEntries(
      Array.from({ length: 40 }, (_, index) => [
        `/root/v${String(index).padStart(2, '0')}.mp4`,
        {},
      ]),
    );
    const inner = createInMemoryFileSystem(files);
    let inFlight = 0;
    let maxInFlight = 0;
    const fs: IFileSystem = {
      ...inner,
      async openFile(entryPath) {
        inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise((resolve) => setImmediate(resolve));
        inFlight--;
        return inner.openFile(entryPath);
      },
    };

    const found = await collect(fs, { root: '/root' }, createRecordingLogger().logger, 7);

    expect(found).toEqual(Object.keys(files).sort());
    expect(maxInFlight).toBe(7);
  });

  it('skips listed paths that are not direct children of the directory', async () => {
    const inner = createInMemoryFileSystem({ '/root/ok.mp4': {}, '/root/sub/deep.mp4': {} });
    const fs: IFileSystem = {
      ...inner,
      listFiles: async (directory) =>
        directory === '/root'
          ? ['/root/ok.mp4', '/root/../etc/x.mp4', '/root/sub/deep.mp4', '/root/..', '/other/y.mp4']
          : inner.listFiles(directory),
    };
    const { logger, entries } = createRecordingLogger();

    expect(await collect(fs, { root: '/root' }, logger)).toEqual(['/root/ok.mp4']);
    expect(
      entries.filter((entry) => entry.message === 'skipping invalid listed path'),
    ).toHaveLength(4);
  });

  it('stops walking once the signal aborts', async () => {
    const fs = createInMemoryFileSystem({ '/root/a/1.mp4': {}, '/root/b/2.mp4': {} });
    const controller = new AbortController();
    const found: string[] = [];

    for await (const video of scan(fs, { root: '/root', signal: controller.signal })) {
      found.push(video.path);
      controller.abort();
    }

    expect(found).toHaveLength(1);
  });

  it('stops in the middle of a batch once the signal aborts', async () => {
    const fs = createInMemoryFileSystem(
      Object.fromEntries(['1', '2', '3', '4', '5'].map((name) => [`/root/${name}.mp4`, {}])),
    );
    const controller = new AbortController();
    const found: string[] = [];

    for await (const video of scan(fs, { root: '/root', signal: controller.signal })) {
      found.push(video.path);
      controller.abort();
    }

    expect(found).toHaveLength(1);
  });
});

function scan(
  fs: IFileSystem,
  args: ScanArgs,
  logger = createRecordingLogger().logger,
  entryConcurrency = 16,
) {
  return scanVideos(
    { fs, isVideo: createVideoFilter(DEFAULT_VIDEO_EXTENSIONS), logger, entryConcurrency },
    args,
  );
}

async function collect(
  fs: IFileSystem,
  args: ScanArgs,
  logger = createRecordingLogger().logger,
  entryConcurrency = 16,
) {
  const paths: string[] = [];
  for await (const video of scan(fs, args, logger, entryConcurrency)) {
    paths.push(video.path);
  }
  return paths;
}

async function collectVideos(fs: IFileSystem, args: ScanArgs): Promise<ScannedVideo[]> {
  const videos: ScannedVideo[] = [];
  for await (const video of scan(fs, args)) {
    videos.push(video);
  }
  return videos;
}
