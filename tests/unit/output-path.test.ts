import { describe, expect, it } from 'vitest';
import { buildOutputPath } from '../../src/domain/output-path.js';

const roots = { sourceRoot: '/videos', outputRoot: '/thumbs' };

describe('buildOutputPath', () => {
  it('mirrors the source tree and keeps the original extension in the name', () => {
    expect(buildOutputPath(roots, '/videos/2024/trip/a.mp4')).toBe('/thumbs/2024/trip/a.mp4.jpg');
  });

  it('does not collide for same-named videos with different extensions', () => {
    expect(buildOutputPath(roots, '/videos/a.mp4')).not.toBe(
      buildOutputPath(roots, '/videos/a.mov'),
    );
  });

  it('rejects paths outside the source root', () => {
    expect(() => buildOutputPath(roots, '/other/a.mp4')).toThrow(/outside the source root/);
    expect(() => buildOutputPath(roots, '/videos')).toThrow(/outside the source root/);
    expect(() => buildOutputPath(roots, '/videos/../a.mp4')).toThrow(/outside the source root/);
  });

  it('accepts folders and files whose names start with two dots', () => {
    expect(buildOutputPath(roots, '/videos/..cache/a.mp4')).toBe('/thumbs/..cache/a.mp4.jpg');
    expect(buildOutputPath(roots, '/videos/..a.mp4')).toBe('/thumbs/..a.mp4.jpg');
  });
});
