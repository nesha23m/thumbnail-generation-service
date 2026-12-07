/**
 * Abstract file system (local or remote) as given in the task. The task allows adapting it as long
 * as it can be implemented on top of POSIX, and assumes a production implementation exists, so the
 * changes are kept small:
 * - async, because a remote implementation cannot be synchronous without blocking the event loop
 * - `FileInfo` gains `mtimeMs` (together with the path and `size` it identifies a version of a
 *   video, so a changed video is regenerated) and `isSymbolicLink`; the task's `FileInfo` ends
 *   with "etc." for such additions
 * - `listFiles` returns the direct children of a directory (the task's "under the given path"
 *   leaves this open), so the scanner decides what to descend into
 * - `openFile` returns metadata only. For a symlink it describes the target (like `stat`), which
 *   is what a video's fingerprint needs: the target changes when the video changes, the link
 *   doesn't. `isSymbolicLink` still tells whether the path itself is a link (`lstat`)
 * - `realPath` resolves links, so the scanner can tell where a link really points: whether its
 *   target is inside the source tree, and whether a folder was already visited (no cycles)
 *
 * Paths are POSIX-style: `/`-separated, and a listed path is the directory + `/` + the entry's
 * name, so the core can use `path.posix` and behaves the same whatever the file system is.
 */
export type FileInfo = {
  name: string;
  permissions: number;
  size: number;
  isDirectory: boolean;
  mtimeMs: number;
  isSymbolicLink: boolean;
};

/**
 * The scanner calls `openFile` once per listed entry: one `lstat` on a local disk, but one request
 * per file on a remote store. If that becomes the bottleneck, a
 * `listEntries(path): AsyncIterable<FileInfo & { path: string }>` that streams the children
 * together with their metadata would be the better shape: one request per directory (S3
 * `ListObjectsV2` and GCS `objects.list` already return size and modification time), and no
 * array holding a huge directory at once. `listFiles` + `openFile` are kept because that is the
 * interface production implements.
 */
export interface IFileSystem {
  /** Paths of the direct children of a directory. */
  listFiles(path: string): Promise<string[]>;
  /** Metadata of a file or directory; for a symlink, of its target (`isSymbolicLink` is set). */
  openFile(path: string): Promise<FileInfo>;
  /** The path with every symlink resolved (POSIX `realpath`). */
  realPath(path: string): Promise<string>;
}
