import { describe, expect, it } from 'vitest';
import type { GenerateThumbnail, ThumbnailAttempt } from '../../src/core/generate-thumbnail.js';
import { processVideo } from '../../src/core/process-video.js';
import type { ThumbnailJob } from '../../src/domain/types.js';
import { UnstorableNameError } from '../../src/ports/thumbnail-store.js';
import {
  createInMemoryThumbnailStore,
  type InMemoryThumbnailStoreOptions,
} from '../fakes/in-memory-thumbnail-store.js';
import { createRecordingLogger } from '../fakes/recording-logger.js';

const job: ThumbnailJob = {
  videoPath: '/v/a.mp4',
  outputPath: '/t/a.mp4.jpg',
  source: { path: '/v/a.mp4', mtimeMs: 1_000, size: 5_000 },
};

const timeout: ThumbnailAttempt = {
  status: 'failed',
  reason: { kind: 'timeout', timeoutMs: 10, processExited: true },
};
const ffmpegError: ThumbnailAttempt = {
  status: 'failed',
  reason: { kind: 'ffmpeg_error', exitCode: 1, stderr: 'Invalid data' },
};

function setup(attempts: ThumbnailAttempt[], storeOptions: InMemoryThumbnailStoreOptions = {}) {
  const fakeStore = createInMemoryThumbnailStore(storeOptions);
  const calls: string[] = [];
  const generate: GenerateThumbnail = (args) => {
    calls.push(args.outputPath);
    return Promise.resolve(attempts.shift() ?? { status: 'succeeded' });
  };
  const deps = {
    store: fakeStore.store,
    generate,
    retryDeps: {
      policy: { maxAttempts: 3, baseDelayMs: 0, maxDelayMs: 0 },
      sleep: () => Promise.resolve(),
      random: () => 0,
    },
    logger: createRecordingLogger().logger,
    now: () => 0,
  };
  return { deps, calls, ...fakeStore };
}

describe('processVideo', () => {
  it('skips videos whose thumbnail was generated from this exact video', async () => {
    const { deps, calls } = setup([], { existing: { [job.outputPath]: job.source } });

    await expect(processVideo(deps, { job })).resolves.toEqual({ status: 'skipped', job });
    expect(calls).toEqual([]);
  });

  it('regenerates when the video was replaced by an older file (mtime preserved by cp -p)', async () => {
    const { deps, thumbnails } = setup([], {
      existing: { [job.outputPath]: { ...job.source, mtimeMs: 2_000 } },
    });

    const outcome = await processVideo(deps, { job });

    expect(outcome.status).toBe('generated');
    expect(thumbnails.get(job.outputPath)).toEqual(job.source);
  });

  it('regenerates when the video size changed', async () => {
    const { deps } = setup([], {
      existing: { [job.outputPath]: { ...job.source, size: 4_000 } },
    });

    await expect(processVideo(deps, { job })).resolves.toMatchObject({ status: 'generated' });
  });

  it('writes to a temp path and commits it on success', async () => {
    const { deps, calls, thumbnails } = setup([{ status: 'succeeded' }]);

    const outcome = await processVideo(deps, { job });

    expect(outcome).toMatchObject({ status: 'generated', attempts: 1 });
    expect(calls).toEqual(['/t/a.mp4.jpg.tmp']);
    expect(thumbnails.has(job.outputPath)).toBe(true);
  });

  it('retries a timeout and succeeds', async () => {
    const { deps } = setup([timeout, { status: 'succeeded' }]);

    await expect(processVideo(deps, { job })).resolves.toMatchObject({
      status: 'generated',
      attempts: 2,
    });
  });

  it("discards the failed attempt's output before retrying", async () => {
    const { deps } = setup([timeout, { status: 'succeeded' }]);
    const events: string[] = [];
    const { generate, store } = deps;
    deps.generate = (args) => {
      events.push('generate');
      return generate(args);
    };
    deps.store = {
      ...store,
      discard: (tempPath) => {
        events.push('discard');
        return store.discard(tempPath);
      },
    };

    await expect(processVideo(deps, { job })).resolves.toMatchObject({ status: 'generated' });
    expect(events).toEqual(['generate', 'discard', 'generate']);
  });

  it('does not retry an ffmpeg error caused by the video itself, and discards the temp file', async () => {
    const { deps, calls, discarded, thumbnails } = setup([ffmpegError]);

    const outcome = await processVideo(deps, { job });

    expect(outcome).toEqual({
      status: 'failed',
      job,
      attempts: 1,
      reason: { kind: 'ffmpeg_error', exitCode: 1, stderr: 'Invalid data' },
    });
    expect(calls).toHaveLength(1);
    expect(discarded).toEqual(['/t/a.mp4.jpg.tmp']);
    expect(thumbnails.has(job.outputPath)).toBe(false);
  });

  it('retries an ffmpeg error caused by the connection to the storage', async () => {
    const { deps, calls } = setup([
      {
        status: 'failed',
        reason: { kind: 'ffmpeg_error', exitCode: 1, stderr: '/v/a.mp4: Connection reset by peer' },
      },
    ]);

    await expect(processVideo(deps, { job })).resolves.toMatchObject({
      status: 'generated',
      attempts: 2,
    });
    expect(calls).toHaveLength(2);
  });

  it('does not retry a timeout whose process could not be killed', async () => {
    const stuck: ThumbnailAttempt = {
      status: 'failed',
      reason: { kind: 'timeout', timeoutMs: 10, processExited: false },
    };
    const { deps, calls } = setup([stuck]);

    await expect(processVideo(deps, { job })).resolves.toMatchObject({
      status: 'failed',
      attempts: 1,
      reason: { kind: 'timeout', processExited: false },
    });
    expect(calls).toHaveLength(1);
  });

  it('gives up after maxAttempts retryable failures', async () => {
    const { deps } = setup([timeout, timeout, timeout]);

    await expect(processVideo(deps, { job })).resolves.toMatchObject({
      status: 'failed',
      attempts: 3,
      reason: { kind: 'timeout' },
    });
  });

  it('reports cancellation without counting it as a failure', async () => {
    const { deps, discarded } = setup([{ status: 'cancelled' }]);

    await expect(processVideo(deps, { job })).resolves.toEqual({ status: 'cancelled', job });
    expect(discarded).toHaveLength(1);
  });

  it('reports no_output when ffmpeg succeeds without writing a file, and does not retry', async () => {
    const { deps, calls, discarded, thumbnails } = setup([], { noOutput: true });

    await expect(processVideo(deps, { job })).resolves.toEqual({
      status: 'failed',
      job,
      attempts: 1,
      reason: { kind: 'no_output' },
    });
    expect(calls).toHaveLength(1);
    expect(discarded).toEqual(['/t/a.mp4.jpg.tmp']);
    expect(thumbnails.has(job.outputPath)).toBe(false);
  });

  it('reports store_error when the commit fails', async () => {
    const { deps, discarded } = setup([], { failCommit: true });

    await expect(processVideo(deps, { job })).resolves.toMatchObject({
      status: 'failed',
      reason: { kind: 'store_error', message: 'disk full' },
    });
    expect(discarded).toHaveLength(1);
  });

  it.each(['isUpToDate', 'prepare'] as const)(
    'reports store_error without starting ffmpeg when %s fails (e.g. output not writable)',
    async (method) => {
      const { deps, calls } = setup([]);
      deps.store = {
        ...deps.store,
        [method]: () => Promise.reject(new Error('EACCES: permission denied')),
      };

      await expect(processVideo(deps, { job })).resolves.toEqual({
        status: 'failed',
        job,
        attempts: 0,
        reason: { kind: 'store_error', message: 'EACCES: permission denied' },
      });
      expect(calls).toEqual([]);
    },
  );

  it('reports unstorable_name when the store cannot hold the name', async () => {
    const { deps, calls } = setup([]);
    deps.store = {
      ...deps.store,
      isUpToDate: () => Promise.reject(new UnstorableNameError(job.outputPath)),
    };

    await expect(processVideo(deps, { job })).resolves.toMatchObject({
      status: 'failed',
      reason: { kind: 'unstorable_name' },
    });
    expect(calls).toEqual([]);
  });

  it('keeps the original outcome and logs a warning when the temp file cannot be discarded', async () => {
    const { deps } = setup([ffmpegError]);
    const { logger, entries } = createRecordingLogger();
    deps.logger = logger;
    deps.store = { ...deps.store, discard: () => Promise.reject(new Error('EBUSY')) };

    await expect(processVideo(deps, { job })).resolves.toMatchObject({
      status: 'failed',
      reason: { kind: 'ffmpeg_error' },
    });
    expect(entries).toContainEqual(
      expect.objectContaining({ message: 'cannot discard temporary thumbnail', error: 'EBUSY' }),
    );
  });
});
