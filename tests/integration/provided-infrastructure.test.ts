import { writeFileSync } from 'node:fs';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createThumbnailRun } from '../../src/app/compose.js';
import { parseConfig, type AppConfig } from '../../src/app/config.js';
import { createProvidedInfrastructure } from '../../src/app/infrastructure.js';
import type { IFileSystem } from '../../src/ports/file-system.js';
import type { StartThumbnailProcess } from '../../src/ports/process-runner.js';
import { createInMemoryFileSystem } from '../fakes/in-memory-file-system.js';
import { createRecordingLogger } from '../fakes/recording-logger.js';

let outputRoot: string;

beforeEach(async () => {
  outputRoot = await mkdtemp(path.join(tmpdir(), 'thumbnail-provided-'));
});

afterEach(async () => {
  await rm(outputRoot, { recursive: true, force: true });
});

/** Stand-in for the provided (e.g. remote) implementation of our file system port. */
const providedFileSystem = createInMemoryFileSystem({
  '/remote/videos/a.mp4': { size: 1_000, mtimeMs: 1 },
  '/remote/videos/2024/b.mov': { size: 2_000, mtimeMs: 2 },
});

/** Stand-in for the provided `startThumbnailProcess`: writes the image and exits 0. */
const startThumbnailProcess: StartThumbnailProcess = (videoPath, outputPath) => {
  writeFileSync(outputPath, `thumbnail of ${videoPath}`);
  return {
    kill: () => undefined,
    waitForCompletion: () => Promise.resolve(0),
    getStderr: () => '',
  };
};

describe('createProvidedInfrastructure', () => {
  it('runs the unchanged core against the provided file system and thumbnail process', async () => {
    const { logger } = createRecordingLogger();
    const config = appConfig();
    const infrastructure = createProvidedInfrastructure({
      config,
      logger,
      provided: { fileSystem: providedFileSystem, startThumbnailProcess },
    });
    const run = createThumbnailRun({ infrastructure, logger }, config);

    const first = await run(new AbortController().signal);
    const second = await run(new AbortController().signal);

    expect(first).toMatchObject({ processed: 2, generated: 2, failed: 0 });
    expect(second).toMatchObject({ processed: 2, skipped: 2 });
    expect(await readFile(path.join(outputRoot, '2024', 'b.mov.jpg'), 'utf8')).toBe(
      'thumbnail of /remote/videos/2024/b.mov',
    );
    expect((await readdir(outputRoot)).sort()).toEqual([
      '.thumbnail-fingerprints',
      '2024',
      'a.mp4.jpg',
    ]);
  });

  it('keeps going past remote names that are invalid or too long for the local disk', async () => {
    const { logger, entries } = createRecordingLogger();
    const config = appConfig();
    const longNames = Array.from(
      { length: 30 },
      (_, index) => `/remote/videos/${'n'.repeat(300)}${String(index)}.mp4`,
    );
    const inner = createInMemoryFileSystem({ '/remote/videos/a.mp4': {} });
    const fileSystem: IFileSystem = {
      ...inner,
      listFiles: () =>
        Promise.resolve(['/remote/videos/a.mp4', '/remote/videos/../../etc/x.mp4', ...longNames]),
      openFile: async (entryPath) =>
        entryPath === '/remote/videos' || entryPath === '/remote/videos/a.mp4'
          ? inner.openFile(entryPath)
          : { ...(await inner.openFile('/remote/videos/a.mp4')), name: path.basename(entryPath) },
    };
    const infrastructure = createProvidedInfrastructure({
      config,
      logger,
      provided: { fileSystem, startThumbnailProcess },
    });

    const summary = await createThumbnailRun(
      { infrastructure, logger },
      config,
    )(new AbortController().signal);

    expect(summary).toMatchObject({ generated: 1, failed: 30 });
    const failureKinds = entries
      .filter((entry) => entry.message === 'thumbnail failed')
      .map((entry) => (entry.failure as { kind: string }).kind);
    expect(new Set(failureKinds)).toEqual(new Set(['unstorable_name']));
    expect(entries).toContainEqual(
      expect.objectContaining({ level: 'warn', message: 'skipping invalid listed path' }),
    );
  });

  it.each([
    { concurrency: 2, expected: 16 },
    { concurrency: 40, expected: 40 },
  ])(
    'scans with max(16, concurrency) requests in flight (concurrency $concurrency)',
    async ({ concurrency, expected }) => {
      const { logger } = createRecordingLogger();
      const config = appConfig(['--concurrency', String(concurrency)]);
      const counting = createInFlightCounter(
        createInMemoryFileSystem(
          Object.fromEntries(
            Array.from({ length: 100 }, (_, index) => [`/remote/videos/v${String(index)}.mp4`, {}]),
          ),
        ),
      );
      const infrastructure = createProvidedInfrastructure({
        config,
        logger,
        provided: { fileSystem: counting.fs, startThumbnailProcess },
      });

      await createThumbnailRun({ infrastructure, logger }, config)(new AbortController().signal);

      expect(counting.maxInFlight()).toBe(expected);
    },
  );
});

function createInFlightCounter(inner: IFileSystem): { fs: IFileSystem; maxInFlight: () => number } {
  let inFlight = 0;
  let maxInFlight = 0;
  return {
    fs: {
      ...inner,
      async openFile(entryPath) {
        inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise((resolve) => setImmediate(resolve));
        inFlight--;
        return inner.openFile(entryPath);
      },
    },
    maxInFlight: () => maxInFlight,
  };
}

function appConfig(extraArgs: string[] = []): AppConfig {
  const parsed = parseConfig(['--source', '/remote/videos', '--output', outputRoot, ...extraArgs]);
  if (parsed === undefined) {
    throw new Error('unexpected help');
  }
  return parsed;
}
