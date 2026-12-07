import { spawn } from 'node:child_process';
import { errorMessage } from '../domain/error-message.js';
import type { IProcess, StartThumbnailProcess } from '../ports/process-runner.js';

type FfmpegOptions = {
  ffmpegPath: string;
};

const SEEK_SECONDS = 1;
/** Max thumbnail width; small videos are never upscaled. */
const THUMBNAIL_WIDTH = 320;
/**
 * 8192×8192: above every real camera format ffmpeg can decode (DCI 8K, 11K 360° video) and far
 * below what a crafted file can declare. Memory grows with it: ~215 MB for a frame this size.
 */
const MAX_PIXELS = 8192 * 8192;

/** A corrupt video can make ffmpeg print a warning per frame; keep only the tail in memory 64kb. */
const MAX_STDERR_LENGTH = 64 * 1024;
/** What a SIGKILLed process reports: 128 + 9. */
const KILLED_EXIT_CODE = 137;

/**
 * Minimal local stand-in for the provided `startThumbnailProcess`, which the task assumes exists
 * in production. It lets the CLI, Docker image and tests run; edge cases such as clips shorter
 * than the 1 s seek point (reported as failures) are left to the real implementation.
 */
export function createFfmpegThumbnailStarter(options: FfmpegOptions): StartThumbnailProcess {
  return (videoPath, outputPath) =>
    runProcess(options.ffmpegPath, ffmpegArgs(videoPath, outputPath));
}

/**
 * Fails fast with a clear message when ffmpeg is missing or broken, instead of every video
 * failing (and being retried) one by one.
 */
export async function assertFfmpegRunnable(ffmpegPath: string): Promise<void> {
  let exitCode: number;
  try {
    exitCode = await runProcess(ffmpegPath, ['-version']).waitForCompletion();
  } catch (error) {
    throw new Error(`Cannot run ${ffmpegPath}: ${errorMessage(error)}`, { cause: error });
  }
  if (exitCode !== 0) {
    throw new Error(`${ffmpegPath} -version exited with code ${String(exitCode)}`);
  }
}

/**
 * `-ss` before `-i` seeks via the container index instead of decoding up to the timestamp, so
 * the cost doesn't depend on the video's length. Only one frame is decoded.
 */
function ffmpegArgs(videoPath: string, outputPath: string): string[] {
  return [
    '-hide_banner',
    '-loglevel',
    'error',
    '-y',
    // checked from the stream header, before a frame is decoded: a small file can declare a
    // huge frame (3 MB at 16000×16000 made ffmpeg allocate ~800 MB)
    '-max_pixels',
    String(MAX_PIXELS),
    '-ss',
    SEEK_SECONDS.toFixed(3),
    '-i',
    videoPath,
    '-frames:v',
    '1',
    // ignore audio, subtitle and data streams: nothing to decode but the one video frame
    '-an',
    '-sn',
    '-dn',
    '-vf',
    // never upscale a small video; -2 keeps the aspect ratio with an even height (encoders need it)
    `scale='min(${String(THUMBNAIL_WIDTH)},iw)':-2`,
    // write a single image; otherwise `%d` in the file name is treated as a sequence pattern
    '-update',
    '1',
    outputPath,
  ];
}

function runProcess(command: string, args: string[]): IProcess {
  // stdout is ignored, not piped: an unread pipe fills up and blocks the process
  const child = spawn(command, args, { stdio: ['ignore', 'ignore', 'pipe'] });
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
    stderr = (stderr + chunk).slice(-MAX_STDERR_LENGTH);
  });
  const completion = new Promise<number>((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code) => {
      // code is null when the process was ended by a signal (our SIGKILL)
      resolve(code ?? KILLED_EXIT_CODE);
    });
  });
  // a spawn error must not become an unhandled rejection if nobody awaits the completion
  completion.catch(() => undefined);

  return {
    kill: () => {
      child.kill('SIGKILL');
      // A process stuck in uninterruptible I/O survives SIGKILL. Stop Node from waiting on it
      // (its handle and pipe would otherwise keep the CLI alive after the run has finished).
      child.unref();
      child.stderr.destroy();
    },
    waitForCompletion: () => completion,
    getStderr: () => stderr,
  };
}
