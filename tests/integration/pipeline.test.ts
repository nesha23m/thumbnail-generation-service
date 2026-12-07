import { describe, expect, it, vi } from 'vitest';
import { generateThumbnail } from '../../src/core/generate-thumbnail.js';
import {
  RepeatedEnvironmentFailureError,
  runPipeline,
  TooManyStuckProcessesError,
} from '../../src/core/pipeline.js';
import { processVideo } from '../../src/core/process-video.js';
import { scanVideos } from '../../src/core/scanner.js';
import type { SourceFingerprint } from '../../src/domain/source-fingerprint.js';
import { createVideoFilter, DEFAULT_VIDEO_EXTENSIONS } from '../../src/domain/video-filter.js';
import { createFakeProcessStarter, type BehaviourFor } from '../fakes/fake-process.js';
import { createInMemoryFileSystem } from '../fakes/in-memory-file-system.js';
import { createInMemoryThumbnailStore } from '../fakes/in-memory-thumbnail-store.js';
import { createRecordingLogger } from '../fakes/recording-logger.js';

const config = { sourceRoot: '/videos', outputRoot: '/thumbs', concurrency: 3 };

type SetupOptions = {
  existing?: Record<string, SourceFingerprint>;
  timeoutMs?: number;
  failCommit?: boolean;
};

function setup(behaviourFor: BehaviourFor, options: SetupOptions = {}) {
  const timeoutMs = options.timeoutMs ?? 30;
  const fs = createInMemoryFileSystem({
    '/videos/a.mp4': { mtimeMs: 1_000 },
    '/videos/b.mov': { mtimeMs: 1_000 },
    '/videos/notes.txt': {},
    '/videos/2024/c.mkv': { mtimeMs: 1_000 },
    '/videos/2024/broken.mp4': { mtimeMs: 1_000 },
    '/videos/2024/slow.mp4': { mtimeMs: 1_000 },
    '/videos/2024/trip/d.webm': { mtimeMs: 1_000 },
    '/videos/2024/trip/e.avi': { mtimeMs: 1_000 },
  });
  const fake = createFakeProcessStarter(behaviourFor);
  const fakeStore = createInMemoryThumbnailStore({
    existing: options.existing ?? {},
    failCommit: options.failCommit ?? false,
  });
  const { logger, entries } = createRecordingLogger();
  const now = (): number => 0;
  const isVideo = createVideoFilter(DEFAULT_VIDEO_EXTENSIONS);

  const deps = {
    scanVideos: (args: Parameters<typeof scanVideos>[1]) =>
      scanVideos({ fs, isVideo, logger, entryConcurrency: 16 }, args),
    processVideo: (args: Parameters<typeof processVideo>[1]) =>
      processVideo(
        {
          store: fakeStore.store,
          generate: (generateArgs) =>
            generateThumbnail(
              { startProcess: fake.start, timeoutMs, killGraceMs: 30 },
              generateArgs,
            ),
          retryDeps: {
            policy: { maxAttempts: 2, baseDelayMs: 0, maxDelayMs: 0 },
            sleep: () => Promise.resolve(),
            random: () => 0,
          },
          logger,
          now,
        },
        args,
      ),
    logger,
    now,
  };
  return { deps, fake, entries, ...fakeStore };
}

const realisticBehaviour: BehaviourFor = (videoPath) => {
  if (videoPath.endsWith('broken.mp4')) {
    return { exitCode: 1, stderr: 'moov atom not found' };
  }
  if (videoPath.endsWith('slow.mp4')) {
    return { hang: true };
  }
  return { durationMs: 2 };
};

describe('runPipeline', () => {
  it('generates, skips and fails videos independently and reports a summary', async () => {
    const { deps, fake, thumbnails, entries } = setup(realisticBehaviour, {
      existing: {
        '/thumbs/a.mp4.jpg': { path: '/videos/a.mp4', mtimeMs: 1_000, size: 1_000 },
      },
    });

    const summary = await runPipeline(deps, { config });

    expect(summary).toMatchObject({
      processed: 7,
      generated: 4,
      skipped: 1,
      failed: 2,
      cancelled: 0,
    });
    expect([...thumbnails.keys()].sort()).toEqual([
      '/thumbs/2024/c.mkv.jpg',
      '/thumbs/2024/trip/d.webm.jpg',
      '/thumbs/2024/trip/e.avi.jpg',
      '/thumbs/a.mp4.jpg',
      '/thumbs/b.mov.jpg',
    ]);
    expect(fake.killed).toEqual(['/videos/2024/slow.mp4', '/videos/2024/slow.mp4']);
    expect(fake.peakConcurrency()).toBeLessThanOrEqual(config.concurrency);
    expect(
      entries.find(
        (entry) =>
          entry.message === 'thumbnail failed' && entry.videoPath === '/videos/2024/broken.mp4',
      ),
    ).toMatchObject({ level: 'warn', failure: { kind: 'ffmpeg_error' } });
  });

  it('is idempotent: a second run skips everything already generated', async () => {
    const { deps } = setup(() => ({}));

    await runPipeline(deps, { config });
    const second = await runPipeline(deps, { config });

    expect(second).toMatchObject({ processed: 7, skipped: 7, generated: 0 });
  });

  it('stops the run when too many processes cannot be killed', async () => {
    const { deps } = setup(() => ({ hang: true, ignoreKill: true }));

    await expect(
      runPipeline(deps, { config: { ...config, maxStuckProcesses: 2 } }),
    ).rejects.toThrow(TooManyStuckProcessesError);
  });

  it('stops the run on repeated environment failures and logs the progress so far', async () => {
    const { deps, entries } = setup(() => ({}), { failCommit: true });

    await expect(
      runPipeline(deps, { config: { ...config, maxConsecutiveEnvironmentFailures: 3 } }),
    ).rejects.toThrow(RepeatedEnvironmentFailureError);
    expect(entries.find((entry) => entry.message === 'thumbnail run aborted')).toMatchObject({
      level: 'error',
      failed: 3,
    });
  });

  it('does not count per-video failures as environment failures', async () => {
    const { deps } = setup(() => ({ exitCode: 1, stderr: 'Invalid data' }));

    await expect(
      runPipeline(deps, { config: { ...config, maxConsecutiveEnvironmentFailures: 2 } }),
    ).resolves.toMatchObject({ failed: 7 });
  });

  it('tolerates a few stuck processes below the limit', async () => {
    const { deps } = setup((videoPath) =>
      videoPath.endsWith('slow.mp4') ? { hang: true, ignoreKill: true } : {},
    );

    await expect(runPipeline(deps, { config })).resolves.toMatchObject({
      generated: 6,
      failed: 1,
    });
  });

  it('kills running processes and stops scanning on shutdown', async () => {
    // long timeout: only the shutdown may kill processes in this test
    const { deps, fake } = setup(() => ({ hang: true }), { timeoutMs: 60_000 });
    const controller = new AbortController();

    const run = runPipeline(deps, { config, signal: controller.signal });
    await vi.waitFor(() => {
      expect(fake.running()).toBe(config.concurrency);
    });
    controller.abort();
    const summary = await run;

    expect(summary.cancelled).toBe(3);
    expect(summary.processed).toBe(3);
    expect(fake.killed).toHaveLength(3);
  });
});
