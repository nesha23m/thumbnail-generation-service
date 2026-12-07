import { errorMessage } from '../domain/error-message.js';

type RunWithConcurrencyArgs<T> = {
  /**
   * Creates the source. It receives the pool's signal, which also aborts when a handler fails,
   * so a lazy source (e.g. a directory walk) stops promptly instead of blocking a waiting worker.
   */
  items: (signal: AbortSignal) => AsyncIterable<T>;
  concurrency: number;
  /**
   * Handles one item. The signal aborts on external cancellation or when another handler (or the
   * source) fails, so long-running work such as ffmpeg processes can be stopped.
   */
  handle: (item: T, signal: AbortSignal) => Promise<void>;
  signal?: AbortSignal | undefined;
};

/**
 * Pulls items from the source on demand with at most `concurrency` handlers in flight.
 * Items are only pulled when a worker is free, so a lazy source is never read ahead.
 * On abort, workers stop pulling new items and in-flight handlers are signalled.
 * If a handler or the source throws, the remaining handlers are aborted and awaited before the
 * error is rethrown (an `AggregateError` if several failed), so nothing keeps running in the
 * background.
 */
export async function runWithConcurrency<T>(args: RunWithConcurrencyArgs<T>): Promise<void> {
  const failure = new AbortController();
  const signal = args.signal ? AbortSignal.any([args.signal, failure.signal]) : failure.signal;
  const iterator = args.items(signal)[Symbol.asyncIterator]();
  const pull = serialize(() => iterator.next());
  const errors: unknown[] = [];

  const worker = async (): Promise<void> => {
    try {
      while (!signal.aborted) {
        const next = await pull();
        if (next.done === true) {
          return;
        }
        await args.handle(next.value, signal);
      }
    } catch (error) {
      errors.push(error);
      failure.abort(error);
    }
  };

  try {
    await Promise.all(Array.from({ length: args.concurrency }, worker));
  } finally {
    await iterator.return?.();
  }
  if (errors.length === 1) {
    throw errors[0];
  }
  if (errors.length > 1) {
    throw new AggregateError(
      errors,
      `${String(errors.length)} workers failed; first: ${errorMessage(errors[0])}`,
    );
  }
}

/** Generic async iterators are not safe to call `next()` on concurrently, so queue the calls. */
function serialize<R>(fn: () => Promise<R>): () => Promise<R> {
  let tail: Promise<unknown> = Promise.resolve();
  return () => {
    const result = tail.then(fn);
    tail = result.catch(() => undefined);
    return result;
  };
}
