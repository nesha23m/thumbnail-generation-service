import { describe, expect, it, vi } from 'vitest';
import { retry, sleep, type RetryPolicy } from '../../src/core/retry.js';

const policy: RetryPolicy = { maxAttempts: 4, baseDelayMs: 100, maxDelayMs: 250 };

function setup(results: string[], random = () => 1) {
  const delays: number[] = [];
  const run = vi.fn(() => Promise.resolve(results.shift() ?? 'exhausted'));
  const deps = {
    policy,
    sleep: (ms: number) => {
      delays.push(ms);
      return Promise.resolve();
    },
    random,
  };
  return { deps, run, delays };
}

describe('retry', () => {
  it('returns the first non-retryable result', async () => {
    const { deps, run, delays } = setup(['transient', 'ok']);

    const outcome = await retry(deps, { run, shouldRetry: (r) => r === 'transient' });

    expect(outcome).toEqual({ result: 'ok', attempts: 2 });
    expect(delays).toEqual([100]);
  });

  it('stops at maxAttempts with capped exponential backoff (jitter at its maximum)', async () => {
    const { deps, run, delays } = setup([]);

    const outcome = await retry(deps, { run, shouldRetry: () => true });

    expect(outcome.attempts).toBe(4);
    expect(run).toHaveBeenCalledTimes(4);
    expect(delays).toEqual([100, 200, 250]);
  });

  it('applies full jitter: a random fraction of the exponential cap', async () => {
    const { deps, run, delays } = setup([], () => 0.5);

    await retry(deps, { run, shouldRetry: () => true });

    expect(delays).toEqual([50, 100, 125]);
  });

  it('does not retry once the signal aborts', async () => {
    const { deps, run } = setup([]);

    const outcome = await retry(deps, {
      run,
      shouldRetry: () => true,
      signal: AbortSignal.abort(),
    });

    expect(outcome.attempts).toBe(1);
  });
});

describe('sleep', () => {
  it('resolves after the delay', async () => {
    const started = performance.now();

    await sleep(20);

    expect(performance.now() - started).toBeGreaterThanOrEqual(15);
  });

  it('resolves early without throwing when shutdown aborts the backoff', async () => {
    const controller = new AbortController();
    const started = performance.now();
    setTimeout(() => {
      controller.abort();
    }, 10);

    await expect(sleep(60_000, controller.signal)).resolves.toBeUndefined();
    expect(performance.now() - started).toBeLessThan(1_000);
  });

  it('resolves immediately when the signal is already aborted', async () => {
    await expect(sleep(60_000, AbortSignal.abort())).resolves.toBeUndefined();
  });
});
