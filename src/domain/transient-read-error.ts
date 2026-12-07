/**
 * ffmpeg's messages for failures of the connection or the storage, not of the video: a non-zero
 * exit with one of these in stderr is worth another attempt. Anything else (corrupt or
 * unsupported data) fails the same way again, so it isn't retried.
 */
const TRANSIENT_READ_ERRORS = [
  /connection reset by peer/i,
  /connection (timed out|refused)/i,
  /operation timed out/i,
  /network is unreachable/i,
  /server returned 5xx/i,
  /input\/output error/i,
  /stale file handle/i,
  /resource temporarily unavailable/i,
];

export function isTransientReadError(stderr: string): boolean {
  return TRANSIENT_READ_ERRORS.some((pattern) => pattern.test(stderr));
}
