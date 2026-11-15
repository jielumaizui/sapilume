import { existsSync, mkdirSync, renameSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { SourceDeletionCommandCoordinator } from '../../application/source-deletion-command.js';
import { directoryScan } from '../../platform/directory-scan.js';
import { driveScans, harness, temporaryDirectory, write } from '../../test-support/source-directory-test-harness.js';

it.runIf(process.platform === 'darwin').each([
  ['REPLACED', 'md'],
  ['RENAMED', 'md'],
  ['REPLACED', 'bin'],
  ['RENAMED', 'bin'],
] as const)('preserves an omitted %s directory entry (%s) without generation support and converges on retry', async (kind, extension) => {
  const root = temporaryDirectory('sapilume-directory-identity-fence-');
  mkdirSync(join(root, 'a'));
  const leaf = `item.${extension}`;
  const original = `b/${leaf}`;
  const destination = `${kind === 'REPLACED' ? 'a' : 'c'}/${leaf}`;
  write(root, original, 'synthetic retained evidence');
  const test = harness();
  const { binding } = test.service.authorizeAndBindDirectory({ userId: 'user-1', rootPath: root });
  const scan = async () => {
    const request = test.service.requestDirectoryScan({ bindingId: binding.bindingId });
    await driveScans(test.sourceEvidence.directorySync);
    return test.sourceEvidence.directorySync.scanOperation(request.operationId);
  };
  await scan();
  const prior = test.sourceEvidence.directorySync.directoryEntries(binding.bindingId)[0]!;
  const generation = vi.spyOn(directoryScan, 'generation').mockReturnValue(null);
  const page = directoryScan.page;
  let moved = false;
  const interception = vi.spyOn(directoryScan, 'page').mockImplementation((handle) => {
    // a has already been completely scanned and its handle is no longer held.
    // Mutate before b's first native page, so neither listing sees the file.
    if (!moved && handle.path === join(root, 'b')) {
      renameSync(join(root, 'a'), join(root, 'c'));
      if (kind === 'REPLACED') mkdirSync(join(root, 'a'));
      renameSync(join(root, original), join(root, destination));
      moved = true;
    }
    return page(handle);
  });
  const deletion = vi.spyOn(SourceDeletionCommandCoordinator.prototype, 'request');
  try {
    expect(await scan()).toMatchObject({ state: 'COMPLETED_WITH_GAPS', counts: { missing: 0, gap: 1 } });
    expect(moved).toBe(true);
    expect(existsSync(join(root, original))).toBe(false);
    expect(existsSync(join(root, destination))).toBe(true);
    expect(deletion).not.toHaveBeenCalled();
    expect(test.sourceEvidence.directorySync.directoryEntries(binding.bindingId)).toEqual([prior]);
    if (prior.sourceId !== null) expect(test.sourceEvidence.inspectSource(prior.sourceId)?.source.lifecycleState).toBe('ACTIVE');
    interception.mockRestore();
    expect(await scan()).toMatchObject({ state: 'COMPLETED', counts: { missing: 0, gap: 0 } });
    expect(test.sourceEvidence.directorySync.directoryEntries(binding.bindingId)).toMatchObject([{ relativePath: destination, sourceId: prior.sourceId }]);
    rmSync(join(root, destination));
    expect(await scan()).toMatchObject({ state: 'COMPLETED', counts: { missing: prior.sourceId === null ? 0 : 1, gap: 0 } });
    if (prior.sourceId !== null) expect(test.sourceEvidence.inspectSource(prior.sourceId)?.source.lifecycleState).toBe('CONTENT_REMOVED');
    else expect(test.sourceEvidence.directorySync.directoryEntries(binding.bindingId)).toEqual([]);
    expect(test.database.all('PRAGMA foreign_key_check')).toEqual([]);
  } finally {
    interception.mockRestore();
    deletion.mockRestore();
    generation.mockRestore();
  }
});
