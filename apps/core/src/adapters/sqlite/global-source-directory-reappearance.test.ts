import { mkdirSync, renameSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { SourceDeletionCommandCoordinator } from '../../application/source-deletion-command.js';
import { readDirectoryRootAtCut } from '../../modules/source-evidence/source-directory-scan-fs.js';
import { directoryScan } from '../../platform/directory-scan.js';
import { driveScans, harness, temporaryDirectory, write } from '../../test-support/source-directory-test-harness.js';

it.each(['FILE', 'PARENT', 'SOURCE_LESS'] as const)('preserves a %s that reappears after enumeration and converges on retry', async (kind) => {
  const root = temporaryDirectory('sapilume-directory-reappearance-');
  const outside = temporaryDirectory('sapilume-directory-reappearance-held-');
  const relativePath = kind === 'PARENT' ? 'nested/item.md' : kind === 'SOURCE_LESS' ? 'item.bin' : 'item.md';
  write(root, relativePath, '# original content\n');
  let armed = false;
  let reads = 0;
  const movedPath = kind === 'PARENT' ? join(root, 'nested') : join(root, relativePath);
  const held = join(outside, 'held');
  const test = harness({
    rootRead: async (path) => {
      if (armed && ++reads === 2) renameSync(held, movedPath);
      return readDirectoryRootAtCut(path);
    },
  });
  const { binding } = test.service.authorizeAndBindDirectory({ userId: 'user-1', rootPath: root });
  test.service.requestDirectoryScan({ bindingId: binding.bindingId });
  await driveScans(test.sourceEvidence.directorySync);
  const prior = test.sourceEvidence.directorySync.directoryEntries(binding.bindingId)[0]!;
  renameSync(movedPath, held);
  const deletion = vi.spyOn(SourceDeletionCommandCoordinator.prototype, 'request');
  try {
    const scan = test.service.requestDirectoryScan({ bindingId: binding.bindingId });
    armed = true;
    await driveScans(test.sourceEvidence.directorySync);
    expect(reads).toBe(2);
    expect(deletion).not.toHaveBeenCalled();
    expect(test.sourceEvidence.directorySync.directoryEntries(binding.bindingId)).toEqual([prior]);
    expect(test.sourceEvidence.directorySync.scanOperation(scan.operationId)).toMatchObject({ state: 'COMPLETED_WITH_GAPS', counts: { missing: 0, gap: 1 } });
    if (prior.sourceId !== null) expect(test.sourceEvidence.inspectSource(prior.sourceId)?.source.lifecycleState).toBe('ACTIVE');
    armed = false;
    const retry = test.service.requestDirectoryScan({ bindingId: binding.bindingId });
    await driveScans(test.sourceEvidence.directorySync);
    expect(test.sourceEvidence.directorySync.scanOperation(retry.operationId)).toMatchObject({ state: 'COMPLETED', counts: { missing: 0, gap: 0 } });
    expect(test.sourceEvidence.directorySync.directoryEntries(binding.bindingId)[0]?.sourceId).toBe(prior.sourceId);
    expect(test.database.all('PRAGMA foreign_key_check')).toEqual([]);
  } finally {
    deletion.mockRestore();
  }
});

it.each(['md', 'bin'])('treats unreadable final %s metadata as a gap and still deletes genuinely absent entries on retry', async (extension) => {
  const root = temporaryDirectory('sapilume-directory-reappearance-error-');
  const leaf = `item.${extension}`;
  let armed = false;
  let reads = 0;
  const test = harness({
    rootRead: async (path) => {
      if (armed) reads += 1;
      return readDirectoryRootAtCut(path);
    },
  });
  write(root, leaf, '# original content\n');
  const { binding } = test.service.authorizeAndBindDirectory({ userId: 'user-1', rootPath: root });
  test.service.requestDirectoryScan({ bindingId: binding.bindingId });
  await driveScans(test.sourceEvidence.directorySync);
  const prior = test.sourceEvidence.directorySync.directoryEntries(binding.bindingId)[0]!;
  rmSync(join(root, leaf));
  const stat = directoryScan.stat;
  const probe = vi.spyOn(directoryScan, 'stat').mockImplementation((parent, name) => {
    if (armed && reads >= 2 && name === leaf) throw Object.assign(new Error('injected unreadable metadata'), { code: 'EACCES' });
    return stat(parent, name);
  });
  try {
    const scan = test.service.requestDirectoryScan({ bindingId: binding.bindingId });
    armed = true;
    await driveScans(test.sourceEvidence.directorySync);
    expect(test.sourceEvidence.directorySync.directoryEntries(binding.bindingId)).toEqual([prior]);
    expect(test.sourceEvidence.directorySync.scanOperation(scan.operationId)).toMatchObject({ state: 'COMPLETED_WITH_GAPS', counts: { missing: 0, gap: 1 } });
    if (prior.sourceId !== null) expect(test.sourceEvidence.inspectSource(prior.sourceId)?.source.lifecycleState).toBe('ACTIVE');
  } finally {
    probe.mockRestore();
    armed = false;
  }
  const retry = test.service.requestDirectoryScan({ bindingId: binding.bindingId });
  await driveScans(test.sourceEvidence.directorySync);
  expect(test.sourceEvidence.directorySync.scanOperation(retry.operationId)).toMatchObject({
    state: 'COMPLETED',
    counts: { missing: extension === 'md' ? 1 : 0, gap: 0 },
  });
  if (prior.sourceId !== null) expect(test.sourceEvidence.inspectSource(prior.sourceId)?.source.lifecycleState).toBe('CONTENT_REMOVED');
  else expect(test.sourceEvidence.directorySync.directoryEntries(binding.bindingId)).toEqual([]);
});

it('preserves a Source when a directory occupies its old file name before deletion', async () => {
  const root = temporaryDirectory('sapilume-directory-reappearance-kind-');
  let armed = false;
  let reads = 0;
  const test = harness({
    rootRead: async (path) => {
      if (armed && ++reads === 2) mkdirSync(join(root, 'item.md'));
      return readDirectoryRootAtCut(path);
    },
  });
  write(root, 'item.md', '# original content\n');
  const { binding } = test.service.authorizeAndBindDirectory({ userId: 'user-1', rootPath: root });
  test.service.requestDirectoryScan({ bindingId: binding.bindingId });
  await driveScans(test.sourceEvidence.directorySync);
  const prior = test.sourceEvidence.directorySync.directoryEntries(binding.bindingId)[0]!;
  rmSync(join(root, 'item.md'));
  const scan = test.service.requestDirectoryScan({ bindingId: binding.bindingId });
  armed = true;
  await driveScans(test.sourceEvidence.directorySync);
  expect(test.sourceEvidence.inspectSource(prior.sourceId!)?.source.lifecycleState).toBe('ACTIVE');
  expect(test.sourceEvidence.directorySync.scanOperation(scan.operationId)).toMatchObject({ state: 'COMPLETED_WITH_GAPS', counts: { missing: 0, gap: 1 } });
});

it('preserves a missing Source when its ancestor is replaced after the directory witness', async () => {
  const root = temporaryDirectory('sapilume-directory-final-ancestor-');
  const outside = temporaryDirectory('sapilume-directory-final-ancestor-held-');
  write(root, 'nested/item.md', '# original content\n');
  let armed = false;
  let reads = 0;
  const test = harness({
    rootRead: async (path) => {
      if (armed && ++reads === 2) {
        renameSync(join(root, 'nested'), join(outside, 'held'));
        mkdirSync(join(root, 'nested'));
      }
      return readDirectoryRootAtCut(path);
    },
  });
  const { binding } = test.service.authorizeAndBindDirectory({ userId: 'user-1', rootPath: root });
  test.service.requestDirectoryScan({ bindingId: binding.bindingId });
  await driveScans(test.sourceEvidence.directorySync);
  const prior = test.sourceEvidence.directorySync.directoryEntries(binding.bindingId)[0]!;
  rmSync(join(root, 'nested/item.md'));
  const deletion = vi.spyOn(SourceDeletionCommandCoordinator.prototype, 'request');
  try {
    const scan = test.service.requestDirectoryScan({ bindingId: binding.bindingId });
    armed = true;
    await driveScans(test.sourceEvidence.directorySync);
    expect(reads).toBe(2);
    expect(deletion).not.toHaveBeenCalled();
    expect(test.sourceEvidence.directorySync.directoryEntries(binding.bindingId)).toEqual([prior]);
    expect(test.sourceEvidence.inspectSource(prior.sourceId!)?.source.lifecycleState).toBe('ACTIVE');
    expect(test.sourceEvidence.directorySync.scanOperation(scan.operationId)).toMatchObject({ state: 'COMPLETED_WITH_GAPS', counts: { missing: 0, gap: 1 } });
  } finally {
    deletion.mockRestore();
    armed = false;
  }
  const retry = test.service.requestDirectoryScan({ bindingId: binding.bindingId });
  await driveScans(test.sourceEvidence.directorySync);
  expect(test.sourceEvidence.directorySync.scanOperation(retry.operationId)).toMatchObject({ state: 'COMPLETED', counts: { missing: 1, gap: 0 } });
  expect(test.sourceEvidence.inspectSource(prior.sourceId!)?.source.lifecycleState).toBe('CONTENT_REMOVED');
});
