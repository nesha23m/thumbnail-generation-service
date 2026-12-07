import type { StartThumbnailProcess } from '../../src/ports/process-runner.js';

export type FakeProcessBehaviour = {
  exitCode?: number;
  stderr?: string;
  durationMs?: number;
  /** Never completes on its own; only `kill()` ends it. */
  hang?: boolean;
  /** `kill()` has no effect (e.g. process stuck in uninterruptible I/O). */
  ignoreKill?: boolean;
  startError?: Error;
  completionError?: Error;
};

export type BehaviourFor = (videoPath: string, attempt: number) => FakeProcessBehaviour;

/** What a SIGKILLed process reports: 128 + 9. */
const KILLED_EXIT_CODE = 137;

/** Controllable stand-in for ffmpeg that records starts, kills and peak concurrency. */
export function createFakeProcessStarter(behaviourFor: BehaviourFor = () => ({})) {
  const attemptsByPath = new Map<string, number>();
  const started: string[] = [];
  const killed: string[] = [];
  const concurrency = { running: 0, peak: 0 };

  const start: StartThumbnailProcess = (videoPath) => {
    const attempt = (attemptsByPath.get(videoPath) ?? 0) + 1;
    attemptsByPath.set(videoPath, attempt);
    const behaviour = behaviourFor(videoPath, attempt);
    if (behaviour.startError) {
      throw behaviour.startError;
    }

    started.push(videoPath);
    concurrency.running++;
    concurrency.peak = Math.max(concurrency.peak, concurrency.running);

    const { promise, resolve, reject } = Promise.withResolvers<number>();
    const completion = promise.finally(() => {
      concurrency.running--;
    });
    completion.catch(() => undefined);

    if (behaviour.hang !== true) {
      setTimeout(() => {
        if (behaviour.completionError) {
          reject(behaviour.completionError);
        } else {
          resolve(behaviour.exitCode ?? 0);
        }
      }, behaviour.durationMs ?? 0);
    }

    return {
      kill: () => {
        killed.push(videoPath);
        if (behaviour.ignoreKill !== true) {
          resolve(KILLED_EXIT_CODE);
        }
      },
      waitForCompletion: () => completion,
      getStderr: () => behaviour.stderr ?? '',
    };
  };

  return {
    start,
    started,
    killed,
    running: () => concurrency.running,
    peakConcurrency: () => concurrency.peak,
  };
}
