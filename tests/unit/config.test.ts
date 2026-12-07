import { describe, expect, it } from 'vitest';
import { parseConfig } from '../../src/app/config.js';
import { DEFAULT_VIDEO_EXTENSIONS } from '../../src/domain/video-filter.js';

const required = ['--source', '/videos', '--output', '/thumbs'];

describe('parseConfig', () => {
  it('applies defaults', () => {
    expect(parseConfig(required)).toMatchObject({
      sourceRoot: '/videos',
      outputRoot: '/thumbs',
      extensions: DEFAULT_VIDEO_EXTENSIONS,
      maxAttempts: 2,
      ffmpegPath: 'ffmpeg',
    });
  });

  it('parses a custom extension list and drops empty entries', () => {
    expect(parseConfig([...required, '--extensions', 'mp4, .MKV,,'])?.extensions).toEqual([
      'mp4',
      '.MKV',
    ]);
  });

  it('rejects an extension list with no usable entries', () => {
    expect(() => parseConfig([...required, '--extensions', ''])).toThrow(/at least one/);
    expect(() => parseConfig([...required, '--extensions', ' , . '])).toThrow(/at least one/);
  });

  it('rejects missing roots and invalid numbers', () => {
    expect(() => parseConfig(['--source', '/videos'])).toThrow();
    expect(() => parseConfig([...required, '--concurrency', '0'])).toThrow();
    expect(() => parseConfig([...required, '--concurrency', '100000'])).toThrow(/at most/);
  });

  it('returns undefined when help is requested', () => {
    expect(parseConfig(['--help'])).toBeUndefined();
  });
});
