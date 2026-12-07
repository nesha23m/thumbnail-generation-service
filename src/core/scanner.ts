import { errorMessage } from '../domain/error-message.js';
import { isListedChild } from '../domain/listed-path.js';
import { isIgnoredDirectory, type IsVideo } from '../domain/video-filter.js';
import type { FileInfo, IFileSystem } from '../ports/file-system.js';
import type { Logger } from '../ports/logger.js';
import { createLinkPolicy, type PendingDirectory } from './link-policy.js';

type ScanDeps = {
  fs: IFileSystem;
  isVideo: IsVideo;
  logger: Logger;
  /**
   * How many entries of one directory are described at a time. On remote storage each `openFile`
   * is a request, so the scan runs at about this number / latency; one at a time it would starve
   * the workers. It also bounds how much is held besides the listing.
   */
  entryConcurrency: number;
};

export type ScanArgs = {
  root: string;
  signal?: AbortSignal | undefined;
};

export type ScannedVideo = FileInfo & { path: string };

export type ScanVideos = (args: ScanArgs) => AsyncIterable<ScannedVideo>;

/**
 * Lazily walks the tree (iterative DFS) and yields video files one at a time, so the consumer
 * controls the pace (backpressure) and found videos are never accumulated in memory. One
 * directory listing is held at a time, plus the stack of directories still to visit. Entries of
 * a directory are described in parallel batches of `entryConcurrency`.
 * A root that is missing, not a directory, or cannot be listed is a configuration error and
 * throws; unreadable directories and entries below it are logged and skipped. Symlinks are
 * followed as described in `createLinkPolicy`.
 */
export async function* scanVideos(deps: ScanDeps, args: ScanArgs): AsyncGenerator<ScannedVideo> {
  const rootInfo = await deps.fs.openFile(args.root);
  if (!rootInfo.isDirectory) {
    throw new Error(`Source root is not a directory: ${args.root}`);
  }
  const links = await createLinkPolicy(deps, args.root);

  const pendingDirectories: PendingDirectory[] = [{ path: args.root, outsideRoot: false }];
  while (!args.signal?.aborted) {
    const directory = pendingDirectories.pop();
    if (directory === undefined) {
      return;
    }
    const entryPaths = await listDirectory(deps, directory.path, directory.path === args.root);
    for (let start = 0; start < entryPaths.length; start += deps.entryConcurrency) {
      const batch = entryPaths.slice(start, start + deps.entryConcurrency);
      const entries = await Promise.all(
        batch.map((entryPath) => links.resolve(entryPath, directory)),
      );
      for (const entry of entries) {
        if (args.signal?.aborted === true) {
          return;
        }
        if (entry === undefined) {
          continue;
        }
        if (!entry.info.isDirectory) {
          if (deps.isVideo(entry.path)) {
            yield { ...entry.info, path: entry.path };
          }
        } else if (!isIgnoredDirectory(entry.path) && links.isFirstVisit(entry)) {
          pendingDirectories.push({ path: entry.path, outsideRoot: entry.outsideRoot });
        }
      }
    }
  }
}

/**
 * The paths of a directory's children. A directory below the root that can't be listed is
 * skipped, so the rest of the tree is still scanned; the root itself throws.
 */
async function listDirectory(
  deps: ScanDeps,
  directory: string,
  isRoot: boolean,
): Promise<string[]> {
  let entryPaths: string[];
  try {
    entryPaths = await deps.fs.listFiles(directory);
  } catch (error) {
    if (isRoot) {
      throw error;
    }
    deps.logger.warn({
      message: 'cannot list directory',
      path: directory,
      error: errorMessage(error),
    });
    return [];
  }
  return entryPaths.filter((entryPath) => {
    const isChild = isListedChild(directory, entryPath);
    if (!isChild) {
      deps.logger.warn({ message: 'skipping invalid listed path', directory, path: entryPath });
    }
    return isChild;
  });
}
