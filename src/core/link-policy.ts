import path from 'node:path/posix';
import { errorMessage } from '../domain/error-message.js';
import type { FileInfo, IFileSystem } from '../ports/file-system.js';
import type { Logger } from '../ports/logger.js';

type LinkPolicyDeps = {
  fs: IFileSystem;
  logger: Logger;
};

export type PendingDirectory = {
  path: string;
  /** Reached through a symlink that leads out of the source tree. */
  outsideRoot: boolean;
};

export type ResolvedEntry = {
  path: string;
  /** For a symlink, the target's metadata (see `IFileSystem.openFile`). */
  info: FileInfo;
  outsideRoot: boolean;
  /** Set for symlinks and for directories outside the source tree. */
  realPath?: string;
};

export type LinkPolicy = {
  /**
   * Describes an entry, following it if it's a symlink. Returns `undefined` for entries to skip:
   * unreadable ones (logged), and anything whose real path is inside the source tree although it
   * was reached some other way (a link into the tree, or a folder outside that leads back in).
   */
  resolve(entryPath: string, parent: PendingDirectory): Promise<ResolvedEntry | undefined>;
  /** False for a folder outside the tree that was already walked through another link. */
  isFirstVisit(entry: ResolvedEntry): boolean;
};

/**
 * How one scan treats symlinks. Links, to files and to folders, are followed, so whatever is
 * linked into the source tree is processed, under the link's path:
 * - anything whose real path is inside the source tree is processed there and skipped elsewhere,
 *   so every video in the tree gets one thumbnail and a link to a parent folder can't loop
 * - folders outside the tree are remembered by their real path, so several links to one folder,
 *   or links that lead into each other, walk it once
 *
 * Holds the scan's state (the visited folders), so create one per scan.
 */
export async function createLinkPolicy(deps: LinkPolicyDeps, root: string): Promise<LinkPolicy> {
  const realRoot = await deps.fs.realPath(root);
  const visitedOutsideRoot = new Set<string>();

  return {
    async resolve(entryPath, parent) {
      try {
        const info = await deps.fs.openFile(entryPath);
        const followed = info.isSymbolicLink || (parent.outsideRoot && info.isDirectory);
        if (!followed) {
          return { path: entryPath, info, outsideRoot: parent.outsideRoot };
        }
        const realPath = await deps.fs.realPath(entryPath);
        if (isWithin(realRoot, realPath)) {
          deps.logger.debug({
            message: 'skipping entry that leads into the source tree',
            path: entryPath,
            target: realPath,
          });
          return undefined;
        }
        return { path: entryPath, info, outsideRoot: true, realPath };
      } catch (error) {
        // also covers broken links (ENOENT) and links that point at each other (ELOOP)
        deps.logger.warn({
          message: 'cannot read file info',
          path: entryPath,
          error: errorMessage(error),
        });
        return undefined;
      }
    },

    isFirstVisit(entry) {
      if (entry.realPath === undefined) {
        return true;
      }
      if (visitedOutsideRoot.has(entry.realPath)) {
        deps.logger.debug({
          message: 'skipping already visited folder outside the source tree',
          path: entry.path,
          target: entry.realPath,
        });
        return false;
      }
      visitedOutsideRoot.add(entry.realPath);
      return true;
    },
  };
}

function isWithin(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  // `..` as a whole segment: a folder named `..cache` is still inside
  return relative !== '..' && !relative.startsWith('../') && !path.isAbsolute(relative);
}
