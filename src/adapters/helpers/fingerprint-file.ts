import { readFile } from 'node:fs/promises';
import { z } from 'zod';
import type { SourceFingerprint } from '../../domain/source-fingerprint.js';

const FINGERPRINT_VERSION = 2;

/** Version 1 fingerprints (no `path`) fail to parse, so their thumbnails are regenerated once. */
const fingerprintFileSchema = z
  .object({
    version: z.literal(FINGERPRINT_VERSION),
    path: z.string(),
    mtimeMs: z.number(),
    size: z.number(),
  })
  .transform(({ path, mtimeMs, size }): SourceFingerprint => ({ path, mtimeMs, size }));

/** A missing or unreadable fingerprint means "unknown", so the thumbnail is regenerated. */
export async function readFingerprint(filePath: string): Promise<SourceFingerprint | undefined> {
  try {
    const parsed = fingerprintFileSchema.safeParse(JSON.parse(await readFile(filePath, 'utf8')));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

export function serializeFingerprint(source: SourceFingerprint): string {
  return JSON.stringify({ version: FINGERPRINT_VERSION, ...source });
}
