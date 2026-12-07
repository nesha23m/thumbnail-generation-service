import type { SourceFingerprint } from '../domain/source-fingerprint.js';

/**
 * Where thumbnails are written. Generation writes to a temporary path first and is only
 * committed on success, so a crash or failed ffmpeg run never leaves a partial thumbnail.
 * Each thumbnail is stored with the fingerprint of the video it was generated from
 * (local: a file in a hidden folder of the output; object storage: object metadata).
 */
/**
 * The store cannot hold a thumbnail under this name (e.g. longer than the disk allows, or bytes
 * it rejects). Caused by one video's name, not by the store, so it must not stop the run.
 */
export class UnstorableNameError extends Error {
  constructor(
    readonly outputPath: string,
    options?: ErrorOptions,
  ) {
    super(`Cannot store a thumbnail under this name: ${outputPath}`, options);
    this.name = 'UnstorableNameError';
  }
}

export interface IThumbnailStore {
  /**
   * True only if the thumbnail exists and was generated from exactly this version of the video.
   * This and `commit` throw `UnstorableNameError` when the name itself can't be stored.
   */
  isUpToDate(outputPath: string, source: SourceFingerprint): Promise<boolean>;
  /** Returns a temporary path to write to. Nothing is created at the destination yet. */
  prepare(outputPath: string): Promise<string>;
  /** True if something non-empty was written to the temp path. */
  hasOutput(tempPath: string): Promise<boolean>;
  commit(tempPath: string, outputPath: string, source: SourceFingerprint): Promise<void>;
  discard(tempPath: string): Promise<void>;
}
