import { availableParallelism } from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { z } from 'zod';
import { DEFAULT_VIDEO_EXTENSIONS } from '../domain/video-filter.js';

/** More parallel ffmpeg processes than this only thrashes CPU, disk and memory. */
const MAX_CONCURRENCY = Math.max(64, availableParallelism() * 4);

const configSchema = z.object({
  // absolute, in the `/`-separated form the core and the file system port use
  sourceRoot: z
    .string()
    .min(1)
    .transform((value) => path.resolve(value)),
  outputRoot: z
    .string()
    .min(1)
    .transform((value) => path.resolve(value)),
  concurrency: z.coerce
    .number()
    .int()
    .positive()
    .max(MAX_CONCURRENCY, `at most ${String(MAX_CONCURRENCY)} parallel processes`)
    // ffmpeg is CPU-bound locally (measured: throughput grows up to the core count); raise it for
    // slow or remote storage, where the processes mostly wait on I/O
    .default(availableParallelism()),
  // one frame normally takes well under a second; 120 s leaves room for slow network storage
  // while still freeing a worker held by a hung read
  timeoutMs: z.coerce.number().int().positive().default(120_000),
  // a second attempt only for transient failures; a non-zero ffmpeg exit is not retried
  maxAttempts: z.coerce.number().int().min(1).max(10).default(2),
  extensions: z
    .string()
    .optional()
    .transform((value) =>
      value === undefined
        ? DEFAULT_VIDEO_EXTENSIONS
        : value
            .split(',')
            .map((ext) => ext.trim())
            .filter((ext) => ext.replace(/^\./, '') !== ''),
    )
    .pipe(z.array(z.string()).min(1, 'at least one video extension is required')),
  ffmpegPath: z.string().min(1).default('ffmpeg'),
  logLevel: z.enum(['debug', 'info', 'warn', 'error']).default('info'),
});

export type AppConfig = z.infer<typeof configSchema>;

export const USAGE = `Usage: thumbnail-gen --source <dir> --output <dir> [options]

Options:
  -s, --source <dir>         Root directory to scan for videos (required)
  -o, --output <dir>         Root directory for thumbnails (required)
  -c, --concurrency <n>      Parallel ffmpeg processes (default: CPU count)
      --timeout-ms <ms>      Per-attempt timeout (default: 120000)
      --max-attempts <n>     Attempts for retryable failures (default: 2)
      --extensions <list>    Comma-separated video extensions
      --ffmpeg-path <path>   ffmpeg binary for the local stand-in (default: ffmpeg)
      --log-level <level>    debug | info | warn | error (default: info)
  -h, --help                 Show this help`;

/** Returns `undefined` when help was requested. Throws on invalid input. */
export function parseConfig(argv: string[]): AppConfig | undefined {
  const { values } = parseArgs({
    args: argv,
    strict: true,
    options: {
      source: { type: 'string', short: 's' },
      output: { type: 'string', short: 'o' },
      concurrency: { type: 'string', short: 'c' },
      'timeout-ms': { type: 'string' },
      'max-attempts': { type: 'string' },
      extensions: { type: 'string' },
      'ffmpeg-path': { type: 'string' },
      'log-level': { type: 'string' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  if (values.help === true) {
    return undefined;
  }
  return configSchema.parse({
    sourceRoot: values.source,
    outputRoot: values.output,
    concurrency: values.concurrency,
    timeoutMs: values['timeout-ms'],
    maxAttempts: values['max-attempts'],
    extensions: values.extensions,
    ffmpegPath: values['ffmpeg-path'],
    logLevel: values['log-level'],
  });
}
