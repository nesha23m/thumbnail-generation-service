import { setTimeout as delay } from 'node:timers/promises';
import { describe, expect, it } from 'vitest';
import { runWithConcurrency } from '../../src/core/worker-pool.js';

async function* numbers(count: number, pulled: number[] = []) {
  for (let n = 0; n < count; n++) {
    pulled.push(n);
    await Promise.resolve();
    yield n;
  }
}

describe('runWithConcurrency', () => {
  it('handles every item exactly once', async () => {
    const handled: number[] = [];

    await runWithConcurrency({
      items: () => numbers(20),
      concurrency: 4,
      handle: async (n) => {
        await delay(1);
        handled.push(n);
      },
    });

    expect(handled.sort((a, b) => a - b)).toEqual([...Array(20).keys()]);
  });

  it('never exceeds the concurrency limit', async () => {
    let running = 0;
    let peak = 0;

    await runWithConcurrency({
      items: () => numbers(30),
      concurrency: 3,
      handle: async () => {
        running++;
        peak = Math.max(peak, running);
        await delay(2);
        running--;
      },
    });

    expect(peak).toBe(3);
  });

  it('aborts in-flight handlers and rethrows when a handler fails', async () => {
    const abortedItems: number[] = [];
    const pulled: number[] = [];

    const run = runWithConcurrency({
      items: () => numbers(100, pulled),
      concurrency: 3,
      handle: async (n, signal) => {
        if (n === 0) {
          await delay(5);
          throw new Error('boom');
        }
        await new Promise<void>((resolve) => {
          signal.addEventListener('abort', () => {
            abortedItems.push(n);
            resolve();
          });
        });
      },
    });

    await expect(run).rejects.toThrow('boom');
    expect(abortedItems.sort()).toEqual([1, 2]);
    expect(pulled).toHaveLength(3);
  });

  it('reports every error when several handlers fail', async () => {
    const run = runWithConcurrency({
      items: () => numbers(2),
      concurrency: 2,
      handle: async (n) => {
        await delay(1);
        throw new Error(`failed ${String(n)}`);
      },
    });

    const error: unknown = await run.catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(AggregateError);
    expect((error as AggregateError).errors.map((e: Error) => e.message).sort()).toEqual([
      'failed 0',
      'failed 1',
    ]);
  });

  it('rethrows source errors after in-flight handlers settle', async () => {
    let settled = 0;
    async function* failingSource() {
      yield 1;
      await delay(1);
      throw new Error('listing failed');
    }

    const run = runWithConcurrency({
      items: () => failingSource(),
      concurrency: 2,
      handle: async (_n, signal) => {
        await new Promise((resolve) => {
          signal.addEventListener('abort', resolve);
        });
        settled++;
      },
    });

    await expect(run).rejects.toThrow('listing failed');
    expect(settled).toBe(1);
  });

  it('signals the source when a handler fails, so a worker waiting on it is released', async () => {
    async function* slowSource(signal: AbortSignal) {
      yield 1;
      // simulates a long walk through non-video files: nothing to yield until aborted
      await new Promise((resolve) => {
        signal.addEventListener('abort', resolve);
      });
    }

    const run = runWithConcurrency({
      items: slowSource,
      concurrency: 2,
      handle: async () => {
        await delay(1);
        throw new Error('boom');
      },
    });

    await expect(run).rejects.toThrow('boom');
  });

  it('stops pulling new items after the signal aborts', async () => {
    const controller = new AbortController();
    const pulled: number[] = [];

    await runWithConcurrency({
      items: () => numbers(100, pulled),
      concurrency: 2,
      signal: controller.signal,
      handle: async (n) => {
        if (n === 3) {
          controller.abort();
        }
        await delay(1);
      },
    });

    expect(pulled.length).toBeLessThan(10);
  });
});
