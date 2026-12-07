import { spawn } from 'node:child_process';
import { access, chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Black-box tests of the CLI's exit-code contract: the real entry point runs as a child process,
 * as a user or container would run it. The fake ffmpeg writes "jpeg" to its last argument, fails
 * for `bad.mp4`, and for `hang.mp4` touches a `started` marker and then blocks. It matches the
 * full file name: temp paths contain random UUIDs, which can contain "bad".
 */
const FAKE_FFMPEG = `#!/bin/sh
[ "$1" = "-version" ] && exit 0
for last; do :; done
case "$*" in
  */bad.mp4*) echo "Invalid data found" >&2; exit 1 ;;
  */hang.mp4*) touch "$(dirname "$0")/started"; exec sleep 30 ;;
esac
echo jpeg > "$last"
`;

const CLI_TIMEOUT_MS = 20_000;

type CliRun = { exitCode: number | null; stdout: string; stderr: string };

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'thumbnail-cli-'));
  await writeFile(path.join(dir, 'ffmpeg'), FAKE_FFMPEG);
  await chmod(path.join(dir, 'ffmpeg'), 0o755);
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe('cli exit codes', () => {
  it('exits 0 when every video gets a thumbnail', { timeout: CLI_TIMEOUT_MS }, async () => {
    await files(['videos/a.mp4']);

    const result = await runCli(defaultArgs());

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain('"generated":1');
  });

  it('exits 1 when some videos fail', { timeout: CLI_TIMEOUT_MS }, async () => {
    await files(['videos/a.mp4', 'videos/bad.mp4']);

    const result = await runCli(defaultArgs());

    expect(result.exitCode).toBe(1);
    expect(result.stdout).toContain('"failed":1');
  });

  it('exits 2 with usage on invalid arguments', { timeout: CLI_TIMEOUT_MS }, async () => {
    const result = await runCli(['--concurrency', 'zero']);

    expect(result.exitCode).toBe(2);
    expect(result.stderr).toContain('Invalid arguments');
    expect(result.stderr).toContain('Usage');
  });

  it('exits 2 without usage on a fatal runtime error', { timeout: CLI_TIMEOUT_MS }, async () => {
    const result = await runCli(['--source', path.join(dir, 'missing'), ...outputArgs()]);

    expect(result.exitCode).toBe(2);
    expect(result.stderr).not.toContain('Usage');
  });

  it('exits 0 and prints usage for --help', { timeout: CLI_TIMEOUT_MS }, async () => {
    const result = await runCli(['--help']);

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain('Usage');
  });

  it.each([
    ['SIGINT', 130],
    ['SIGTERM', 143],
    ['SIGHUP', 129],
  ] as const)(
    'exits %s → %i when interrupted mid-run',
    { timeout: CLI_TIMEOUT_MS },
    async (signal, expected) => {
      await files(['videos/hang.mp4']);

      const result = await runCli(defaultArgs(), async (child) => {
        await vi.waitFor(() => access(path.join(dir, 'started')), {
          timeout: CLI_TIMEOUT_MS,
          interval: 20,
        });
        child.kill(signal);
      });

      expect(result.exitCode).toBe(expected);
      expect(result.stdout).toContain('"cancelled":1');
    },
  );
});

function defaultArgs(): string[] {
  return ['--source', path.join(dir, 'videos'), ...outputArgs()];
}

function outputArgs(): string[] {
  const ffmpeg = path.join(dir, 'ffmpeg');
  return ['--output', path.join(dir, 'out'), '--ffmpeg-path', ffmpeg];
}

async function files(relativePaths: string[]): Promise<void> {
  for (const relativePath of relativePaths) {
    const fullPath = path.join(dir, relativePath);
    await mkdir(path.dirname(fullPath), { recursive: true });
    await writeFile(fullPath, 'video');
  }
}

function runCli(
  args: string[],
  whileRunning?: (child: ReturnType<typeof spawn>) => Promise<void>,
): Promise<CliRun> {
  const child = spawn(process.execPath, ['--import', 'tsx', 'src/app/cli.ts', ...args], {
    cwd: path.resolve(import.meta.dirname, '../..'),
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk: Buffer) => (stdout += chunk.toString()));
  child.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString()));
  const exited = new Promise<CliRun>((resolve, reject) => {
    child.on('error', reject);
    child.on('close', (exitCode) => {
      resolve({ exitCode, stdout, stderr });
    });
  });
  void whileRunning?.(child);
  return exited;
}
