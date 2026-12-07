import type { Stats } from 'node:fs';
import { lstat, readdir, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import type { FileInfo, IFileSystem } from '../ports/file-system.js';

/**
 * Local POSIX implementation of the file system port: runs the CLI and the Docker image, and shows
 * the port can be implemented on POSIX. In production an implementation of the port is injected.
 */
export function createNodeFileSystem(): IFileSystem {
  return {
    async listFiles(directory) {
      const names = await readdir(directory);
      return names.map((name) => path.posix.join(directory, name));
    },
    async openFile(filePath) {
      const own = await lstat(filePath);
      // a second call only for links: the target's metadata, which also fails for a broken link
      const target = own.isSymbolicLink() ? await stat(filePath) : own;
      return toFileInfo(filePath, target, own.isSymbolicLink());
    },
    realPath: (filePath) => realpath(filePath),
  };
}

function toFileInfo(filePath: string, stats: Stats, isSymbolicLink: boolean): FileInfo {
  return {
    name: path.posix.basename(filePath),
    permissions: stats.mode & 0o777,
    size: stats.size,
    isDirectory: stats.isDirectory(),
    mtimeMs: stats.mtimeMs,
    isSymbolicLink,
  };
}
