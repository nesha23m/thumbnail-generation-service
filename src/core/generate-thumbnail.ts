import { errorMessage } from '../domain/error-message.js';
import type { ProcessFailureReason } from '../domain/types.js';
import type { IProcess, StartThumbnailProcess } from '../ports/process-runner.js';

export type ThumbnailAttempt =
  | { status: 'succeeded' }
  | { status: 'failed'; reason: ProcessFailureReason }
  | { status: 'cancelled' };

type GenerateThumbnailDeps = {
  startProcess: StartThumbnailProcess;
  timeoutMs: number;
  /** How long to wait for a killed process to exit before abandoning it. */
  killGraceMs: number;
};

type GenerateThumbnailArgs = {
  videoPath: string;
  outputPath: string;
  signal?: AbortSignal | undefined;
};

export type GenerateThumbnail = (args: GenerateThumbnailArgs) => Promise<ThumbnailAttempt>;

/**
 * ffmpeg prints the actual error last, so the tail is kept; enough to diagnose, small enough for
 * a log entry. Applied here as well because the provided implementation may not cap stderr.
 */
const MAX_STDERR_LENGTH = 4_000;

/**
 * Runs a single ffmpeg attempt. The process is killed when it exceeds the timeout or the
 * signal aborts. A killed process that still does not exit within `killGraceMs` (e.g. stuck in
 * uninterruptible I/O on a network mount) is abandoned so it cannot block a worker forever.
 * Never throws: every outcome is returned as a typed result.
 */
export async function generateThumbnail(
  deps: GenerateThumbnailDeps,
  args: GenerateThumbnailArgs,
): Promise<ThumbnailAttempt> {
  if (args.signal?.aborted) {
    return { status: 'cancelled' };
  }
  let child: IProcess;
  try {
    child = deps.startProcess(args.videoPath, args.outputPath);
  } catch (error) {
    return spawnFailure(error);
  }
  return superviseProcess(deps, child, args.signal);
}

async function superviseProcess(
  deps: GenerateThumbnailDeps,
  child: IProcess,
  signal: AbortSignal | undefined,
): Promise<ThumbnailAttempt> {
  const stop: { reason?: 'timeout' | 'cancelled' } = {};
  const abandoned = Promise.withResolvers<{ abandoned: true }>();
  const timers: ReturnType<typeof setTimeout>[] = [];
  const terminate = (reason: 'timeout' | 'cancelled'): void => {
    if (stop.reason !== undefined) {
      return;
    }
    stop.reason = reason;
    child.kill();
    timers.push(
      setTimeout(() => {
        abandoned.resolve({ abandoned: true });
      }, deps.killGraceMs),
    );
  };
  timers.push(
    setTimeout(() => {
      terminate('timeout');
    }, deps.timeoutMs),
  );
  const onAbort = (): void => {
    terminate('cancelled');
  };
  signal?.addEventListener('abort', onAbort, { once: true });

  let completion: { exitCode: number } | { error: unknown } | { abandoned: true };
  try {
    completion = await Promise.race([
      child.waitForCompletion().then((exitCode) => ({ exitCode })),
      abandoned.promise,
    ]);
  } catch (error) {
    completion = { error };
  } finally {
    for (const timer of timers) {
      clearTimeout(timer);
    }
    signal?.removeEventListener('abort', onAbort);
  }

  if (stop.reason === 'cancelled') {
    return { status: 'cancelled' };
  }
  if (stop.reason === 'timeout') {
    return {
      status: 'failed',
      reason: {
        kind: 'timeout',
        timeoutMs: deps.timeoutMs,
        processExited: !('abandoned' in completion),
      },
    };
  }
  if ('exitCode' in completion) {
    return exitCodeResult(child, completion.exitCode);
  }
  return spawnFailure('error' in completion ? completion.error : 'process abandoned');
}

function exitCodeResult(child: IProcess, exitCode: number): ThumbnailAttempt {
  if (exitCode === 0) {
    return { status: 'succeeded' };
  }
  return {
    status: 'failed',
    reason: {
      kind: 'ffmpeg_error',
      exitCode,
      stderr: child.getStderr().slice(-MAX_STDERR_LENGTH),
    },
  };
}

function spawnFailure(error: unknown): ThumbnailAttempt {
  return { status: 'failed', reason: { kind: 'spawn_error', message: errorMessage(error) } };
}
