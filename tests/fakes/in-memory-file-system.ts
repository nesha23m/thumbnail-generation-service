import path from 'node:path';
import type { FileInfo, IFileSystem } from '../../src/ports/file-system.js';

export type FakeFile = {
  size?: number;
  mtimeMs?: number;
  /** Makes this entry a symlink to the given absolute path (a file, a directory or nothing). */
  linkTo?: string;
};

export type InMemoryFileSystemOptions = {
  /** Both `openFile` and listing fail. */
  unreadablePaths?: string[];
  /** `openFile` works but listing fails (e.g. a directory without read permission). */
  unlistablePaths?: string[];
};

/** Like the POSIX limit on links in a row; beyond it a path is treated as a loop (ELOOP). */
const MAX_LINK_HOPS = 40;

/**
 * Builds a tree from absolute file paths; parent directories are derived automatically.
 * Symlinks (`linkTo`) are resolved like POSIX does, also in the middle of a path.
 */
export function createInMemoryFileSystem(
  files: Record<string, FakeFile>,
  options: InMemoryFileSystemOptions = {},
): IFileSystem {
  const directories = collectDirectories(Object.keys(files));
  const unreadable = new Set(options.unreadablePaths);
  const unlistable = new Set(options.unlistablePaths);
  const allPaths = [...Object.keys(files), ...directories];

  const fs: IFileSystem = {
    listFiles(directory) {
      return attempt(() => {
        if (unreadable.has(directory) || unlistable.has(directory)) {
          throw fsError('EACCES', directory);
        }
        const real = resolve(directory);
        if (!directories.has(real)) {
          throw fsError('ENOENT', directory);
        }
        return allPaths
          .filter((entry) => entry !== real && path.posix.dirname(entry) === real)
          .sort()
          .map((entry) => path.posix.join(directory, path.posix.basename(entry)));
      });
    },
    openFile(entryPath) {
      return attempt(() => {
        if (unreadable.has(entryPath)) {
          throw fsError('EACCES', entryPath);
        }
        const parent = resolve(path.posix.dirname(entryPath));
        const own = path.posix.join(parent, path.posix.basename(entryPath));
        return {
          ...describe(resolve(own), entryPath),
          isSymbolicLink: files[own]?.linkTo !== undefined,
        };
      });
    },
    realPath(entryPath) {
      return attempt(() => {
        const real = resolve(entryPath);
        if (!directories.has(real) && files[real] === undefined) {
          throw fsError('ENOENT', entryPath);
        }
        return real;
      });
    },
  };
  return fs;

  /** Resolves every link along the path. */
  function resolve(entryPath: string, hops = 0): string {
    if (hops > MAX_LINK_HOPS) {
      throw fsError('ELOOP', entryPath);
    }
    let resolved = '/';
    for (const segment of entryPath.split('/').filter((part) => part !== '')) {
      const next = path.posix.join(resolved, segment);
      const link = files[next]?.linkTo;
      resolved = link === undefined ? next : resolve(link, hops + 1);
    }
    return resolved;
  }

  function describe(realPath: string, requestedPath: string): FileInfo {
    const name = path.posix.basename(requestedPath);
    if (directories.has(realPath)) {
      return { ...fileInfo(name), isDirectory: true, permissions: 0o755 };
    }
    const file = files[realPath];
    if (file === undefined) {
      throw fsError('ENOENT', requestedPath);
    }
    return { ...fileInfo(name), size: file.size ?? 1_000, mtimeMs: file.mtimeMs ?? 1_000 };
  }
}

function attempt<T>(operation: () => T): Promise<T> {
  try {
    return Promise.resolve(operation());
  } catch (error) {
    return Promise.reject(error instanceof Error ? error : new Error(String(error)));
  }
}

function collectDirectories(filePaths: string[]): Set<string> {
  const directories = new Set<string>();
  for (const filePath of filePaths) {
    let directory = path.posix.dirname(filePath);
    while (!directories.has(directory)) {
      directories.add(directory);
      const parent = path.posix.dirname(directory);
      if (parent === directory) {
        break;
      }
      directory = parent;
    }
  }
  return directories;
}

function fileInfo(name: string): FileInfo {
  return {
    name,
    permissions: 0o644,
    size: 0,
    mtimeMs: 0,
    isDirectory: false,
    isSymbolicLink: false,
  };
}

function fsError(code: string, entryPath: string): Error {
  return Object.assign(new Error(`${code}: ${entryPath}`), { code });
}
