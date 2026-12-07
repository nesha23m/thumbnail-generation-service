import { errorMessage } from '../domain/error-message.js';
import { isTransientReadError } from '../domain/transient-read-error.js';
import type { JobOutcome, ThumbnailJob } from '../domain/types.js';
import type { Logger } from '../ports/logger.js';
import { UnstorableNameError, type IThumbnailStore } from '../ports/thumbnail-store.js';
import type { GenerateThumbnail, ThumbnailAttempt } from './generate-thumbnail.js';
import { retry, type RetryDeps } from './retry.js';

type ProcessVideoDeps = {
  store: IThumbnailStore;
  generate: GenerateThumbnail;
  retryDeps: RetryDeps;
  logger: Logger;
  now: () => number;
};

type ProcessVideoArgs = {
  job: ThumbnailJob;
  signal?: AbortSignal | undefined;
};

export type ProcessVideo = (args: ProcessVideoArgs) => Promise<JobOutcome>;

/**
 * Full lifecycle of one video: skip if up to date, generate into a temp path with retries,
 * then commit or discard. Never throws: every outcome is returned as a typed result.
 */
export async function processVideo(
  deps: ProcessVideoDeps,
  args: ProcessVideoArgs,
): Promise<JobOutcome> {
  const { job, signal } = args;
  const startedAt = deps.now();

  let tempPath: string;
  try {
    if (await deps.store.isUpToDate(job.outputPath, job.source)) {
      return { status: 'skipped', job };
    }
    tempPath = await deps.store.prepare(job.outputPath);
  } catch (error) {
    return storeFailure(job, 0, error);
  }

  const { result, attempts } = await retry(deps.retryDeps, {
    run: async (attempt) => {
      if (attempt > 1) {
        // a partial image of the failed attempt must not pass as this attempt's output, and
        // ffmpeg without `-y` refuses to overwrite it
        await discardQuietly(deps, tempPath);
      }
      return deps.generate({ videoPath: job.videoPath, outputPath: tempPath, signal });
    },
    shouldRetry: isRetryable,
    signal,
  });

  if (result.status !== 'succeeded') {
    await discardQuietly(deps, tempPath);
    return result.status === 'cancelled'
      ? { status: 'cancelled', job }
      : { status: 'failed', job, attempts, reason: result.reason };
  }

  try {
    if (!(await deps.store.hasOutput(tempPath))) {
      await discardQuietly(deps, tempPath);
      return { status: 'failed', job, attempts, reason: { kind: 'no_output' } };
    }
    await deps.store.commit(tempPath, job.outputPath, job.source);
  } catch (error) {
    await discardQuietly(deps, tempPath);
    return storeFailure(job, attempts, error);
  }
  return { status: 'generated', job, attempts, durationMs: deps.now() - startedAt };
}

function storeFailure(job: ThumbnailJob, attempts: number, error: unknown): JobOutcome {
  return {
    status: 'failed',
    job,
    attempts,
    reason: {
      kind: error instanceof UnstorableNameError ? 'unstorable_name' : 'store_error',
      message: errorMessage(error),
    },
  };
}

/**
 * Only failures that may succeed on a second try. A non-zero ffmpeg exit is deterministic unless
 * stderr shows the connection or storage failed (see `isTransientReadError`).
 * A timed-out process that could not be killed is not retried: it may still write to the temp
 * path (which a retry would reuse), and whatever made it hang (e.g. a stuck mount) likely persists.
 */
function isRetryable(attempt: ThumbnailAttempt): boolean {
  if (attempt.status !== 'failed') {
    return false;
  }
  const { reason } = attempt;
  return (
    reason.kind === 'spawn_error' ||
    (reason.kind === 'timeout' && reason.processExited) ||
    (reason.kind === 'ffmpeg_error' && isTransientReadError(reason.stderr))
  );
}

async function discardQuietly(deps: ProcessVideoDeps, tempPath: string): Promise<void> {
  try {
    await deps.store.discard(tempPath);
  } catch (error) {
    deps.logger.warn({
      message: 'cannot discard temporary thumbnail',
      tempPath,
      error: errorMessage(error),
    });
  }
}
