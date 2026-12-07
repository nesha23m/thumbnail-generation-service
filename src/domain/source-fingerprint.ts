/**
 * Identifies the exact video a thumbnail was generated from. Stored with the thumbnail and
 * compared for equality, so freshness doesn't depend on comparing timestamps from different
 * clocks, and a video replaced by an older file (`cp -p`, rsync) is detected. The path tells
 * apart videos whose thumbnails would land on the same name (see the local thumbnail store).
 */
export type SourceFingerprint = {
  path: string;
  mtimeMs: number;
  size: number;
};

export function isSameSource(a: SourceFingerprint, b: SourceFingerprint): boolean {
  return a.path === b.path && a.mtimeMs === b.mtimeMs && a.size === b.size;
}
