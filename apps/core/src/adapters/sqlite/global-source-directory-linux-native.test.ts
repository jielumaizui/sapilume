import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, statfsSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { directoryScan } from '../../platform/directory-scan.js';
import { driveScans, harness, temporaryDirectory, write } from '../../test-support/source-directory-test-harness.js';

const localLinux = process.platform === 'linux' && process.getuid?.() !== 0 && [0xef53, 0x58465342, 0x9123683e, 0x01021994].includes(statfsSync(tmpdir()).type);

it.skipIf(!localLinux)('preserves an externally moved original in a native Linux cut, then automatically cleans a true deletion', async () => {
  const root = temporaryDirectory('ordinary-linux-cut-');
  const h = harness();
  mkdirSync(join(root, 'a'));
  const source = join(root, 'b', 'item.md');
  const intermediate = join(root, 'b', 'intermediate.md');
  const final = join(root, 'a', 'moved.md');
  write(root, 'b/item.md', 'synthetic source');
  const inode = statSync(source).ino;
  const { binding } = h.service.authorizeAndBindDirectory({ userId: 'user-1', rootPath: root });
  const scan = async () => {
    const requested = h.service.requestDirectoryScan({ bindingId: binding.bindingId });
    await driveScans(h.sourceEvidence.directorySync);
    return h.sourceEvidence.directorySync.scanOperation(requested.operationId);
  };
  const entries = () => h.sourceEvidence.directorySync.directoryEntries(binding.bindingId);
  const tombstones = () => h.database.all('SELECT target_key FROM dl_deletion_tombstones');
  await scan();
  const id = entries().find((row) => row.relativePath === 'b/item.md')!.sourceId!;
  const revision = h.sourceEvidence.inspectSource(id)!.latestRevision!.sourceRevisionId;
  execFileSync('/bin/mv', [source, intermediate]);

  const read = directoryScan.page;
  let moves = 0;
  const witness = vi.spyOn(directoryScan, 'sawChange');
  const stub = vi.spyOn(directoryScan, 'page').mockImplementation((handle) => {
    const page = read(handle);
    if (page === null && handle.path === join(root, 'a') && moves === 0) {
      ++moves;
      execFileSync('/bin/mv', [intermediate, final]);
    }
    return page;
  });
  try {
    expect(await scan()).toMatchObject({ state: 'COMPLETED_WITH_GAPS', counts: { missing: 0 } });
    expect(witness.mock.results.some((result) => result.type === 'return' && result.value === true)).toBe(true);
  } finally {
    witness.mockRestore();
    stub.mockRestore();
  }
  expect(moves).toBe(1);
  expect(statSync(final).ino).toBe(inode);
  expect(h.sourceEvidence.inspectSource(id)?.source.lifecycleState).toBe('ACTIVE');
  expect(tombstones()).toEqual([]);

  expect(await scan()).toMatchObject({ state: 'COMPLETED', counts: { moved: 1, missing: 0 } });
  expect(entries().find((row) => row.relativePath === 'a/moved.md')?.sourceId).toBe(id);
  expect(h.sourceEvidence.inspectSource(id)?.latestRevision?.sourceRevisionId).toBe(revision);

  const directory = join(root, 'a');
  chmodSync(directory, 0);
  try {
    expect(await scan()).toMatchObject({ state: 'COMPLETED_WITH_GAPS', counts: { missing: 0 } });
    expect(tombstones()).toEqual([]);
  } finally {
    chmodSync(directory, 0o700);
  }

  execFileSync('/bin/rm', [final]);
  expect(existsSync(final)).toBe(false);
  expect(await scan()).toMatchObject({ state: 'COMPLETED', counts: { missing: 1 } });
  expect(h.sourceEvidence.inspectSource(id)?.source.lifecycleState).toBe('CONTENT_REMOVED');
  expect(tombstones()).toEqual([{ target_key: id }]);
  expect(await scan()).toMatchObject({ state: 'COMPLETED', counts: { missing: 0 } });
  expect(tombstones()).toEqual([{ target_key: id }]);
});
