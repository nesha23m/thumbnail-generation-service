import path from 'node:path/posix';

const THUMBNAIL_EXTENSION = '.jpg';

/**
 * Mirrors the source tree under the output root and appends the thumbnail extension to the
 * full file name, so `a.mp4` and `a.mov` in the same folder never collide.
 * Paths are `/`-separated (see the file system port), hence `node:path/posix`.
 */
export function buildOutputPath(
  roots: { sourceRoot: string; outputRoot: string },
  videoPath: string,
): string {
  const relativePath = path.relative(roots.sourceRoot, videoPath);
  // `..` as a whole segment: a folder named `..cache` is still inside the source
  if (
    relativePath === '' ||
    relativePath === '..' ||
    relativePath.startsWith('../') ||
    path.isAbsolute(relativePath)
  ) {
    throw new Error(`Video path is outside the source root: ${videoPath}`);
  }
  return path.join(roots.outputRoot, relativePath + THUMBNAIL_EXTENSION);
}
