import { isSameSource, type SourceFingerprint } from '../../src/domain/source-fingerprint.js';
import type { IThumbnailStore } from '../../src/ports/thumbnail-store.js';

export type InMemoryThumbnailStoreOptions = {
  /** outputPath -> fingerprint of the video existing thumbnails were generated from. */
  existing?: Record<string, SourceFingerprint>;
  failCommit?: boolean;
  /** Simulates ffmpeg exiting with 0 without writing a file. */
  noOutput?: boolean;
};

export function createInMemoryThumbnailStore(options: InMemoryThumbnailStoreOptions = {}) {
  const thumbnails = new Map(Object.entries(options.existing ?? {}));
  const discarded: string[] = [];

  const store: IThumbnailStore = {
    isUpToDate: (outputPath, source) => {
      const recorded = thumbnails.get(outputPath);
      return Promise.resolve(recorded !== undefined && isSameSource(recorded, source));
    },
    prepare: (outputPath) => Promise.resolve(`${outputPath}.tmp`),
    hasOutput: () => Promise.resolve(options.noOutput !== true),
    commit: (_tempPath, outputPath, source) => {
      if (options.failCommit === true) {
        return Promise.reject(new Error('disk full'));
      }
      thumbnails.set(outputPath, source);
      return Promise.resolve();
    },
    discard: (tempPath) => {
      discarded.push(tempPath);
      return Promise.resolve();
    },
  };

  return { store, thumbnails, discarded };
}
