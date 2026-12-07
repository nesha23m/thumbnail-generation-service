import { setTimeout as delay } from 'node:timers/promises';

export type RetryPolicy = {
  maxAttempts: number;
  baseDelayMs: number;
  maxDelayMs: number;
};

type Sleep = (ms: number, signal?: AbortSignal) => Promise<void>;

export type RetryDeps = {
  policy: RetryPolicy;
  sleep: Sleep;
  /** Returns a number in [0, 1); injected so backoff is deterministic in tests. */
  random: () => number;
};

type RetryArgs<T> = {
  /** Receives the attempt number, starting at 1. */
  run: (attempt: number) => Promise<T>;
  shouldRetry: (result: T) => boolean;
  signal?: AbortSignal | undefined;
};

/** Runs `run` until it returns a non-retryable result, attempts run out, or the signal aborts. */
export async function retry<T>(
  deps: RetryDeps,
  args: RetryArgs<T>,
): Promise<{ result: T; attempts: number }> {
  for (let attempt = 1; ; attempt++) {
    const result = await args.run(attempt);
    if (
      attempt >= deps.policy.maxAttempts ||
      !args.shouldRetry(result) ||
      args.signal?.aborted === true
    ) {
      return { result, attempts: attempt };
    }
    await deps.sleep(backoffDelayMs(deps, attempt), args.signal);
  }
}

/** Resolves after `ms`, or early (without throwing) when the signal aborts. */
export const sleep: Sleep = (ms, signal) =>
  delay(ms, undefined, signal ? { signal } : {}).catch(() => undefined);

/**
 * Capped exponential backoff with full jitter: a random delay between 0 and the exponential cap,
 * so many workers failing at the same moment (e.g. a storage blip) don't retry in lockstep.
 */
function backoffDelayMs(deps: RetryDeps, attempt: number): number {
  const cap = Math.min(deps.policy.maxDelayMs, deps.policy.baseDelayMs * 2 ** (attempt - 1));
  return Math.round(deps.random() * cap);
}
