import { generateThumbnail, type GenerateThumbnail } from '../core/generate-thumbnail.js';
import { runPipeline } from '../core/pipeline.js';
import { processVideo } from '../core/process-video.js';
import { sleep } from '../core/retry.js';
import { scanVideos } from '../core/scanner.js';
import { createVideoFilter } from '../domain/video-filter.js';
import type { RunSummary } from '../domain/types.js';
import type { Logger } from '../ports/logger.js';
import type { AppConfig } from './config.js';
import type { Infrastructure } from './infrastructure.js';

/** A killed process normally exits within milliseconds; 5 s is ample before it's abandoned. */
const KILL_GRACE_MS = 5_000;
/**
 * Only transient failures are retried (spawn errors, timeouts, network or storage errors in
 * ffmpeg's stderr); 1 s gives a blip time to pass.
 */
const RETRY_BASE_DELAY_MS = 1_000;
const RETRY_MAX_DELAY_MS = 30_000;
/**
 * The scan needs about `concurrency` × latency / time per video requests in flight to keep the
 * workers busy (measured: at 20 ms per request, 16 at a time gives ~650 videos/s, 64 ~1,700). It
 * grows with the workers, so it's capped by the same limit, and never drops below 16: with few
 * workers the scan must still get through non-video entries quickly, and on a local disk 16
 * already reaches the maximum.
 */
const MIN_ENTRY_CONCURRENCY = 16;

type ThumbnailRunDeps = {
  infrastructure: Infrastructure;
  logger: Logger;
};

/**
 * Composition root: wires the core to whichever infrastructure is injected (local stand-ins for
 * the CLI, or the provided file system and thumbnail process). The core never knows which.
 */
export function createThumbnailRun(
  deps: ThumbnailRunDeps,
  config: AppConfig,
): (signal: AbortSignal) => Promise<RunSummary> {
  const { infrastructure, logger } = deps;
  const { fs, store, startProcess } = infrastructure;
  const isVideo = createVideoFilter(config.extensions);
  const retryDeps = {
    policy: {
      maxAttempts: config.maxAttempts,
      baseDelayMs: RETRY_BASE_DELAY_MS,
      maxDelayMs: RETRY_MAX_DELAY_MS,
    },
    sleep,
    random: Math.random,
  };
  const entryConcurrency = Math.max(MIN_ENTRY_CONCURRENCY, config.concurrency);
  const now = (): number => performance.now();
  const generate: GenerateThumbnail = (args) =>
    generateThumbnail(
      { startProcess, timeoutMs: config.timeoutMs, killGraceMs: KILL_GRACE_MS },
      args,
    );

  return async (signal) => {
    const sourceRoot = await infrastructure.setUp(config.sourceRoot);
    try {
      return await runPipeline(
        {
          scanVideos: (args) => scanVideos({ fs, isVideo, logger, entryConcurrency }, args),
          processVideo: (args) => processVideo({ store, generate, retryDeps, logger, now }, args),
          logger,
          now,
        },
        { config: { ...config, sourceRoot }, signal },
      );
    } finally {
      await infrastructure.tearDown();
    }
  };
}
