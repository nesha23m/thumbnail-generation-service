import path from 'node:path/posix';

/**
 * `ts` (MPEG transport stream) is deliberately left out: it is also the TypeScript extension,
 * so any source tree containing code would flood ffmpeg with failures. Opt in with `--extensions`.
 */
export const DEFAULT_VIDEO_EXTENSIONS: readonly string[] = [
  'mp4',
  'm4v',
  'mov',
  'mkv',
  'avi',
  'webm',
  'wmv',
  'flv',
  'mpg',
  'mpeg',
  '3gp',
];

/**
 * Volume bookkeeping folders that never hold the user's videos, also on drives formatted by
 * Windows and mounted here. Lowercase, and matched case-insensitively (`$Recycle.Bin`,
 * `$RECYCLE.BIN`).
 */
const IGNORED_DIRECTORY_NAMES = new Set([
  '.trashes',
  '.spotlight-v100',
  '.fseventsd',
  '.temporaryitems',
  '$recycle.bin',
  'system volume information',
]);

export type IsVideo = (filePath: string) => boolean;

export function createVideoFilter(extensions: readonly string[]): IsVideo {
  const allowed = new Set(extensions.map(normalizeExtension));
  return (filePath) =>
    !isAppleDoubleFile(filePath) && allowed.has(normalizeExtension(path.extname(filePath)));
}

export function isIgnoredDirectory(directoryPath: string): boolean {
  return IGNORED_DIRECTORY_NAMES.has(path.basename(directoryPath).toLowerCase());
}

/**
 * macOS writes a `._<name>` metadata file next to every file on non-Apple volumes (exFAT/FAT USB
 * drives, SMB shares). It carries the video's extension but is not a video.
 */
function isAppleDoubleFile(filePath: string): boolean {
  return path.basename(filePath).startsWith('._');
}

function normalizeExtension(extension: string): string {
  return extension.replace(/^\./, '').toLowerCase();
}
