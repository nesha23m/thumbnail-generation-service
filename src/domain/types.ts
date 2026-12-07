import type { SourceFingerprint } from './source-fingerprint.js';

export type ThumbnailJob = {
  videoPath: string;
  outputPath: string;
  source: SourceFingerprint;
};

export type ProcessFailureReason =
  | { kind: 'ffmpeg_error'; exitCode: number; stderr: string }
  /** `processExited: false`: the killed process didn't exit within the grace period; abandoned. */
  | { kind: 'timeout'; timeoutMs: number; processExited: boolean }
  | { kind: 'spawn_error'; message: string };

export type FailureReason =
  | ProcessFailureReason
  /** ffmpeg exited with 0 but wrote nothing (e.g. no decodable frame at the seek position). */
  | { kind: 'no_output' }
  | { kind: 'store_error'; message: string }
  /** The thumbnail's name can't be stored (e.g. too long); this video's problem, not the store's. */
  | { kind: 'unstorable_name'; message: string };

export type JobOutcome =
  | { status: 'generated'; job: ThumbnailJob; attempts: number; durationMs: number }
  | { status: 'skipped'; job: ThumbnailJob }
  | { status: 'failed'; job: ThumbnailJob; attempts: number; reason: FailureReason }
  | { status: 'cancelled'; job: ThumbnailJob };

export type RunSummary = Record<JobOutcome['status'], number> & {
  /** Videos taken from the scan and handled in this run; after a shutdown this is less than the tree holds. */
  processed: number;
  durationMs: number;
};
