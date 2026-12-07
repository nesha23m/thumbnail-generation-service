import path from 'node:path/posix';

/**
 * The file system port promises `<directory>/<name>`, but a remote store's keys may contain `..`
 * or `/`. Such a path must be skipped: reaching `buildOutputPath` it would stop the whole run.
 */
export function isListedChild(directory: string, entryPath: string): boolean {
  const name = path.basename(entryPath);
  return (
    name !== '' &&
    name !== '.' &&
    name !== '..' &&
    entryPath === `${directory.replace(/\/+$/, '')}/${name}`
  );
}
