import { errorMessage } from '../domain/error-message.js';
import { buildOutputPath } from '../domain/output-path.js';
import type { FailureReason, JobOutcome, RunSummary, ThumbnailJob } from '../domain/types.js';
import type { Logger } from '../ports/logger.js';
import type { ProcessVideo } from './process-video.js';
import type { ScannedVideo, ScanVideos } from './scanner.js';
import { runWithConcurrency } from './worker-pool.js';

type PipelineDeps = {
  scanVideos: ScanVideos;
  processVideo: ProcessVideo;
  logger: Logger;
  now: () => number;
};

type PipelineConfig = {
  sourceRoot: string;
  outputRoot: string;
  concurrency: number;
  /** Stop the run once this many processes were abandoned (default: `concurrency`). */
  maxStuckProcesses?: number;
  /**
   * Stop the run once this many videos in a row failed for environmental reasons (store or spawn
   * errors, e.g. disk full or too many open files). Default: `max(10, concurrency)`: one blip can
   * fail every in-flight video at once, which must not stop the run, while a real outage is still
   * caught after a few seconds.
   */
  maxConsecutiveEnvironmentFailures?: number;
};

/** Failures caused by the environment (disk, mount, process limits), not by the video. */
type EnvironmentFailure = Extract<FailureReason, { kind: 'store_error' | 'spawn_error' }>;

/**
 * Raised when processes keep hanging even after being killed. Abandoned processes don't hold a
 * worker slot, so without this limit a stuck mount would pile up an unbounded number of them.
 */
export class TooManyStuckProcessesError extends Error {
  constructor(readonly stuckProcesses: number) {
    super(
      `${String(stuckProcesses)} ffmpeg processes could not be killed after timing out; ` +
        'the storage is probably unresponsive, stopping the run',
    );
    this.name = 'TooManyStuckProcessesError';
  }
}

/**
 * Raised when videos keep failing for reasons unrelated to the videos themselves. Without it a
 * full disk or broken output mount would turn every remaining video into a failure.
 */
export class RepeatedEnvironmentFailureError extends Error {
  constructor(
    readonly kind: EnvironmentFailure['kind'],
    readonly consecutiveFailures: number,
    lastMessage: string,
  ) {
    super(
      `${String(consecutiveFailures)} videos in a row failed with ${kind} (last: ${lastMessage}); ` +
        'this looks like an environment problem, not bad videos, stopping the run',
    );
    this.name = 'RepeatedEnvironmentFailureError';
  }
}

export async function runPipeline(
  deps: PipelineDeps,
  args: { config: PipelineConfig; signal?: AbortSignal | undefined },
): Promise<RunSummary> {
  const { config, signal } = args;
  const startedAt = deps.now();
  const counts = { processed: 0, generated: 0, skipped: 0, failed: 0, cancelled: 0 };
  const guardFailures = createFailureGuard({
    maxStuckProcesses: config.maxStuckProcesses ?? config.concurrency,
    maxConsecutiveEnvironmentFailures:
      config.maxConsecutiveEnvironmentFailures ?? Math.max(10, config.concurrency),
  });

  deps.logger.info({
    message: 'thumbnail run started',
    sourceRoot: config.sourceRoot,
    outputRoot: config.outputRoot,
    concurrency: config.concurrency,
  });

  try {
    await runWithConcurrency({
      items: (poolSignal) => deps.scanVideos({ root: config.sourceRoot, signal: poolSignal }),
      concurrency: config.concurrency,
      signal,
      handle: async (video, workerSignal) => {
        counts.processed++;
        const outcome = await deps.processVideo({
          job: toJob(config, video),
          signal: workerSignal,
        });
        counts[outcome.status]++;
        logOutcome(deps.logger, outcome);
        guardFailures(outcome);
      },
    });
  } catch (error) {
    // keep the progress made so far visible; the error itself is reported by the caller
    deps.logger.error({
      message: 'thumbnail run aborted',
      ...counts,
      durationMs: deps.now() - startedAt,
      error: errorMessage(error),
    });
    throw error;
  }

  const summary: RunSummary = { ...counts, durationMs: deps.now() - startedAt };
  deps.logger.info({ message: 'thumbnail run finished', ...summary });
  return summary;
}

function toJob(config: PipelineConfig, video: ScannedVideo): ThumbnailJob {
  return {
    videoPath: video.path,
    outputPath: buildOutputPath(config, video.path),
    source: { path: video.path, mtimeMs: video.mtimeMs, size: video.size },
  };
}

/**
 * Stops the run on failures that indicate a broken environment rather than bad videos.
 * Each limit throws exactly once (`===`), so concurrent workers don't raise duplicates.
 */
function createFailureGuard(limits: {
  maxStuckProcesses: number;
  maxConsecutiveEnvironmentFailures: number;
}): (outcome: JobOutcome) => void {
  let stuckProcesses = 0;
  let consecutiveEnvironmentFailures = 0;
  return (outcome) => {
    if (isStuckProcess(outcome) && ++stuckProcesses === limits.maxStuckProcesses) {
      throw new TooManyStuckProcessesError(stuckProcesses);
    }
    const environmentFailure = asEnvironmentFailure(outcome);
    if (environmentFailure === undefined) {
      if (outcome.status !== 'cancelled') {
        consecutiveEnvironmentFailures = 0;
      }
      return;
    }
    if (++consecutiveEnvironmentFailures === limits.maxConsecutiveEnvironmentFailures) {
      throw new RepeatedEnvironmentFailureError(
        environmentFailure.kind,
        consecutiveEnvironmentFailures,
        environmentFailure.message,
      );
    }
  };
}

function asEnvironmentFailure(outcome: JobOutcome): EnvironmentFailure | undefined {
  if (outcome.status !== 'failed') {
    return undefined;
  }
  const { reason } = outcome;
  return reason.kind === 'store_error' || reason.kind === 'spawn_error' ? reason : undefined;
}

function isStuckProcess(outcome: JobOutcome): boolean {
  return (
    outcome.status === 'failed' &&
    outcome.reason.kind === 'timeout' &&
    !outcome.reason.processExited
  );
}

function logOutcome(logger: Logger, outcome: JobOutcome): void {
  const { videoPath } = outcome.job;
  switch (outcome.status) {
    case 'generated':
      logger.debug({
        message: 'thumbnail generated',
        videoPath,
        attempts: outcome.attempts,
        durationMs: outcome.durationMs,
      });
      return;
    case 'skipped':
      logger.debug({ message: 'thumbnail up to date', videoPath });
      return;
    case 'cancelled':
      logger.debug({ message: 'thumbnail cancelled', videoPath });
      return;
    case 'failed':
      logger.warn({
        message: 'thumbnail failed',
        videoPath,
        attempts: outcome.attempts,
        failure: outcome.reason,
      });
      return;
  }
}
