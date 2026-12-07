import { stat } from 'node:fs/promises';
import type { Stats } from 'node:fs';
import { UnstorableNameError } from '../../ports/thumbnail-store.js';

/**
 * Errors caused by the name rather than the disk: too long for the file system (a remote key can
 * be 1024 bytes, a local name 255), or bytes it refuses (APFS rejects invalid UTF-8).
 */
const NAME_ERROR_CODES = new Set(['ENAMETOOLONG', 'EILSEQ']);

export async function statIfExists(filePath: string): Promise<Stats | undefined> {
  try {
    return await stat(filePath);
  } catch (error) {
    if (errorCode(error) === 'ENOENT') {
      return undefined;
    }
    throw error;
  }
}

/** Reports a name the disk refuses as this video's problem (see `UnstorableNameError`). */
export async function rejectingUnstorableNames<T>(
  outputPath: string,
  operation: () => Promise<T>,
): Promise<T> {
  try {
    return await operation();
  } catch (error) {
    const code = errorCode(error);
    if (code !== undefined && NAME_ERROR_CODES.has(code)) {
      throw new UnstorableNameError(outputPath, { cause: error });
    }
    throw error;
  }
}

function errorCode(error: unknown): string | undefined {
  return error instanceof Error && 'code' in error ? String(error.code) : undefined;
}
