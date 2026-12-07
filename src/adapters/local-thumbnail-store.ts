import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readdir, rename, rm, rmdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { isSameSource, type SourceFingerprint } from '../domain/source-fingerprint.js';
import type { IThumbnailStore } from '../ports/thumbnail-store.js';
import { readFingerprint, serializeFingerprint } from './helpers/fingerprint-file.js';
import { rejectingUnstorableNames, statIfExists } from './helpers/fs-errors.js';

type LocalThumbnailStoreOptions = {
  outputRoot: string;
  /** Temp dirs of other runs older than this are considered left over from a crash. */
  staleTempAfterMs?: number;
  runId?: string;
  now?: () => number;
};

type StoredLocation = {
  target: string;
  /** Fingerprint of the thumbnail currently at `target`, if any. */
  recorded: SourceFingerprint | undefined;
};

export type LocalThumbnailStore = IThumbnailStore & {
  /** Removes temp dirs left behind by crashed runs. Returns how many were removed. */
  removeStaleTempDirs(): Promise<number>;
  /** Removes this run's temp dir (including files of abandoned processes), and the temp root if empty. */
  dispose(): Promise<void>;
};

const TEMP_DIR_NAME = '.thumbnail-tmp';
const FINGERPRINT_DIR_NAME = '.thumbnail-fingerprints';
/**
 * A run's temp dir changes with every thumbnail it starts, so a dir untouched for a day belongs to
 * a crashed run, not to one still running in parallel.
 */
const DEFAULT_STALE_TEMP_AFTER_MS = 24 * 60 * 60 * 1000;

const PATH_HASH_LENGTH = 8;
/**
 * Stores thumbnails on the local disk. ffmpeg writes into a per-run temp dir under the output
 * root (same file system, so the final rename is atomic); crash leftovers are swept on the next
 * run. Fingerprints live in `.thumbnail-fingerprints/<thumbnail path>.json`. When two videos map
 * to one name (`A.mp4` / `a.mp4` on a case-insensitive disk), the fingerprint tells which owns
 * it and the other is stored as `<name>~<hash of its path>.jpg`.
 */
export function createLocalThumbnailStore(
  options: LocalThumbnailStoreOptions,
): LocalThumbnailStore {
  const tempRoot = path.join(options.outputRoot, TEMP_DIR_NAME);
  const fingerprintRoot = path.join(options.outputRoot, FINGERPRINT_DIR_NAME);
  const runTempDir = path.join(tempRoot, options.runId ?? randomUUID());
  const staleAfterMs = options.staleTempAfterMs ?? DEFAULT_STALE_TEMP_AFTER_MS;
  const now = options.now ?? (() => Date.now());

  const fingerprintPath = (target: string): string =>
    path.join(fingerprintRoot, `${path.relative(options.outputRoot, target)}.json`);

  /** This video's thumbnail: the preferred name, or the hashed one if another video owns it. */
  async function locate(outputPath: string, source: SourceFingerprint): Promise<StoredLocation> {
    const recorded = await readFingerprint(fingerprintPath(outputPath));
    if (recorded === undefined || recorded.path === source.path) {
      return { target: outputPath, recorded };
    }
    const alternate = withPathHash(outputPath, source.path);
    return { target: alternate, recorded: await readFingerprint(fingerprintPath(alternate)) };
  }

  async function commit(
    tempPath: string,
    outputPath: string,
    source: SourceFingerprint,
  ): Promise<void> {
    const { target } = await locate(outputPath, source);
    const fingerprintFile = fingerprintPath(target);
    // drop the old fingerprint first: a crash between the two renames then leaves a thumbnail
    // without a fingerprint (regenerated next run), never a stale fingerprint on a new thumbnail
    await rm(fingerprintFile, { force: true });
    // created only now, so videos that fail never leave empty directories in the output
    await mkdir(path.dirname(target), { recursive: true });
    await rename(tempPath, target);
    const tempFingerprintFile = path.join(runTempDir, `${randomUUID()}.json`);
    await writeFile(tempFingerprintFile, serializeFingerprint(source));
    await mkdir(path.dirname(fingerprintFile), { recursive: true });
    await rename(tempFingerprintFile, fingerprintFile);
  }

  return {
    isUpToDate: (outputPath, source) =>
      rejectingUnstorableNames(outputPath, async () => {
        const { target, recorded } = await locate(outputPath, source);
        if (recorded === undefined || !isSameSource(recorded, source)) {
          return false;
        }
        return (await statIfExists(target)) !== undefined;
      }),
    async prepare(outputPath) {
      await mkdir(runTempDir, { recursive: true });
      // keep the real extension last: ffmpeg infers the output format from it
      return path.join(runTempDir, `${randomUUID()}${path.extname(outputPath)}`);
    },
    async hasOutput(tempPath) {
      const written = await statIfExists(tempPath);
      return written !== undefined && written.size > 0;
    },
    commit: (tempPath, outputPath, source) =>
      rejectingUnstorableNames(outputPath, () => commit(tempPath, outputPath, source)),
    async discard(tempPath) {
      await rm(tempPath, { force: true });
    },
    async removeStaleTempDirs() {
      const runDirs = await readdir(tempRoot).catch(() => []);
      let removed = 0;
      for (const runDirPath of runDirs.map((runDir) => path.join(tempRoot, runDir))) {
        const info = runDirPath === runTempDir ? undefined : await statIfExists(runDirPath);
        if (info !== undefined && now() - info.mtimeMs > staleAfterMs) {
          await rm(runDirPath, { recursive: true, force: true });
          removed++;
        }
      }
      return removed;
    },
    async dispose() {
      await rm(runTempDir, { recursive: true, force: true });
      // fails harmlessly while another run still has its temp dir in there
      await rmdir(tempRoot).catch(() => undefined);
    },
  };
}

/** Deterministic, so the same video finds its thumbnail again on the next run. */
function withPathHash(target: string, videoPath: string): string {
  const extension = path.extname(target);
  const hash = createHash('sha256').update(videoPath).digest('hex').slice(0, PATH_HASH_LENGTH);
  return path.join(path.dirname(target), `${path.basename(target, extension)}~${hash}${extension}`);
}
