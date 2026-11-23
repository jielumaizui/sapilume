import { existsSync, linkSync, mkdirSync, renameSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { SourceDeletionCommandCoordinator } from '../../application/source-deletion-command.js';
import { directoryScan } from '../../platform/directory-scan.js';
import { driveScans, harness, temporaryDirectory, write } from '../../test-support/source-directory-test-harness.js';

it.runIf(process.platform === 'darwin')('reports a wholly omitted new file as an incomplete scan even without a missing prior', async () => {
  const root = temporaryDirectory('sapilume-directory-generation-new-file-');
  mkdirSync(join(root, 'a'));
  write(root, 'b/item.md', 'synthetic new evidence');
  const test = harness();
  const { binding } = test.service.authorizeAndBindDirectory({ userId: 'user-1', rootPath: root });
  const scan = async () => {
    const request = test.service.requestDirectoryScan({ bindingId: binding.bindingId });
    await driveScans(test.sourceEvidence.directorySync);
    return test.sourceEvidence.directorySync.scanOperation(request.operationId);
  };
  const page = directoryScan.page;
  let moved = false;
  const interception = vi.spyOn(directoryScan, 'page').mockImplementation((handle) => {
    const result = page(handle);
    if (handle.path === join(root, 'a') && result === null && !moved) {
      renameSync(join(root, 'b/item.md'), join(root, 'a/item.md'));
      moved = true;
    }
    return result;
  });
  try {
    expect(await scan()).toMatchObject({
      state: 'COMPLETED_WITH_GAPS',
      lastErrorCode: 'DIRECTORY_ENTRY_CHANGED_MID_SCAN',
      counts: { new: 0, missing: 0, gap: 1 },
    });
    expect(moved).toBe(true);
    expect(test.sourceEvidence.directorySync.directoryEntries(binding.bindingId)).toEqual([]);
  } finally {
    interception.mockRestore();
  }
  expect(await scan()).toMatchObject({ state: 'COMPLETED', counts: { new: 1, missing: 0, gap: 0 } });
  expect(test.sourceEvidence.directorySync.directoryEntries(binding.bindingId)).toMatchObject([{ relativePath: 'a/item.md', sourceId: expect.any(String) }]);
  expect(test.database.all('PRAGMA foreign_key_check')).toEqual([]);
});

it.runIf(process.platform === 'darwin').each(['MOVE', 'HARDLINK', 'PARENT', 'SOURCE_LESS'] as const)(
  'vetoes a completely omitted %s after a visited directory changes and converges on retry',
  async (kind) => {
    const root = temporaryDirectory('sapilume-directory-generation-');
    mkdirSync(join(root, 'a'));
    const leaf = kind === 'SOURCE_LESS' ? 'item.bin' : 'item.md';
    const originalPath = kind === 'PARENT' ? `b/nested/${leaf}` : `b/${leaf}`;
    const nextPath = kind === 'PARENT' ? `a/nested/${leaf}` : `a/${leaf}`;
    write(root, originalPath, 'synthetic original evidence');
    const test = harness();
    const { binding } = test.service.authorizeAndBindDirectory({ userId: 'user-1', rootPath: root });
    const scan = async () => {
      const request = test.service.requestDirectoryScan({ bindingId: binding.bindingId });
      await driveScans(test.sourceEvidence.directorySync);
      return test.sourceEvidence.directorySync.scanOperation(request.operationId);
    };
    await scan();
    const prior = test.sourceEvidence.directorySync.directoryEntries(binding.bindingId)[0]!;
    const page = directoryScan.page;
    let moved = false;
    const interception = vi.spyOn(directoryScan, 'page').mockImplementation((handle) => {
      const result = page(handle);
      if (!moved && handle.path === join(root, 'a') && result === null) {
        if (kind === 'HARDLINK') {
          linkSync(join(root, originalPath), join(root, nextPath));
          rmSync(join(root, originalPath));
        } else if (kind === 'PARENT') renameSync(join(root, 'b/nested'), join(root, 'a/nested'));
        else renameSync(join(root, originalPath), join(root, nextPath));
        moved = true;
      }
      return result;
    });
    const deletion = vi.spyOn(SourceDeletionCommandCoordinator.prototype, 'request');
    try {
      expect(await scan()).toMatchObject({ state: 'COMPLETED_WITH_GAPS', counts: { missing: 0, gap: 1 } });
      expect(moved).toBe(true);
      expect(existsSync(join(root, originalPath))).toBe(false);
      expect(existsSync(join(root, nextPath))).toBe(true);
      expect(deletion).not.toHaveBeenCalled();
      expect(test.sourceEvidence.directorySync.directoryEntries(binding.bindingId)).toEqual([prior]);
      if (prior.sourceId !== null) expect(test.sourceEvidence.inspectSource(prior.sourceId)?.source.lifecycleState).toBe('ACTIVE');
    } finally {
      interception.mockRestore();
      deletion.mockRestore();
    }
    expect(await scan()).toMatchObject({ state: 'COMPLETED', counts: { missing: 0, gap: 0 } });
    expect(test.sourceEvidence.directorySync.directoryEntries(binding.bindingId)).toMatchObject([{ relativePath: nextPath, sourceId: prior.sourceId }]);
    rmSync(join(root, nextPath));
    expect(await scan()).toMatchObject({ state: 'COMPLETED', counts: { missing: prior.sourceId === null ? 0 : 1, gap: 0 } });
    if (prior.sourceId !== null) expect(test.sourceEvidence.inspectSource(prior.sourceId)?.source.lifecycleState).toBe('CONTENT_REMOVED');
    else expect(test.sourceEvidence.directorySync.directoryEntries(binding.bindingId)).toEqual([]);
    expect(test.database.all('PRAGMA foreign_key_check')).toEqual([]);
  },
);

it.runIf(process.platform === 'darwin').each(['LOST', 'ERROR', 'ROUND_TRIP'] as const)(
  'keeps missing content when its directory witness is %s, then cleans up after a stable retry',
  async (kind) => {
    const root = temporaryDirectory('sapilume-directory-generation-invalid-');
    write(root, 'item.md', 'synthetic retained evidence');
    const test = harness();
    const { binding } = test.service.authorizeAndBindDirectory({ userId: 'user-1', rootPath: root });
    const scan = async () => {
      const request = test.service.requestDirectoryScan({ bindingId: binding.bindingId });
      await driveScans(test.sourceEvidence.directorySync);
      return test.sourceEvidence.directorySync.scanOperation(request.operationId);
    };
    await scan();
    const prior = test.sourceEvidence.directorySync.directoryEntries(binding.bindingId)[0]!;
    rmSync(join(root, 'item.md'));
    const generation = directoryScan.generation;
    let reads = 0;
    const probe = vi.spyOn(directoryScan, 'generation').mockImplementation((handle) => {
      if (++reads === 2) {
        if (kind === 'LOST') return null;
        if (kind === 'ERROR') throw Object.assign(new Error('injected native generation failure'), { code: 'EIO' });
        write(root, 'transient.md', 'not an imported Source');
        rmSync(join(root, 'transient.md'));
      }
      return generation(handle);
    });
    try {
      expect(await scan()).toMatchObject({ state: 'COMPLETED_WITH_GAPS', counts: { gap: 1, missing: 0 } });
      expect(reads).toBe(2);
      expect(test.sourceEvidence.inspectSource(prior.sourceId!)?.source.lifecycleState).toBe('ACTIVE');
      expect(test.sourceEvidence.directorySync.directoryEntries(binding.bindingId)).toEqual([prior]);
    } finally {
      probe.mockRestore();
    }
    expect(await scan()).toMatchObject({ state: 'COMPLETED', counts: { missing: 1, gap: 0 } });
    expect(test.sourceEvidence.inspectSource(prior.sourceId!)?.source.lifecycleState).toBe('CONTENT_REMOVED');
  },
);
