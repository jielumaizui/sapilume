import { renameSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { SourceDeletionCommandCoordinator } from '../../application/source-deletion-command.js';
import { readDirectoryFileAtCut } from '../../modules/source-evidence/source-directory-scan-fs.js';
import { SourceFileParseTimeout, sourceDigest } from '../../modules/source-evidence/source-evidence-values.js';
import { directoryScan } from '../../platform/directory-scan.js';
import { driveScans, harness, temporaryDirectory, write } from '../../test-support/source-directory-test-harness.js';

it.each(['UNREADABLE', 'ENTRY_DRIFT', 'PARSER_TIMEOUT'] as const)(
  'preserves committed history and retries %s after restart, including a failed rename',
  async (failure) => {
    for (const move of [false, true]) {
      let armed = false;
      const original = harness({
        fileRead: (input) => (armed && failure !== 'PARSER_TIMEOUT' ? Promise.resolve({ kind: failure }) : readDirectoryFileAtCut(input)),
      });
      const { sourceEvidence, service } = original;
      const prepare = sourceEvidence.prepareFileIngestion.bind(sourceEvidence);
      vi.spyOn(sourceEvidence, 'prepareFileIngestion').mockImplementation((command) => {
        if (armed && failure === 'PARSER_TIMEOUT') return Promise.reject(new SourceFileParseTimeout());
        return prepare(command);
      });
      const root = temporaryDirectory('sapilume-directory-gap-');
      write(root, 'a.md', '# original\n');
      const { binding } = service.authorizeAndBindDirectory({ userId: 'user-1', rootPath: root });
      service.requestDirectoryScan({ bindingId: binding.bindingId });
      await driveScans(sourceEvidence.directorySync);
      const prior = sourceEvidence.directorySync.directoryEntries(binding.bindingId)[0]!;
      expect(prior.contentSha256).toBe(sourceDigest(Buffer.from('# original\n')));
      const changed = '# edited content pending a successful scan\n';
      write(root, 'a.md', changed);
      const path = move ? 'b.md' : 'a.md';
      if (move) renameSync(join(root, 'a.md'), join(root, path));
      armed = true;
      const failed = service.requestDirectoryScan({ bindingId: binding.bindingId });
      await driveScans(sourceEvidence.directorySync);
      expect(sourceEvidence.directorySync.scanOperation(failed.operationId)).toMatchObject({
        state: 'COMPLETED_WITH_GAPS',
        counts: { changed: 0, moved: 0, missing: 0, gap: 1 },
      });
      const gap = sourceEvidence.directorySync.directoryEntries(binding.bindingId).find((entry) => entry.relativePath === path)!;
      expect.soft(gap).toMatchObject({
        lastOutcome: 'BLOCKING_GAP',
        sourceId: move ? null : prior.sourceId,
        entryDev: move ? null : prior.entryDev,
        entryIno: move ? null : prior.entryIno,
        byteLength: move ? null : prior.byteLength,
        mtimeNs: move ? null : prior.mtimeNs,
        contentSha256: move ? null : prior.contentSha256,
      });
      expect(sourceEvidence.inspectSource(prior.sourceId!)?.latestRevision?.revisionSeq).toBe(1);
      original.closeDatabase();
      const recovered = harness({ reopenDatabasePath: original.databasePath });
      const retry = recovered.service.requestDirectoryScan({ bindingId: binding.bindingId });
      await driveScans(recovered.sourceEvidence.directorySync);
      expect.soft(recovered.sourceEvidence.directorySync.scanOperation(retry.operationId)).toMatchObject({
        state: 'COMPLETED',
        counts: { new: 0, changed: 1, moved: 0, missing: 0, gap: 0 },
      });
      const entries = recovered.sourceEvidence.directorySync.directoryEntries(binding.bindingId);
      expect.soft(entries).toHaveLength(1);
      expect.soft(entries.find((entry) => entry.relativePath === path)).toMatchObject({
        sourceId: prior.sourceId,
        contentSha256: sourceDigest(Buffer.from(changed)),
        lastOutcome: 'CHANGED_COMMITTED',
      });
      expect.soft(recovered.sourceEvidence.inspectSource(prior.sourceId!)).toMatchObject({
        source: { lifecycleState: 'ACTIVE' },
        latestRevision: { revisionSeq: 2 },
      });
      const stable = recovered.service.requestDirectoryScan({ bindingId: binding.bindingId });
      await driveScans(recovered.sourceEvidence.directorySync);
      expect.soft(recovered.sourceEvidence.directorySync.scanOperation(stable.operationId)).toMatchObject({
        state: 'COMPLETED',
        counts: { new: 0, changed: 0, moved: 0, missing: 0, gap: 0 },
      });
      expect.soft(recovered.sourceEvidence.directorySync.directoryEntries(binding.bindingId)).toEqual(entries);
      expect(recovered.database.all('PRAGMA foreign_key_check')).toEqual([]);
    }
  },
);

it.each([false, true])('recovers an already persisted failed rename receipt without deleting its still-active Source, changed=%s', async (changed) => {
  const first = harness();
  const root = temporaryDirectory('sapilume-directory-old-gap-');
  write(root, 'a.md', '# before\n');
  const { binding } = first.service.authorizeAndBindDirectory({ userId: 'user-1', rootPath: root });
  first.service.requestDirectoryScan({ bindingId: binding.bindingId });
  await driveScans(first.sourceEvidence.directorySync);
  const prior = first.sourceEvidence.directorySync.directoryEntries(binding.bindingId)[0]!;
  if (changed) write(root, 'a.md', '# changed before a failed rename\n');
  renameSync(join(root, 'a.md'), join(root, 'b.md'));
  // Persist the duplicate association written by the pre-repair gap owner.
  first.database.run(
    `INSERT INTO se_directory_entries (
        binding_id, relative_path, identity_quality, entry_dev, entry_ino, byte_length, mtime_ns,
        content_sha256, source_id, last_outcome, last_scan_generation, updated_at_ms
      ) SELECT binding_id, 'b.md', identity_quality, entry_dev, entry_ino, byte_length, mtime_ns,
             NULL, source_id, 'BLOCKING_GAP', last_scan_generation, updated_at_ms
      FROM se_directory_entries WHERE binding_id = ? AND relative_path = 'a.md'`,
    binding.bindingId,
  );
  first.closeDatabase();
  const reopened = harness({ reopenDatabasePath: first.databasePath });
  const operation = reopened.service.requestDirectoryScan({ bindingId: binding.bindingId });
  await driveScans(reopened.sourceEvidence.directorySync);
  expect(reopened.sourceEvidence.directorySync.scanOperation(operation.operationId)).toMatchObject({
    state: 'COMPLETED',
    counts: { new: 0, changed: 1, moved: 0, missing: 0, gap: 0 },
  });
  const entries = reopened.sourceEvidence.directorySync.directoryEntries(binding.bindingId);
  expect(entries).toHaveLength(1);
  expect(entries[0]).toMatchObject({ relativePath: 'b.md', sourceId: prior.sourceId, lastOutcome: 'CHANGED_COMMITTED' });
  expect(reopened.sourceEvidence.inspectSource(prior.sourceId!)).toMatchObject({
    source: { lifecycleState: 'ACTIVE' },
    latestRevision: { revisionSeq: 2 },
  });
});

it.each([false, true])('rechecks retained gap history before metadata-only reuse, moved=%s', async (move) => {
  let reads = 0;
  const test = harness({
    fileRead: (input) => {
      reads += 1;
      return readDirectoryFileAtCut(input);
    },
  });
  const root = temporaryDirectory('sapilume-directory-retained-gap-');
  write(root, 'a.md', '# unchanged bytes\n');
  const { binding } = test.service.authorizeAndBindDirectory({ userId: 'user-1', rootPath: root });
  test.service.requestDirectoryScan({ bindingId: binding.bindingId });
  await driveScans(test.sourceEvidence.directorySync);
  const prior = test.sourceEvidence.directorySync.directoryEntries(binding.bindingId)[0]!;
  // Exact retained-history gap state: it is not proof of a successful current read.
  test.database.run("UPDATE se_directory_entries SET last_outcome = 'BLOCKING_GAP' WHERE binding_id = ?", binding.bindingId);
  if (move) renameSync(join(root, 'a.md'), join(root, 'b.md'));
  const before = reads;
  const operation = test.service.requestDirectoryScan({ bindingId: binding.bindingId });
  await driveScans(test.sourceEvidence.directorySync);
  expect(reads).toBe(before + 1);
  expect(test.sourceEvidence.directorySync.scanOperation(operation.operationId)).toMatchObject({ state: 'COMPLETED', counts: { gap: 0, missing: 0 } });
  const entries = test.sourceEvidence.directorySync.directoryEntries(binding.bindingId);
  expect(entries).toHaveLength(1);
  expect(entries[0]).toMatchObject({ sourceId: prior.sourceId, contentSha256: prior.contentSha256, lastOutcome: 'CHANGED_COMMITTED' });
  expect(test.sourceEvidence.inspectSource(prior.sourceId!)?.source.lifecycleState).toBe('ACTIVE');
});

it('keeps prior identity when native entry enumeration fails, then resolves the gap on a quiet scan', async () => {
  const test = harness();
  const root = temporaryDirectory('sapilume-directory-stat-gap-');
  write(root, 'a.md', '# known\n');
  const { binding } = test.service.authorizeAndBindDirectory({ userId: 'user-1', rootPath: root });
  test.service.requestDirectoryScan({ bindingId: binding.bindingId });
  await driveScans(test.sourceEvidence.directorySync);
  const prior = test.sourceEvidence.directorySync.directoryEntries(binding.bindingId)[0]!;
  const stat = directoryScan.stat;
  const fault = vi.spyOn(directoryScan, 'stat').mockImplementation((parent, leaf) => {
    if (leaf === 'a.md') throw new Error('injected unavailable entry');
    return stat(parent, leaf);
  });
  try {
    const operation = test.service.requestDirectoryScan({ bindingId: binding.bindingId });
    await driveScans(test.sourceEvidence.directorySync);
    expect(test.sourceEvidence.directorySync.scanOperation(operation.operationId)).toMatchObject({ state: 'COMPLETED_WITH_GAPS' });
    expect(test.sourceEvidence.directorySync.directoryEntries(binding.bindingId)[0]).toMatchObject({
      lastOutcome: 'BLOCKING_GAP',
      sourceId: prior.sourceId,
      entryDev: prior.entryDev,
      entryIno: prior.entryIno,
      byteLength: prior.byteLength,
      mtimeNs: prior.mtimeNs,
      contentSha256: prior.contentSha256,
    });
  } finally {
    fault.mockRestore();
  }
  const retry = test.service.requestDirectoryScan({ bindingId: binding.bindingId });
  await driveScans(test.sourceEvidence.directorySync);
  expect(test.sourceEvidence.directorySync.scanOperation(retry.operationId)).toMatchObject({ state: 'COMPLETED', counts: { gap: 0, missing: 0 } });
  expect(test.sourceEvidence.directorySync.directoryEntries(binding.bindingId)[0]).toMatchObject({
    sourceId: prior.sourceId,
    contentSha256: prior.contentSha256,
    lastOutcome: 'CHANGED_COMMITTED',
  });
});

it('preserves missing-entry history when deletion fails and retries the original deletion owner', async () => {
  const test = harness();
  const root = temporaryDirectory('sapilume-directory-delete-gap-');
  write(root, 'a.md', '# known\n');
  const { binding } = test.service.authorizeAndBindDirectory({ userId: 'user-1', rootPath: root });
  test.service.requestDirectoryScan({ bindingId: binding.bindingId });
  await driveScans(test.sourceEvidence.directorySync);
  const prior = test.sourceEvidence.directorySync.directoryEntries(binding.bindingId)[0]!;
  rmSync(join(root, 'a.md'));
  const fault = vi.spyOn(SourceDeletionCommandCoordinator.prototype, 'request').mockImplementation(() => {
    throw new Error('injected deletion failure');
  });
  try {
    const operation = test.service.requestDirectoryScan({ bindingId: binding.bindingId });
    await driveScans(test.sourceEvidence.directorySync);
    expect(test.sourceEvidence.directorySync.scanOperation(operation.operationId)).toMatchObject({
      state: 'COMPLETED_WITH_GAPS',
      counts: { missing: 0, gap: 1 },
    });
    expect(test.sourceEvidence.directorySync.directoryEntries(binding.bindingId)[0]).toMatchObject({
      lastOutcome: 'BLOCKING_GAP',
      sourceId: prior.sourceId,
      entryDev: prior.entryDev,
      entryIno: prior.entryIno,
      byteLength: prior.byteLength,
      mtimeNs: prior.mtimeNs,
      contentSha256: prior.contentSha256,
    });
    expect(test.sourceEvidence.inspectSource(prior.sourceId!)?.source.lifecycleState).toBe('ACTIVE');
  } finally {
    fault.mockRestore();
  }
  const retry = test.service.requestDirectoryScan({ bindingId: binding.bindingId });
  await driveScans(test.sourceEvidence.directorySync);
  expect(test.sourceEvidence.directorySync.scanOperation(retry.operationId)).toMatchObject({ state: 'COMPLETED', counts: { missing: 1, gap: 0 } });
  expect(test.sourceEvidence.inspectSource(prior.sourceId!)?.source.lifecycleState).toBe('CONTENT_REMOVED');
});

it('retires a recovered directory gap and observes a later true deletion', async () => {
  const test = harness();
  const root = temporaryDirectory('sapilume-recovered-directory-');
  write(root, 'nested/item.md', 'synthetic original evidence');
  const { binding } = test.service.authorizeAndBindDirectory({ userId: 'user-1', rootPath: root });
  const entries = () => test.sourceEvidence.directorySync.directoryEntries(binding.bindingId);
  const scan = async () => {
    const request = test.service.requestDirectoryScan({ bindingId: binding.bindingId });
    await driveScans(test.sourceEvidence.directorySync);
    return test.sourceEvidence.directorySync.scanOperation(request.operationId);
  };
  expect(await scan()).toMatchObject({ state: 'COMPLETED', counts: { new: 1 } });
  const sourceId = entries()[0]!.sourceId!;
  const open = directoryScan.open;
  const denied = vi.spyOn(directoryScan, 'open').mockImplementation((name, dev, ino, parent) => {
    if (name === 'nested') throw Object.assign(new Error('directory access denied'), { code: 'EACCES' });
    return open(name, dev, ino, parent);
  });
  try {
    expect(await scan()).toMatchObject({ state: 'COMPLETED_WITH_GAPS', counts: { missing: 0 } });
    expect(entries()).toContainEqual(expect.objectContaining({ relativePath: 'nested', sourceId: null, lastOutcome: 'BLOCKING_GAP' }));
    expect(test.sourceEvidence.inspectSource(sourceId)?.source.lifecycleState).toBe('ACTIVE');
  } finally {
    denied.mockRestore();
  }
  expect(await scan()).toMatchObject({ state: 'COMPLETED', counts: { gap: 0, missing: 0 } });
  expect(entries()).toEqual([expect.objectContaining({ relativePath: 'nested/item.md', sourceId })]);
  rmSync(join(root, 'nested/item.md'));
  expect(await scan()).toMatchObject({ state: 'COMPLETED', counts: { missing: 1 } });
  expect(test.sourceEvidence.inspectSource(sourceId)?.source.lifecycleState).toBe('CONTENT_REMOVED');
});
