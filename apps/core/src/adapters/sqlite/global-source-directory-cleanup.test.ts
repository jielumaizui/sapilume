import { mkdirSync, renameSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { SourceDeletionCommandCoordinator } from '../../application/source-deletion-command.js';
import { readDirectoryRootAtCut } from '../../modules/source-evidence/source-directory-scan-fs.js';
import { directoryScan } from '../../platform/directory-scan.js';
import { driveScans, harness, temporaryDirectory, write } from '../../test-support/source-directory-test-harness.js';

it.each(['ENUMERATION_GAP', 'REVOKED', 'DEADLINE'] as const)('retains source-less history when cleanup encounters %s', async (failure) => {
  let interrupt = () => {};
  const test = harness({ countReconcileReads: true, reconcilePageHook: () => interrupt() });
  const root = temporaryDirectory('sapilume-directory-cleanup-');
  write(root, 'a.bin', 'unsupported history');
  write(root, 'b.md', '# retained source\n');
  const { binding, grant } = test.service.authorizeAndBindDirectory({ userId: 'user-1', rootPath: root });
  test.service.requestDirectoryScan({ bindingId: binding.bindingId });
  await driveScans(test.sourceEvidence.directorySync);
  const prior = test.sourceEvidence.directorySync.directoryEntries(binding.bindingId).find((entry) => entry.relativePath === 'a.bin')!;
  expect(prior).toMatchObject({ sourceId: null, lastOutcome: 'TERMINAL_UNSUPPORTED' });
  rmSync(join(root, 'a.bin'));
  const operation = test.service.requestDirectoryScan({ bindingId: binding.bindingId });
  const stat = directoryScan.stat;
  const fault = vi.spyOn(directoryScan, 'stat').mockImplementation((parent, leaf) => {
    if (failure === 'ENUMERATION_GAP' && leaf === 'b.md') throw new Error('injected inaccessible entry');
    return stat(parent, leaf);
  });
  const clock = vi.spyOn(Date, 'now');
  interrupt = () => {
    if (failure === 'REVOKED') test.dataLifecycle.revokeGrant(grant.permissionId);
    if (failure === 'DEADLINE') clock.mockReturnValue(operation.deadlineAtMs + 1);
    interrupt = () => {};
  };
  try {
    await driveScans(test.sourceEvidence.directorySync);
    expect(test.sourceEvidence.directorySync.directoryEntries(binding.bindingId).find((entry) => entry.relativePath === 'a.bin')).toEqual(prior);
    expect(test.sourceEvidence.directorySync.scanOperation(operation.operationId)?.state).toBe(failure === 'REVOKED' ? 'REVOKED' : 'COMPLETED_WITH_GAPS');
    expect(test.database.all('PRAGMA foreign_key_check')).toEqual([]);
  } finally {
    fault.mockRestore();
    clock.mockRestore();
  }
});

it('still prunes absent source-less history on an eligible gap-free scan', async () => {
  const test = harness();
  const root = temporaryDirectory('sapilume-directory-cleanup-');
  write(root, 'a.bin', 'unsupported history');
  const { binding } = test.service.authorizeAndBindDirectory({ userId: 'user-1', rootPath: root });
  test.service.requestDirectoryScan({ bindingId: binding.bindingId });
  await driveScans(test.sourceEvidence.directorySync);
  expect(test.sourceEvidence.directorySync.directoryEntries(binding.bindingId)).toHaveLength(1);
  rmSync(join(root, 'a.bin'));
  const operation = test.service.requestDirectoryScan({ bindingId: binding.bindingId });
  await driveScans(test.sourceEvidence.directorySync);
  expect(test.sourceEvidence.directorySync.scanOperation(operation.operationId)).toMatchObject({ state: 'COMPLETED', counts: { missing: 0, gap: 0 } });
  expect(test.sourceEvidence.directorySync.directoryEntries(binding.bindingId)).toEqual([]);
});

it('retains source-less history when the root changes at the asynchronous cleanup check', async () => {
  const parent = temporaryDirectory('sapilume-directory-cleanup-root-');
  const root = join(parent, 'root');
  mkdirSync(root);
  let armedReads = 0;
  let armed = false;
  const test = harness({
    rootRead: async (path) => {
      if (armed && ++armedReads === 2) {
        renameSync(root, join(parent, 'retired-root'));
        mkdirSync(root);
      }
      return readDirectoryRootAtCut(path);
    },
  });
  write(root, 'a.bin', 'unsupported history');
  const { binding } = test.service.authorizeAndBindDirectory({ userId: 'user-1', rootPath: root });
  test.service.requestDirectoryScan({ bindingId: binding.bindingId });
  await driveScans(test.sourceEvidence.directorySync);
  const priors = test.sourceEvidence.directorySync.directoryEntries(binding.bindingId);
  rmSync(join(root, 'a.bin'));
  const operation = test.service.requestDirectoryScan({ bindingId: binding.bindingId });
  armed = true;
  await driveScans(test.sourceEvidence.directorySync);
  expect(armedReads).toBe(2);
  expect(test.sourceEvidence.directorySync.directoryEntries(binding.bindingId)).toEqual(priors);
  expect(test.sourceEvidence.directorySync.scanOperation(operation.operationId)).toMatchObject({ state: 'COMPLETED_WITH_GAPS', counts: { gap: 1 } });
});

it('rechecks permission after each cleanup page and preserves the unprocessed remainder', async () => {
  let interrupt = () => {};
  const test = harness({ eligibilityHook: () => interrupt() });
  const root = temporaryDirectory('sapilume-directory-cleanup-page-');
  for (let index = 0; index < 257; index++) write(root, `${String(index).padStart(3, '0')}.bin`, 'unsupported');
  const { binding, grant } = test.service.authorizeAndBindDirectory({ userId: 'user-1', rootPath: root });
  test.service.requestDirectoryScan({ bindingId: binding.bindingId });
  await driveScans(test.sourceEvidence.directorySync);
  const priors = test.sourceEvidence.directorySync.directoryEntries(binding.bindingId);
  expect(priors).toHaveLength(257);
  for (const prior of priors) rmSync(join(root, prior.relativePath));
  const operation = test.service.requestDirectoryScan({ bindingId: binding.bindingId });
  interrupt = () => {
    const row = test.database.get<{ count: number }>('SELECT count(*) AS count FROM se_directory_entries WHERE binding_id = ?', binding.bindingId)!;
    if (row.count === 1) {
      test.dataLifecycle.revokeGrant(grant.permissionId);
      interrupt = () => {};
    }
  };
  await driveScans(test.sourceEvidence.directorySync);
  expect(test.sourceEvidence.directorySync.scanOperation(operation.operationId)?.state).toBe('REVOKED');
  expect(test.sourceEvidence.directorySync.directoryEntries(binding.bindingId)).toEqual([priors[256]]);
});

it('stops subsequent missing deletions and history cleanup after a deletion gap, then retries successfully', async () => {
  const test = harness();
  const root = temporaryDirectory('sapilume-directory-cleanup-');
  for (const file of ['a.md', 'b.md', 'c.bin']) write(root, file, '# known\n');
  const { binding } = test.service.authorizeAndBindDirectory({ userId: 'user-1', rootPath: root });
  test.service.requestDirectoryScan({ bindingId: binding.bindingId });
  await driveScans(test.sourceEvidence.directorySync);
  const priors = test.sourceEvidence.directorySync.directoryEntries(binding.bindingId);
  for (const prior of priors) rmSync(join(root, prior.relativePath));
  const deletion = vi.spyOn(SourceDeletionCommandCoordinator.prototype, 'request').mockImplementationOnce(() => {
    throw new Error('injected first deletion failure');
  });
  try {
    const operation = test.service.requestDirectoryScan({ bindingId: binding.bindingId });
    await driveScans(test.sourceEvidence.directorySync);
    expect(deletion).toHaveBeenCalledTimes(1);
    expect(test.sourceEvidence.directorySync.scanOperation(operation.operationId)).toMatchObject({
      state: 'COMPLETED_WITH_GAPS',
      counts: { missing: 0, gap: 1 },
    });
    expect(test.sourceEvidence.directorySync.directoryEntries(binding.bindingId)).toHaveLength(3);
    for (const prior of priors.filter((entry) => entry.sourceId !== null)) {
      expect(test.sourceEvidence.inspectSource(prior.sourceId!)?.source.lifecycleState).toBe('ACTIVE');
    }
  } finally {
    deletion.mockRestore();
  }
  const retry = test.service.requestDirectoryScan({ bindingId: binding.bindingId });
  await driveScans(test.sourceEvidence.directorySync);
  expect(test.sourceEvidence.directorySync.scanOperation(retry.operationId)).toMatchObject({ state: 'COMPLETED', counts: { missing: 2, gap: 0 } });
  expect(test.sourceEvidence.directorySync.directoryEntries(binding.bindingId).some((entry) => entry.relativePath === 'c.bin')).toBe(false);
  for (const prior of priors.filter((entry) => entry.sourceId !== null)) {
    expect(test.sourceEvidence.inspectSource(prior.sourceId!)?.source.lifecycleState).toBe('CONTENT_REMOVED');
  }
});
