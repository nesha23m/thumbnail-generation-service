import {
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
import { createThumbnailRun } from '../../src/app/compose.js';
import { parseConfig, type AppConfig } from '../../src/app/config.js';
import { createLocalInfrastructure } from '../../src/app/infrastructure.js';
import { createRecordingLogger } from '../fakes/recording-logger.js';

/**
 * End-to-end through the composition root with real adapters, using a fake ffmpeg script:
 * it writes "jpeg" to its last argument, fails for `bad.mp4`, and writes nothing for `empty.mp4`.
 * It matches the full file name: temp paths contain random UUIDs, which can contain "bad".
 */
const FAKE_FFMPEG = `#!/bin/sh
[ "$1" = "-version" ] && exit 0
for last; do :; done
case "$*" in
  */bad.mp4*) echo "Invalid data found" >&2; exit 1 ;;
  */empty.mp4*) exit 0 ;;
esac
echo jpeg > "$last"
`;

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'thumbnail-compose-'));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe('createThumbnailRun', () => {
  it('runs the full pipeline with real adapters and leaves a clean output tree', async () => {
    await files(['videos/ok/a.mp4', 'videos/only-bad/bad.mp4', 'videos/notes.txt']);

    const summary = await run(config(path.join(dir, 'videos')));

    expect(summary).toMatchObject({ processed: 2, generated: 1, failed: 1 });
    expect(await tree(path.join(dir, 'out'))).toEqual([
      '.thumbnail-fingerprints',
      '.thumbnail-fingerprints/ok',
      '.thumbnail-fingerprints/ok/a.mp4.jpg.json',
      'ok',
      'ok/a.mp4.jpg',
    ]);
  });

  it('follows a symlinked source root', async () => {
    await files(['videos/a.mp4']);
    await symlink(path.join(dir, 'videos'), path.join(dir, 'videos-link'));

    const summary = await run(config(path.join(dir, 'videos-link')));

    expect(summary).toMatchObject({ processed: 1, generated: 1 });
    expect(await readFile(path.join(dir, 'out', 'a.mp4.jpg'), 'utf8')).toBe('jpeg\n');
  });

  it('processes videos linked into the source tree from elsewhere, once each', async () => {
    await files(['videos/2024/a.mp4', 'archive/b.mp4', 'archive/2020/c.mp4']);
    await symlink(path.join(dir, 'archive', 'b.mp4'), path.join(dir, 'videos', 'b.mp4'));
    await symlink(path.join(dir, 'archive'), path.join(dir, 'videos', 'archive'));
    await symlink(path.join(dir, 'videos', '2024'), path.join(dir, 'videos', 'also-2024'));
    await symlink(path.join(dir, 'videos'), path.join(dir, 'videos', '2024', 'loop'));

    const summary = await run(config(path.join(dir, 'videos')));

    expect(summary).toMatchObject({ processed: 4, generated: 4, failed: 0 });
    expect((await tree(path.join(dir, 'out'))).filter((entry) => entry.endsWith('.jpg'))).toEqual([
      '2024/a.mp4.jpg',
      'archive/2020/c.mp4.jpg',
      'archive/b.mp4.jpg',
      'b.mp4.jpg',
    ]);
  });

  it('regenerates the thumbnail of a linked video when the target changes', async () => {
    await files(['archive/a.mp4']);
    await mkdir(path.join(dir, 'videos'));
    await symlink(path.join(dir, 'archive', 'a.mp4'), path.join(dir, 'videos', 'a.mp4'));
    await run(config(path.join(dir, 'videos')));

    await writeFile(path.join(dir, 'archive', 'a.mp4'), 'a longer, re-encoded video');
    await utimes(path.join(dir, 'archive', 'a.mp4'), new Date(), new Date(Date.now() + 5_000));

    await expect(run(config(path.join(dir, 'videos')))).resolves.toMatchObject({ generated: 1 });
  });

  it('fails fast before scanning when the ffmpeg binary is missing', async () => {
    await files(['videos/a.mp4']);
    const appConfig = { ...config(path.join(dir, 'videos')), ffmpegPath: path.join(dir, 'nope') };

    await expect(run(appConfig)).rejects.toThrow(/Cannot run .*nope/);
    expect(await tree(path.join(dir, 'out'))).toEqual([]);
  });

  it('skips macOS AppleDouble files next to videos', async () => {
    await files(['videos/a.mp4', 'videos/._a.mp4']);

    await expect(run(config(path.join(dir, 'videos')))).resolves.toMatchObject({
      processed: 1,
      generated: 1,
    });
  });

  it('reports no_output when ffmpeg exits 0 without writing a file', async () => {
    await files(['videos/empty.mp4']);
    const { logger, entries } = createRecordingLogger();

    const summary = await run(config(path.join(dir, 'videos')), logger);

    expect(summary).toMatchObject({ failed: 1 });
    expect(entries).toContainEqual(
      expect.objectContaining({ message: 'thumbnail failed', failure: { kind: 'no_output' } }),
    );
    expect(await tree(path.join(dir, 'out'))).toEqual([]);
  });
});

function config(sourceRoot: string): AppConfig {
  const parsed = parseConfig([
    '--source',
    sourceRoot,
    '--output',
    path.join(dir, 'out'),
    '--ffmpeg-path',
    path.join(dir, 'fake-ffmpeg.sh'),
  ]);
  if (parsed === undefined) {
    throw new Error('unexpected help');
  }
  return parsed;
}

async function run(appConfig: AppConfig, logger = createRecordingLogger().logger) {
  await writeFile(path.join(dir, 'fake-ffmpeg.sh'), FAKE_FFMPEG, { mode: 0o755 });
  const infrastructure = createLocalInfrastructure({ config: appConfig, logger });
  return createThumbnailRun({ infrastructure, logger }, appConfig)(new AbortController().signal);
}

async function files(relativePaths: string[]): Promise<void> {
  for (const relativePath of relativePaths) {
    const filePath = path.join(dir, relativePath);
    await mkdir(path.dirname(filePath), { recursive: true });
    await writeFile(filePath, 'video');
  }
}

async function tree(root: string): Promise<string[]> {
  const entries = await readdir(root, { recursive: true }).catch(() => []);
  return entries.sort();
}
