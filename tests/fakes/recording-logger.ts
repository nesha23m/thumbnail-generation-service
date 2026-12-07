import type { LogEntry, Logger } from '../../src/ports/logger.js';

type Level = keyof Logger;

export function createRecordingLogger() {
  const entries: (LogEntry & { level: Level })[] = [];
  const record =
    (level: Level) =>
    (entry: LogEntry): void => {
      entries.push({ ...entry, level });
    };
  const logger: Logger = {
    debug: record('debug'),
    info: record('info'),
    warn: record('warn'),
    error: record('error'),
  };
  return { logger, entries };
}
