import { describe, expect, it } from 'vitest';
import { isTransientReadError } from '../../src/domain/transient-read-error.js';

describe('isTransientReadError', () => {
  it.each([
    'https://bucket/a.mp4: Connection reset by peer',
    '[tcp @ 0x1] Connection timed out',
    '[tcp @ 0x1] Connection to tcp://storage:443 failed: Connection refused',
    '/mnt/videos/a.mp4: Operation timed out',
    'Network is unreachable',
    '[https @ 0x1] HTTP error 503 Service Unavailable\nServer returned 5XX Server Error reply',
    '/mnt/nfs/a.mp4: Input/output error',
    '/mnt/nfs/a.mp4: Stale file handle',
    'Resource temporarily unavailable',
  ])('retries a failure of the connection or storage: %s', (stderr) => {
    expect(isTransientReadError(stderr)).toBe(true);
  });

  it.each([
    '/v/a.mp4: Invalid data found when processing input',
    'moov atom not found',
    '/v/a.mp4: No such file or directory',
    '/v/a.mp4: Permission denied',
    'Server returned 404 Not Found',
    '',
  ])('does not retry a failure of the video itself: %s', (stderr) => {
    expect(isTransientReadError(stderr)).toBe(false);
  });
});
