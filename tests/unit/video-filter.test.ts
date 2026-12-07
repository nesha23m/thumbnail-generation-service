import { describe, expect, it } from 'vitest';
import {
  createVideoFilter,
  DEFAULT_VIDEO_EXTENSIONS,
  isIgnoredDirectory,
} from '../../src/domain/video-filter.js';

describe('createVideoFilter', () => {
  const isVideo = createVideoFilter(DEFAULT_VIDEO_EXTENSIONS);

  it('accepts known video extensions case-insensitively', () => {
    expect(isVideo('/a/movie.mp4')).toBe(true);
    expect(isVideo('/a/MOVIE.MOV')).toBe(true);
    expect(isVideo('C:/Users/me/Videos/clip.mp4')).toBe(true);
  });

  it('rejects other files and files without an extension', () => {
    expect(isVideo('/a/photo.jpg')).toBe(false);
    expect(isVideo('/src/index.ts')).toBe(false);
    expect(isVideo('/Volumes/USB/._clip.mp4')).toBe(false);
    expect(isVideo('/a/README')).toBe(false);
    expect(isVideo('/a/.mp4')).toBe(false);
  });

  it('accepts extensions configured with or without a leading dot', () => {
    const custom = createVideoFilter(['.MKV', 'webm']);
    expect(custom('/a/x.mkv')).toBe(true);
    expect(custom('/a/x.webm')).toBe(true);
    expect(custom('/a/x.mp4')).toBe(false);
  });
});

describe('isIgnoredDirectory', () => {
  it('ignores volume bookkeeping folders only (macOS, and drives formatted by Windows)', () => {
    expect(isIgnoredDirectory('/Volumes/USB/.Trashes')).toBe(true);
    expect(isIgnoredDirectory('/Volumes/USB/.Spotlight-V100')).toBe(true);
    expect(isIgnoredDirectory('D:/$RECYCLE.BIN')).toBe(true);
    expect(isIgnoredDirectory('D:/System Volume Information')).toBe(true);
    expect(isIgnoredDirectory('/Volumes/USB/Holidays')).toBe(false);
  });

  it('matches case-insensitively, as names on FAT and NTFS drives are', () => {
    expect(isIgnoredDirectory('C:/$Recycle.Bin')).toBe(true);
    expect(isIgnoredDirectory('D:/system volume information')).toBe(true);
  });
});
