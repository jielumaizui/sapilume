import { execFileSync } from 'node:child_process';
import { lstatSync, mkdirSync, mkdtempSync } from 'node:fs';
import { basename, join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { directoryScan } from '../../platform/directory-scan.js';
import { driveScans, harness, write } from '../../test-support/source-directory-test-harness.js';

const fixture = process.env['SAPILUME_MACOS_APFS_TEST_ROOT'];

it.runIf(process.platform === 'darwin' && fixture !== undefined).each(['per-directory', 'recursive'] as const)(
  'uses APFS %s generations across external writes with a bounded descriptor budget',
  { timeout: 120_000 },
  async (mode) => {
    expect(basename(fixture!)).toMatch(/^sapilume-apfs[.]/u);
    const root = mkdtempSync(join(fixture!, 'source-'));
    const stat = lstatSync(root, { bigint: true });
    const readGeneration = () => {
      const handle = directoryScan.open(root, String(stat.dev), String(stat.ino));
      try {
        return directoryScan.recursiveGeneration(handle);
      } finally {
        directoryScan.close(handle);
      }
    };
    expect(readGeneration()).toBeNull();
    for (const dir of ['a', 'between', 'c']) mkdirSync(join(root, dir));
    for (let i = 0; i < 2048; i += 1) mkdirSync(join(root, `wide-${i}`));
    write(root, 'c/original.md', 'original fixture');
    if (mode === 'recursive') {
      execFileSync('/System/Library/Filesystems/apfs.fs/Contents/Resources/apfs.util', ['-M', root]);
      expect(typeof readGeneration()).toBe('bigint');
    }
    const generation = mode === 'recursive' ? vi.spyOn(directoryScan, 'generation').mockReturnValue(null) : vi.spyOn(directoryScan, 'generation');
    const time = vi.spyOn(directoryScan, 'changeTime').mockReturnValue(0n);
    const instance = harness();
    try {
      const { binding } = instance.service.authorizeAndBindDirectory({ userId: 'user-1', rootPath: root });
      const sync = instance.sourceEvidence.directorySync;
      const scan = async () => {
        const requested = instance.service.requestDirectoryScan({ bindingId: binding.bindingId });
        await driveScans(sync);
        return sync.scanOperation(requested.operationId);
      };
      const tombstones = () => instance.database.all('SELECT target_key FROM dl_deletion_tombstones');
      expect(await scan()).toMatchObject({ state: 'COMPLETED', counts: { new: 1 } });
      if (mode === 'per-directory') {
        expect(generation.mock.results.length).toBeGreaterThanOrEqual(2052);
        expect(generation.mock.results.every(({ type, value }) => type === 'return' && Number.isInteger(value))).toBe(true);
      }
      const original = sync.directoryEntries(binding.bindingId).find(({ relativePath }) => relativePath === 'c/original.md')!;
      const id = original.sourceId!;
      const inspect = () => instance.sourceEvidence.inspectSource(id);
      const revision = inspect()?.latestRevision?.sourceRevisionId;
      const from = join(root, 'c', 'original.md');
      const to = join(root, 'a', 'relocated.md');
      const at = lstatSync(from, { bigint: true }).ino;
      const originalOpen = directoryScan.open;
      const originalPage = directoryScan.page;
      let moved = false;
      let reversed = false;
      const open = vi.spyOn(directoryScan, 'open').mockImplementation((path, dev, ino, parent) => {
        if (mode === 'recursive' && moved && !reversed && path === 'a' && parent?.path === root) {
          execFileSync('/bin/mv', [to, from]);
          reversed = true;
          moved = false;
        }
        return originalOpen(path, dev, ino, parent);
      });
      const move = vi.spyOn(directoryScan, 'page').mockImplementation((handle) => {
        const page = originalPage(handle);
        if (!moved && page === null && handle.path === join(root, 'between')) {
          execFileSync('/bin/mv', [from, to]);
          moved = true;
        }
        return page;
      });
      try {
        expect(await scan()).toMatchObject({ state: 'COMPLETED_WITH_GAPS', counts: { missing: 0 } });
        expect(moved).toBe(true);
        expect(reversed).toBe(false);
        expect(inspect()?.source.lifecycleState).toBe('ACTIVE');
        expect(tombstones()).toEqual([]);
      } finally {
        move.mockRestore();
        open.mockRestore();
      }
      expect(lstatSync(to, { bigint: true }).ino).toBe(at);
      expect(await scan()).toMatchObject({ state: 'COMPLETED', counts: { moved: 1, missing: 0 } });
      expect(sync.directoryEntries(binding.bindingId).find(({ relativePath }) => relativePath === 'a/relocated.md')?.sourceId).toBe(id);
      expect(inspect()?.latestRevision?.sourceRevisionId).toBe(revision);

      const hidden = join(root, 'a');
      execFileSync('/bin/chmod', ['000', hidden]);
      try {
        expect(await scan()).toMatchObject({ state: 'COMPLETED_WITH_GAPS', counts: { missing: 0 } });
        expect(inspect()?.source.lifecycleState).toBe('ACTIVE');
        expect(tombstones()).toEqual([]);
      } finally {
        execFileSync('/bin/chmod', ['700', hidden]);
      }

      execFileSync('/bin/rm', [to]);
      expect(await scan()).toMatchObject({ state: 'COMPLETED', counts: { missing: 1 } });
      expect(inspect()?.source.lifecycleState).toBe('CONTENT_REMOVED');
      expect(tombstones()).toEqual([{ target_key: id }]);
      expect(await scan()).toMatchObject({ state: 'COMPLETED', counts: { missing: 0 } });
      expect(tombstones()).toEqual([{ target_key: id }]);
    } finally {
      generation.mockRestore();
      time.mockRestore();
      instance.closeDatabase();
    }
  },
);
