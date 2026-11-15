import { mkdirSync, renameSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { SourceDeletionCommandCoordinator } from '../../application/source-deletion-command.js';
import { readDirectoryFileAtCut } from '../../modules/source-evidence/source-directory-scan-fs.js';
import { directoryScan } from '../../platform/directory-scan.js';
import { driveScans, harness, temporaryDirectory, write } from '../../test-support/source-directory-test-harness.js';

it.each(['FORMAT', 'SIZE'] as const)('retains an observed cross-directory %s move and converges through restart and readmission', async (kind) => {
  const reads: string[] = [];
  const fileRead: typeof readDirectoryFileAtCut = async (input) => {
    reads.push(input.absolutePath);
    return readDirectoryFileAtCut(input);
  };
  const first = harness({ fileRead });
  first.sourceEvidence.configureFileMaxSizeMiB(1, 0);
  const root = temporaryDirectory('sapilume-directory-unsupported-move-');
  write(root, 'old/item.md', 'original evidence');
  mkdirSync(join(root, 'new'));
  const { binding } = first.service.authorizeAndBindDirectory({ userId: 'user-1', rootPath: root });
  const scan = async (owner: ReturnType<typeof harness>) => {
    const request = owner.service.requestDirectoryScan({ bindingId: binding.bindingId });
    await driveScans(owner.sourceEvidence.directorySync);
    return owner.sourceEvidence.directorySync.scanOperation(request.operationId);
  };
  await scan(first);
  const prior = first.sourceEvidence.directorySync.directoryEntries(binding.bindingId)[0]!;
  const original = first.sourceEvidence.inspectSource(prior.sourceId!);
  const movedPath = kind === 'FORMAT' ? 'new/item.bin' : 'new/item.md';
  renameSync(join(root, 'old/item.md'), join(root, movedPath));
  if (kind === 'SIZE') write(root, movedPath, Buffer.alloc(1024 * 1024 + 1, 0x61));
  reads.length = 0;
  const deletion = vi.spyOn(SourceDeletionCommandCoordinator.prototype, 'request');
  try {
    expect(await scan(first)).toMatchObject({ state: 'COMPLETED', counts: { missing: 0, unsupported: 1, gap: 0 } });
    expect(deletion).not.toHaveBeenCalled();
    expect(reads).toEqual([]);
    expect(first.sourceEvidence.inspectSource(prior.sourceId!)).toEqual(original);
    const entries = first.sourceEvidence.directorySync.directoryEntries(binding.bindingId);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ relativePath: movedPath, sourceId: prior.sourceId, lastOutcome: 'TERMINAL_UNSUPPORTED', contentSha256: null });
    first.closeDatabase();
    const reopened = harness({ reopenDatabasePath: first.databasePath, fileRead });
    expect(await scan(reopened)).toMatchObject({ state: 'COMPLETED', counts: { missing: 0, unsupported: 1, gap: 0 } });
    expect(reopened.sourceEvidence.directorySync.directoryEntries(binding.bindingId)).toEqual(entries);
    expect(reads).toEqual([]);
    const acceptedPath = 'old/returned.md';
    renameSync(join(root, movedPath), join(root, acceptedPath));
    write(root, acceptedPath, 'updated evidence');
    expect(await scan(reopened)).toMatchObject({ state: 'COMPLETED', counts: { missing: 0, gap: 0 } });
    expect(reads).toEqual([join(root, acceptedPath)]);
    expect(reopened.sourceEvidence.directorySync.directoryEntries(binding.bindingId)).toMatchObject([{ relativePath: acceptedPath, sourceId: prior.sourceId }]);
    expect(reopened.sourceEvidence.inspectSource(prior.sourceId!)?.source.lifecycleState).toBe('ACTIVE');
    expect(deletion).not.toHaveBeenCalled();
    rmSync(join(root, acceptedPath));
    expect(await scan(reopened)).toMatchObject({ state: 'COMPLETED', counts: { missing: 1, gap: 0 } });
    expect(reopened.sourceEvidence.inspectSource(prior.sourceId!)?.source.lifecycleState).toBe('CONTENT_REMOVED');
    expect(reopened.database.all('PRAGMA foreign_key_check')).toEqual([]);
  } finally {
    deletion.mockRestore();
  }
});

it('keeps the original Source through a drifting unsupported destination and repairs its gap on retry', async () => {
  const root = temporaryDirectory('sapilume-directory-unsupported-move-drift-');
  let reads = 0;
  const test = harness();
  write(root, 'old/item.md', 'original evidence');
  // A pre-existing source-less receipt must not prevent identity matching.
  write(root, 'new/item.bin', 'unsupported destination');
  const { binding } = test.service.authorizeAndBindDirectory({ userId: 'user-1', rootPath: root });
  test.service.requestDirectoryScan({ bindingId: binding.bindingId });
  await driveScans(test.sourceEvidence.directorySync);
  const original = test.sourceEvidence.directorySync.directoryEntries(binding.bindingId).find((entry) => entry.relativePath === 'old/item.md')!;
  renameSync(join(root, 'old/item.md'), join(root, 'new/item.bin'));
  const stat = directoryScan.stat;
  const probe = vi.spyOn(directoryScan, 'stat').mockImplementation((parent, name) => {
    if (parent.path === join(root, 'new') && name === 'item.bin' && ++reads === 2) write(root, 'new/item.bin', 'changed during scan');
    return stat(parent, name);
  });
  const scan = test.service.requestDirectoryScan({ bindingId: binding.bindingId });
  try {
    await driveScans(test.sourceEvidence.directorySync);
  } finally {
    probe.mockRestore();
  }
  expect(reads).toBe(2);
  expect(test.sourceEvidence.directorySync.scanOperation(scan.operationId)).toMatchObject({ state: 'COMPLETED_WITH_GAPS', counts: { missing: 0, gap: 1 } });
  expect(test.sourceEvidence.inspectSource(original.sourceId!)?.source.lifecycleState).toBe('ACTIVE');
  expect(test.sourceEvidence.directorySync.directoryEntries(binding.bindingId)).toContainEqual(original);
  const retry = test.service.requestDirectoryScan({ bindingId: binding.bindingId });
  await driveScans(test.sourceEvidence.directorySync);
  expect(test.sourceEvidence.directorySync.scanOperation(retry.operationId)).toMatchObject({
    state: 'COMPLETED',
    counts: { missing: 0, unsupported: 1, gap: 0 },
  });
  expect(test.sourceEvidence.directorySync.directoryEntries(binding.bindingId)).toMatchObject([
    { relativePath: 'new/item.bin', sourceId: original.sourceId, lastOutcome: 'TERMINAL_UNSUPPORTED' },
  ]);
  expect(test.sourceEvidence.directorySync.directoryEntries(binding.bindingId)).toHaveLength(1);
  expect(test.database.all('PRAGMA foreign_key_check')).toEqual([]);
});
