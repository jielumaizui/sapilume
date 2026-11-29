import { existsSync, linkSync, mkdirSync, renameSync, rmSync } from 'node:fs';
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

it.each(['refill', 'secondary hardlink', 'native counter refill'] as const)('preserves the original Source and revision during a %s scan', async (kind) => {
  const root = temporaryDirectory('sapilume-directory-link-check-');
  const owner = harness();
  const source = 'b/original.md';
  const secondary = 'c/alias.md';
  const moved = 'a/moved.md';
  for (const name of ['a', 'b', 'c']) mkdirSync(join(root, name));
  write(root, source, 'synthetic');
  if (kind === 'secondary hardlink') linkSync(join(root, source), join(root, secondary));
  const { binding } = owner.service.authorizeAndBindDirectory({ userId: 'user-1', rootPath: root });
  const rows = () => owner.sourceEvidence.directorySync.directoryEntries(binding.bindingId);
  const scan = async () => {
    const op = owner.service.requestDirectoryScan({ bindingId: binding.bindingId });
    await driveScans(owner.sourceEvidence.directorySync);
    return owner.sourceEvidence.directorySync.scanOperation(op.operationId);
  };
  const count = kind === 'native counter refill' ? null : vi.spyOn(directoryScan, 'generation').mockReturnValue(null);
  const change = vi.spyOn(directoryScan, 'changeTime').mockReturnValue(0n);
  const read = directoryScan.page;
  let injected = false;
  let armed = false;
  const page = vi.spyOn(directoryScan, 'page').mockImplementation((handle) => {
    const result = read(handle);
    if (armed && !injected && result === null && handle.path === join(root, 'a')) {
      injected = true;
      renameSync(join(root, 'c/renamed.md'), join(root, moved));
      if (kind !== 'secondary hardlink') write(root, source, 'synthetic');
    }
    return result;
  });
  try {
    expect((await scan())?.state).toBe('COMPLETED');
    const before = rows();
    const original = before.find((r) => r.relativePath === source)!;
    const inspect = () => owner.sourceEvidence.inspectSource(original.sourceId!)!;
    const revision = inspect().latestRevision!.sourceRevisionId;
    renameSync(join(root, kind === 'secondary hardlink' ? secondary : source), join(root, 'c/renamed.md'));
    armed = true;
    expect(await scan()).toMatchObject({ state: 'COMPLETED_WITH_GAPS', counts: { missing: 0 } });
    expect(injected).toBe(true);
    expect(rows()).toEqual(before);
    expect(inspect().latestRevision?.sourceRevisionId).toBe(revision);
    expect(owner.database.all('SELECT target_key FROM dl_deletion_tombstones')).toEqual([]);
    expect((await scan())?.state).toBe('COMPLETED');
    const current = rows().find((r) => r.sourceId === original.sourceId);
    expect(current).toBeDefined();
    if (kind !== 'secondary hardlink') {
      expect(current?.relativePath).toBe(moved);
      const next = rows().find((r) => r.relativePath === source);
      expect(next?.sourceId).toEqual(expect.any(String));
      expect(next?.sourceId).not.toBe(original.sourceId);
    } else {
      expect(current?.relativePath).toBe(moved);
      expect(rows().find((r) => r.relativePath === source)).toMatchObject({ sourceId: null, lastOutcome: 'TERMINAL_UNSUPPORTED' });
      expect(rows().some((r) => r.relativePath === secondary)).toBe(false);
      rmSync(join(root, moved));
      expect(await scan()).toMatchObject({ state: 'COMPLETED', counts: { missing: 0 } });
      expect(rows()).toMatchObject([{ relativePath: source, sourceId: original.sourceId }]);
      expect(inspect().latestRevision?.sourceRevisionId).toBe(revision);
    }
    rmSync(join(root, kind === 'secondary hardlink' ? source : moved));
    expect(await scan()).toMatchObject({ state: 'COMPLETED', counts: { missing: 1 } });
    expect(owner.database.all('SELECT target_key FROM dl_deletion_tombstones')).toEqual([{ target_key: original.sourceId }]);
    expect(owner.database.all('PRAGMA foreign_key_check')).toEqual([]);
  } finally {
    page.mockRestore();
    change.mockRestore();
    count?.mockRestore();
  }
});

it.runIf(process.platform === 'darwin')('retains the original revision across moves in a counterless scan', async () => {
  const root = temporaryDirectory('sapilume-directory-round-trip-');
  mkdirSync(join(root, 'a'));
  write(root, 'b/old.md', 'synthetic original');
  const old = join(root, 'b/old.md');
  const intermediate = join(root, 'b/renamed.md');
  const moved = join(root, 'a/moved.md');
  const h = harness();
  const { binding } = h.service.authorizeAndBindDirectory({ userId: 'user-1', rootPath: root });
  const repo = h.sourceEvidence.directorySync;
  const scan = async () => {
    const request = h.service.requestDirectoryScan({ bindingId: binding.bindingId });
    await driveScans(repo);
    return repo.scanOperation(request.operationId);
  };
  const generation = vi.spyOn(directoryScan, 'generation').mockReturnValue(null);
  const time = vi.spyOn(directoryScan, 'changeTime').mockReturnValue(0n);
  const witness = vi.spyOn(directoryScan, 'sawChange');
  const read = directoryScan.page;
  let ends = 0;
  let armed = false;
  const page = vi.spyOn(directoryScan, 'page').mockImplementation((handle) => {
    if (!armed || handle.path !== join(root, 'a')) return read(handle);
    if (ends === 1 && existsSync(moved)) renameSync(moved, intermediate);
    const chunk = read(handle);
    if (chunk === null && ++ends <= 2) renameSync(intermediate, moved);
    return chunk;
  });
  try {
    expect((await scan())?.state).toBe('COMPLETED');
    const original = repo.directoryEntries(binding.bindingId)[0]!;
    const inspect = () => h.sourceEvidence.inspectSource(original.sourceId!)!;
    const revision = inspect().latestRevision!.sourceRevisionId;
    renameSync(old, intermediate);
    witness.mockClear();
    armed = true;
    expect(await scan()).toMatchObject({ state: 'COMPLETED_WITH_GAPS', counts: { missing: 0 } });
    armed = false;
    // A dirty native witness invalidates the cut before re-enumeration.
    expect(ends).toBe(witness.mock.results[0]?.value === true ? 1 : 2);
    expect(repo.directoryEntries(binding.bindingId)).toEqual([original]);
    expect(inspect().source.lifecycleState).toBe('ACTIVE');
    expect(inspect().latestRevision?.sourceRevisionId).toBe(revision);
    expect(h.database.all('SELECT target_key FROM dl_deletion_tombstones')).toEqual([]);
    expect((await scan())?.state).toBe('COMPLETED');
    expect(repo.directoryEntries(binding.bindingId)).toMatchObject([{ relativePath: 'a/moved.md', sourceId: original.sourceId }]);
    expect(inspect().latestRevision?.sourceRevisionId).toBe(revision);
    rmSync(moved);
    expect(await scan()).toMatchObject({ state: 'COMPLETED', counts: { missing: 1 } });
    expect(h.database.all('SELECT target_key FROM dl_deletion_tombstones')).toEqual([{ target_key: original.sourceId }]);
  } finally {
    page.mockRestore();
    witness.mockRestore();
    time.mockRestore();
    generation.mockRestore();
  }
});
