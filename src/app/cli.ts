#!/usr/bin/env node
import { pino } from 'pino';
import { z } from 'zod';
import { errorMessage } from '../domain/error-message.js';
import { createThumbnailRun } from './compose.js';
import { createLocalInfrastructure } from './infrastructure.js';
import { parseConfig, USAGE, type AppConfig } from './config.js';

const EXIT_OK = 0;
const EXIT_SOME_FAILED = 1;
const EXIT_FATAL = 2;
/** 128 + signal number, the Unix convention for "terminated by signal" (SIGHUP: terminal closed). */
const EXIT_INTERRUPTED: Record<ShutdownSignal, number> = {
  SIGINT: 130,
  SIGTERM: 143,
  SIGHUP: 129,
};

type ShutdownSignal = 'SIGINT' | 'SIGTERM' | 'SIGHUP';

async function main(argv: string[]): Promise<number> {
  let config: AppConfig | undefined;
  try {
    config = parseConfig(argv);
  } catch (error) {
    const details = error instanceof z.ZodError ? z.prettifyError(error) : errorMessage(error);
    console.error(`Invalid arguments:\n${details}\n\n${USAGE}`);
    return EXIT_FATAL;
  }
  if (config === undefined) {
    console.log(USAGE);
    return EXIT_OK;
  }

  const logger = pino({ level: config.logLevel, messageKey: 'message' });
  const controller = new AbortController();
  const shutdown: { signal?: ShutdownSignal } = {};
  const requestShutdown = (signalName: ShutdownSignal): void => {
    logger.info({ message: 'shutdown requested', signal: signalName });
    shutdown.signal = signalName;
    controller.abort();
  };
  for (const signalName of Object.keys(EXIT_INTERRUPTED) as ShutdownSignal[]) {
    process.once(signalName, requestShutdown);
  }

  const infrastructure = createLocalInfrastructure({ config, logger });
  const run = createThumbnailRun({ infrastructure, logger }, config);
  const summary = await run(controller.signal);
  if (shutdown.signal !== undefined) {
    // the run is incomplete; never report it as a success
    return EXIT_INTERRUPTED[shutdown.signal];
  }
  return summary.failed > 0 ? EXIT_SOME_FAILED : EXIT_OK;
}

// exitCode, not process.exit(): Node exits once pending output (the final log lines) is flushed
main(process.argv.slice(2)).then(
  (exitCode) => {
    process.exitCode = exitCode;
  },
  (error: unknown) => {
    console.error(errorMessage(error));
    process.exitCode = EXIT_FATAL;
  },
);
