import { realpath } from 'node:fs/promises';
import { assertFfmpegRunnable, createFfmpegThumbnailStarter } from '../adapters/ffmpeg-process.js';
import { createLocalThumbnailStore } from '../adapters/local-thumbnail-store.js';
import { createNodeFileSystem } from '../adapters/node-file-system.js';
import type { IFileSystem } from '../ports/file-system.js';
import type { Logger } from '../ports/logger.js';
import type { StartThumbnailProcess } from '../ports/process-runner.js';
import type { IThumbnailStore } from '../ports/thumbnail-store.js';
import type { AppConfig } from './config.js';

/** Everything the run needs from the outside world, injected into `createThumbnailRun`. */
export type Infrastructure = {
  fs: IFileSystem;
  store: IThumbnailStore;
  startProcess: StartThumbnailProcess;
  /** Startup checks and housekeeping before the scan; returns the source root to scan. */
  setUp: (sourceRoot: string) => Promise<string>;
  /** Cleanup after the run, also when it failed. */
  tearDown: () => Promise<void>;
};

/** The implementations the task provides (assumed to exist in production). */
export type ProvidedServices = {
  fileSystem: IFileSystem;
  startThumbnailProcess: StartThumbnailProcess;
};

type InfrastructureDeps = {
  config: AppConfig;
  logger: Logger;
};

/** Local stand-ins: Node file system, our minimal ffmpeg stand-in, thumbnails on local disk. */
export function createLocalInfrastructure(deps: InfrastructureDeps): Infrastructure {
  const { config } = deps;
  const store = createLocalThumbnailStore({ outputRoot: config.outputRoot });
  return {
    fs: createNodeFileSystem(),
    store,
    startProcess: createFfmpegThumbnailStarter({ ffmpegPath: config.ffmpegPath }),
    async setUp(sourceRoot) {
      await assertFfmpegRunnable(config.ffmpegPath);
      await removeStaleTempDirs(deps.logger, store);
      // the real path, so the same videos keep the same paths (and fingerprints) whether the
      // root was passed as a symlink or not
      return realpath(sourceRoot);
    },
    tearDown: () => store.dispose(),
  };
}

/**
 * The provided file system and thumbnail process (the implementations that run in production).
 * Both implement our ports, so they are used as is. Thumbnails are stored on local disk, as with
 * the local infrastructure.
 */
export function createProvidedInfrastructure(
  deps: InfrastructureDeps & { provided: ProvidedServices },
): Infrastructure {
  const store = createLocalThumbnailStore({ outputRoot: deps.config.outputRoot });
  return {
    fs: deps.provided.fileSystem,
    store,
    startProcess: deps.provided.startThumbnailProcess,
    // no ffmpeg check (`-version` is a detail of our stand-in) and no realpath (a local-disk
    // concept): the provided implementations get the paths as configured
    async setUp(sourceRoot) {
      await removeStaleTempDirs(deps.logger, store);
      return sourceRoot;
    },
    tearDown: () => store.dispose(),
  };
}

async function removeStaleTempDirs(
  logger: Logger,
  store: { removeStaleTempDirs(): Promise<number> },
): Promise<void> {
  const removed = await store.removeStaleTempDirs();
  if (removed > 0) {
    logger.info({ message: 'removed stale temp dirs', count: removed });
  }
}
