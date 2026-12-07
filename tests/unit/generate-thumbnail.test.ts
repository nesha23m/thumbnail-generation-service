import { describe, expect, it } from 'vitest';
import { generateThumbnail } from '../../src/core/generate-thumbnail.js';
import { createFakeProcessStarter, type BehaviourFor } from '../fakes/fake-process.js';

const args = { videoPath: '/v/a.mp4', outputPath: '/t/a.mp4.jpg' };

function setup(behaviourFor: BehaviourFor, timeoutMs = 1_000) {
  const fake = createFakeProcessStarter(behaviourFor);
  return { fake, deps: { startProcess: fake.start, timeoutMs, killGraceMs: 20 } };
}

describe('generateThumbnail', () => {
  it('succeeds when ffmpeg exits with 0', async () => {
    const { deps } = setup(() => ({ exitCode: 0 }));

    await expect(generateThumbnail(deps, args)).resolves.toEqual({ status: 'succeeded' });
  });

  it('returns ffmpeg_error with stderr on a non-zero exit code', async () => {
    const { deps } = setup(() => ({ exitCode: 1, stderr: 'moov atom not found' }));

    await expect(generateThumbnail(deps, args)).resolves.toEqual({
      status: 'failed',
      reason: { kind: 'ffmpeg_error', exitCode: 1, stderr: 'moov atom not found' },
    });
  });

  it('kills a process that exceeds the timeout', async () => {
    const { deps, fake } = setup(() => ({ hang: true }), 20);

    await expect(generateThumbnail(deps, args)).resolves.toEqual({
      status: 'failed',
      reason: { kind: 'timeout', timeoutMs: 20, processExited: true },
    });
    expect(fake.killed).toEqual(['/v/a.mp4']);
  });

  it('abandons a timed-out process that ignores kill instead of blocking forever', async () => {
    const { deps, fake } = setup(() => ({ hang: true, ignoreKill: true }), 20);

    await expect(generateThumbnail(deps, args)).resolves.toEqual({
      status: 'failed',
      reason: { kind: 'timeout', timeoutMs: 20, processExited: false },
    });
    expect(fake.killed).toEqual(['/v/a.mp4']);
  });

  it('abandons a cancelled process that ignores kill', async () => {
    const { deps } = setup(() => ({ hang: true, ignoreKill: true }));
    const controller = new AbortController();

    const attempt = generateThumbnail(deps, { ...args, signal: controller.signal });
    controller.abort();

    await expect(attempt).resolves.toEqual({ status: 'cancelled' });
  });

  it('returns spawn_error when the process cannot be started', async () => {
    const { deps } = setup(() => ({ startError: new Error('spawn ffmpeg ENOENT') }));

    await expect(generateThumbnail(deps, args)).resolves.toEqual({
      status: 'failed',
      reason: { kind: 'spawn_error', message: 'spawn ffmpeg ENOENT' },
    });
  });

  it('returns spawn_error when waiting for completion rejects', async () => {
    const { deps } = setup(() => ({ completionError: new Error('EPIPE') }));

    await expect(generateThumbnail(deps, args)).resolves.toEqual({
      status: 'failed',
      reason: { kind: 'spawn_error', message: 'EPIPE' },
    });
  });

  it('kills the process and reports cancellation when the signal aborts', async () => {
    const { deps, fake } = setup(() => ({ hang: true }));
    const controller = new AbortController();

    const attempt = generateThumbnail(deps, { ...args, signal: controller.signal });
    controller.abort();

    await expect(attempt).resolves.toEqual({ status: 'cancelled' });
    expect(fake.killed).toEqual(['/v/a.mp4']);
  });

  it('does not start a process when already aborted', async () => {
    const { deps, fake } = setup(() => ({}));

    const attempt = await generateThumbnail(deps, { ...args, signal: AbortSignal.abort() });

    expect(attempt).toEqual({ status: 'cancelled' });
    expect(fake.started).toEqual([]);
  });
});
