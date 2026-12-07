import { spawnSync } from 'node:child_process';
import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  symlink,
  utimes,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  assertFfmpegRunnable,
  createFfmpegThumbnailStarter,
} from '../../src/adapters/ffmpeg-process.js';
import {
  createLocalThumbnailStore,
  type LocalThumbnailStore,
} from '../../src/adapters/local-thumbnail-store.js';
import { createNodeFileSystem } from '../../src/adapters/node-file-system.js';
import type { SourceFingerprint } from '../../src/domain/source-fingerprint.js';
import { UnstorableNameError } from '../../src/ports/thumbnail-store.js';

const hasFfmpeg = spawnSync('ffmpeg', ['-version']).status === 0;

const source = { path: '/videos/a.mp4', mtimeMs: 1_700_000_000_123.456, size: 5_000_000_000 };

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'thumbnail-test-'));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe('createNodeFileSystem', () => {
  it('lists children as full paths, follows symlinks while flagging them, and resolves real paths', async () => {
    await mkdir(path.join(dir, 'sub'));
    await writeFile(path.join(dir, 'a.mp4'), 'data');
    await chmod(path.join(dir, 'a.mp4'), 0o640);
    await symlink(path.join(dir, 'sub'), path.join(dir, 'link'));
    const fs = createNodeFileSystem();

    expect((await fs.listFiles(dir)).sort()).toEqual(
      ['a.mp4', 'link', 'sub'].map((name) => path.join(dir, name)),
    );
    expect(await fs.openFile(path.join(dir, 'a.mp4'))).toMatchObject({
      name: 'a.mp4',
      permissions: 0o640,
      size: 4,
      isDirectory: false,
      isSymbolicLink: false,
    });
    expect(await fs.openFile(path.join(dir, 'sub'))).toMatchObject({ isDirectory: true });
    expect(await fs.openFile(path.join(dir, 'link'))).toMatchObject({
      isDirectory: true,
      isSymbolicLink: true,
    });
    expect(await fs.realPath(path.join(dir, 'link'))).toBe(
      await fs.realPath(path.join(dir, 'sub')),
    );
  });
});

describe('createLocalThumbnailStore', () => {
  it('writes temp files outside the output tree and commits them into place', async () => {
    const store = createLocalThumbnailStore({ outputRoot: dir, runId: 'run-1' });
    const outputPath = path.join(dir, 'nested', 'a.mp4.jpg');

    const tempPath = await store.prepare(outputPath);
    expect(path.dirname(tempPath)).toBe(path.join(dir, '.thumbnail-tmp', 'run-1'));
    expect(tempPath.endsWith('.jpg')).toBe(true);
    await writeFile(tempPath, 'jpeg');
    await store.commit(tempPath, outputPath, source);

    expect(await readFile(outputPath, 'utf8')).toBe('jpeg');
    expect(await readdir(path.dirname(outputPath))).toEqual(['a.mp4.jpg']);
    expect(await readdir(path.join(dir, '.thumbnail-fingerprints', 'nested'))).toEqual([
      'a.mp4.jpg.json',
    ]);
  });

  it('reports a name too long for the disk as UnstorableNameError, not a disk failure', async () => {
    const store = createLocalThumbnailStore({ outputRoot: dir });
    const outputPath = path.join(dir, `${'n'.repeat(300)}.mp4.jpg`);
    const tempPath = await store.prepare(outputPath);
    await writeFile(tempPath, 'jpeg');

    expect(await store.isUpToDate(outputPath, source)).toBe(false);
    await expect(store.commit(tempPath, outputPath, source)).rejects.toThrow(UnstorableNameError);
  });

  it.skipIf(process.getuid?.() === 0)(
    'reports a disk error as it is, so it counts as a store failure, not a bad name',
    async () => {
      const store = createLocalThumbnailStore({ outputRoot: dir });
      const locked = path.join(dir, 'locked');
      const outputPath = path.join(locked, 'a.mp4.jpg');
      await commitThumbnail(store, outputPath);
      const tempPath = await store.prepare(outputPath);
      await writeFile(tempPath, 'jpeg');
      await chmod(locked, 0o400);
      try {
        await expect(store.isUpToDate(outputPath, source)).rejects.toMatchObject({
          code: 'EACCES',
        });
        await expect(store.commit(tempPath, outputPath, source)).rejects.toMatchObject({
          code: 'EACCES',
        });
      } finally {
        await chmod(locked, 0o700);
      }
    },
  );

  it('is up to date only for the exact video version the thumbnail was made from', async () => {
    const store = createLocalThumbnailStore({ outputRoot: dir });
    const outputPath = path.join(dir, 'a.mp4.jpg');
    expect(await store.isUpToDate(outputPath, source)).toBe(false);

    await commitThumbnail(store, outputPath);

    expect(await store.isUpToDate(outputPath, source)).toBe(true);
    expect(await store.isUpToDate(outputPath, { ...source, mtimeMs: 500 })).toBe(false);
    expect(await store.isUpToDate(outputPath, { ...source, size: 1 })).toBe(false);
  });

  it('is not up to date when the thumbnail or its fingerprint is missing or corrupt', async () => {
    const store = createLocalThumbnailStore({ outputRoot: dir });
    const outputPath = path.join(dir, 'a.mp4.jpg');
    const fingerprintFile = path.join(dir, '.thumbnail-fingerprints', 'a.mp4.jpg.json');

    await commitThumbnail(store, outputPath);
    await writeFile(fingerprintFile, '{ not json');
    expect(await store.isUpToDate(outputPath, source)).toBe(false);

    await commitThumbnail(store, outputPath);
    await rm(outputPath);
    expect(await store.isUpToDate(outputPath, source)).toBe(false);
  });

  it('reports output only when a non-empty file was written', async () => {
    const store = createLocalThumbnailStore({ outputRoot: dir });
    const tempPath = await store.prepare(path.join(dir, 'a.jpg'));

    expect(await store.hasOutput(tempPath)).toBe(false);
    await writeFile(tempPath, '');
    expect(await store.hasOutput(tempPath)).toBe(false);
    await writeFile(tempPath, 'jpeg');
    expect(await store.hasOutput(tempPath)).toBe(true);
  });

  it('does not create the destination directory before commit', async () => {
    const store = createLocalThumbnailStore({ outputRoot: dir, runId: 'run-1' });
    const tempPath = await store.prepare(path.join(dir, 'nested', 'a.jpg'));

    await store.discard(tempPath);

    expect(await readdir(dir)).toEqual(['.thumbnail-tmp']);
  });

  it('discards temp files, ignoring ones that do not exist', async () => {
    const store = createLocalThumbnailStore({ outputRoot: dir });
    const tempPath = await store.prepare(path.join(dir, 'a.jpg'));

    await expect(store.discard(tempPath)).resolves.toBeUndefined();
  });

  it('regenerates thumbnails whose fingerprint has the old format (no video path)', async () => {
    const store = createLocalThumbnailStore({ outputRoot: dir });
    const outputPath = path.join(dir, 'a.mp4.jpg');
    await commitThumbnail(store, outputPath);
    const legacy = { version: 1, mtimeMs: source.mtimeMs, size: source.size };
    await writeFile(
      path.join(dir, '.thumbnail-fingerprints', 'a.mp4.jpg.json'),
      JSON.stringify(legacy),
    );

    expect(await store.isUpToDate(outputPath, source)).toBe(false);
  });

  it('keeps apart two videos whose thumbnails map to the same name (e.g. A.mp4 and a.mp4 on a case-insensitive disk)', async () => {
    const store = createLocalThumbnailStore({ outputRoot: dir });
    const outputPath = path.join(dir, 'a.mp4.jpg');
    const other = { ...source, path: '/videos/A.mp4' };

    await commitThumbnail(store, outputPath, source, 'first');
    expect(await store.isUpToDate(outputPath, other)).toBe(false);
    await commitThumbnail(store, outputPath, other, 'second');

    expect(await readFile(outputPath, 'utf8')).toBe('first');
    expect(await store.isUpToDate(outputPath, source)).toBe(true);
    expect(await store.isUpToDate(outputPath, other)).toBe(true);
    const thumbnails = (await readdir(dir)).filter((name) => name.endsWith('.jpg'));
    expect(thumbnails).toHaveLength(2);
    expect(thumbnails).toContainEqual(expect.stringMatching(/^a\.mp4~[0-9a-f]{8}\.jpg$/));
  });

  it('removes stale temp dirs of crashed runs but keeps recent ones', async () => {
    const tempRoot = path.join(dir, '.thumbnail-tmp');
    await mkdir(path.join(tempRoot, 'crashed'), { recursive: true });
    await writeFile(path.join(tempRoot, 'crashed', 'x.jpg'), 'partial');
    await utimes(path.join(tempRoot, 'crashed'), 1, 1);
    await mkdir(path.join(tempRoot, 'concurrent-run'));
    const store = createLocalThumbnailStore({ outputRoot: dir, staleTempAfterMs: 60_000 });

    expect(await store.removeStaleTempDirs()).toBe(1);
    expect(await readdir(tempRoot)).toEqual(['concurrent-run']);
  });

  it('removes its own temp dir on dispose', async () => {
    const store = createLocalThumbnailStore({ outputRoot: dir, runId: 'run-1' });
    await writeFile(await store.prepare(path.join(dir, 'a.jpg')), 'orphan');

    await store.dispose();

    expect(await readdir(dir)).toEqual([]);
  });
});

describe('createFfmpegThumbnailStarter', () => {
  const start = (ffmpegPath: string) =>
    createFfmpegThumbnailStarter({ ffmpegPath })('/in.mp4', path.join(dir, 'out.jpg'));

  it('seeks before the input, decodes one frame and writes to the given path', async () => {
    const ffmpeg = await script('fake-ffmpeg.sh', 'for last; do :; done\necho "$*" > "$last"');

    expect(await start(ffmpeg).waitForCompletion()).toBe(0);
    const args = await readFile(path.join(dir, 'out.jpg'), 'utf8');
    expect(args).toContain('-max_pixels 67108864 -ss 1.000 -i /in.mp4 -frames:v 1');
    expect(args).toContain("scale='min(320,iw)':-2");
  });

  it('reports a non-zero exit code with stderr', async () => {
    const process = start(await script('fake-ffmpeg.sh', 'echo "Invalid data" >&2\nexit 3'));

    expect(await process.waitForCompletion()).toBe(3);
    expect(process.getStderr()).toContain('Invalid data');
  });

  it('rejects completion when the ffmpeg binary does not exist', async () => {
    await expect(start(path.join(dir, 'no-such-ffmpeg')).waitForCompletion()).rejects.toThrow(
      /ENOENT/,
    );
  });

  it('kill stops a hanging process', async () => {
    const process = start(await script('fake-ffmpeg.sh', 'exec sleep 30'));

    process.kill();

    expect(await process.waitForCompletion()).toBe(137);
  });

  it.skipIf(!hasFfmpeg)(
    'writes a single thumbnail even when the file name contains a % pattern',
    async () => {
      const videoPath = path.join(dir, 'clip%03d.mp4');
      makeVideo(videoPath, 2);
      const outputPath = path.join(dir, 'clip%03d.mp4.jpg');

      const process = realStarter()(videoPath, outputPath);

      expect(await process.waitForCompletion()).toBe(0);
      expect((await readdir(dir)).sort()).toEqual(['clip%03d.mp4', 'clip%03d.mp4.jpg']);
    },
  );

  it.skipIf(!hasFfmpeg)(
    'writes nothing for a clip shorter than the seek point (left to the provided implementation)',
    async () => {
      const videoPath = path.join(dir, 'short.mp4');
      makeVideo(videoPath, 0.4);

      await realStarter()(videoPath, path.join(dir, 'short.mp4.jpg')).waitForCompletion();

      expect(await readdir(dir)).toEqual(['short.mp4']);
    },
  );
});

describe('assertFfmpegRunnable', () => {
  it('passes when ffmpeg runs', async () => {
    await expect(assertFfmpegRunnable(await script('ok.sh', 'exit 0'))).resolves.toBeUndefined();
  });

  it('fails with a clear message when ffmpeg is missing or broken', async () => {
    await expect(assertFfmpegRunnable(path.join(dir, 'nope'))).rejects.toThrow(
      /Cannot run .*nope.*ENOENT/,
    );
    await expect(assertFfmpegRunnable(await script('broken.sh', 'exit 1'))).rejects.toThrow(
      /exited with code 1/,
    );
  });
});

function realStarter() {
  return createFfmpegThumbnailStarter({ ffmpegPath: 'ffmpeg' });
}

function makeVideo(videoPath: string, durationSeconds: number): void {
  const result = spawnSync('ffmpeg', [
    '-loglevel',
    'error',
    '-f',
    'lavfi',
    '-i',
    `testsrc=duration=${String(durationSeconds)}:size=640x360:rate=25`,
    '-pix_fmt',
    'yuv420p',
    videoPath,
  ]);
  expect(result.status).toBe(0);
}

async function script(name: string, body: string): Promise<string> {
  const scriptPath = path.join(dir, name);
  await writeFile(scriptPath, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  return scriptPath;
}

async function commitThumbnail(
  store: LocalThumbnailStore,
  outputPath: string,
  videoSource: SourceFingerprint = source,
  content = 'jpeg',
): Promise<void> {
  const tempPath = await store.prepare(outputPath);
  await writeFile(tempPath, content);
  await store.commit(tempPath, outputPath, videoSource);
}
