/**
 * Structured logging: a constant `message` plus fields, so logs can be filtered and aggregated.
 * Our own minimal type keeps the core independent of a logging library; pino matches it as is.
 */
export type LogEntry = { message: string } & Record<string, unknown>;

type LogFn = (entry: LogEntry) => void;

export type Logger = {
  debug: LogFn;
  info: LogFn;
  warn: LogFn;
  error: LogFn;
};
