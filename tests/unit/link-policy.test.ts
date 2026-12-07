import { describe, expect, it } from 'vitest';
import { createLinkPolicy } from '../../src/core/link-policy.js';
import { createInMemoryFileSystem } from '../fakes/in-memory-file-system.js';
import { createRecordingLogger } from '../fakes/recording-logger.js';

const inside = { path: '/root', outsideRoot: false };

async function policyFor(files: Parameters<typeof createInMemoryFileSystem>[0]) {
  const { logger, entries } = createRecordingLogger();
  const policy = await createLinkPolicy({ fs: createInMemoryFileSystem(files), logger }, '/root');
  return { policy, entries };
}

describe('createLinkPolicy', () => {
  it('describes a plain entry as it is, inside the tree', async () => {
    const { policy } = await policyFor({ '/root/a.mp4': { size: 5 } });

    expect(await policy.resolve('/root/a.mp4', inside)).toMatchObject({
      path: '/root/a.mp4',
      info: { size: 5, isSymbolicLink: false },
      outsideRoot: false,
    });
  });

  it('follows a link out of the tree, describing the target', async () => {
    const { policy } = await policyFor({
      '/mnt/a.mp4': { size: 7 },
      '/root/a.mp4': { linkTo: '/mnt/a.mp4' },
    });

    expect(await policy.resolve('/root/a.mp4', inside)).toMatchObject({
      info: { size: 7, isSymbolicLink: true },
      outsideRoot: true,
      realPath: '/mnt/a.mp4',
    });
  });

  it('skips anything that leads back into the tree', async () => {
    const { policy, entries } = await policyFor({
      '/root/a.mp4': {},
      '/root/alias.mp4': { linkTo: '/root/a.mp4' },
      '/data/back': { linkTo: '/root' },
    });

    expect(await policy.resolve('/root/alias.mp4', inside)).toBeUndefined();
    expect(
      await policy.resolve('/data/back', { path: '/data', outsideRoot: true }),
    ).toBeUndefined();
    expect(entries.map((entry) => entry.message)).toEqual([
      'skipping entry that leads into the source tree',
      'skipping entry that leads into the source tree',
    ]);
  });

  it('lets a folder outside the tree be visited once', async () => {
    const { policy } = await policyFor({
      '/mnt/archive/a.mp4': {},
      '/root/one': { linkTo: '/mnt/archive' },
      '/root/two': { linkTo: '/mnt/archive' },
    });
    const one = await policy.resolve('/root/one', inside);
    const two = await policy.resolve('/root/two', inside);

    expect(one !== undefined && policy.isFirstVisit(one)).toBe(true);
    expect(two !== undefined && policy.isFirstVisit(two)).toBe(false);
  });

  it('logs and skips a broken link', async () => {
    const { policy, entries } = await policyFor({ '/root/x.mp4': { linkTo: '/nowhere.mp4' } });

    expect(await policy.resolve('/root/x.mp4', inside)).toBeUndefined();
    expect(entries).toContainEqual(
      expect.objectContaining({ level: 'warn', message: 'cannot read file info' }),
    );
  });
});
