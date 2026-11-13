import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { readDirectoryFileAtCut, readDirectoryRootAtCut } from '../../modules/source-evidence/source-directory-scan-fs.js';
import type { OwnerWorkClaim } from '../../support/durable-work/owner-work-contract.js';
import { driveScans, harness, temporaryDirectory, write } from '../../test-support/source-directory-test-harness.js';
import { SqliteSourceDirectoryRepository } from './source-directory-repository.js';

const enumeration = vi.hoisted(() => ({ afterPage: null as (() => void) | null, handles: new Set<unknown>() }));
vi.mock('../../platform/directory-scan.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../platform/directory-scan.js')>();
  return {
    directoryScan: {
      ...actual.directoryScan,
      open: (...args: Parameters<typeof actual.directoryScan.open>) => {
        const handle = actual.directoryScan.open(...args);
        enumeration.handles.add(handle);
        return handle;
      },
      page: (handle: Parameters<typeof actual.directoryScan.page>[0]) => {
        const page = actual.directoryScan.page(handle);
        enumeration.afterPage?.();
        return page;
      },
      close: (handle: Parameters<typeof actual.directoryScan.close>[0]) => {
        actual.directoryScan.close(handle);
        enumeration.handles.delete(handle);
      },
    },
  };
});

afterEach(() => {
  enumeration.afterPage = null;
  vi.restoreAllMocks();
  expect(enumeration.handles.size).toBe(0);
});

it.each(['root', 'enumeration', 'file', 'prepare', 'renewal'] as const)(
  'retires a replaced claim after %s without writing under its successor',
  async (boundary) => {
    let replaceClaim = () => {};
    let restoreClock = () => {};
    const test = harness({
      claimLeaseMs: 1_000,
      rootRead: async (path) => {
        const root = await readDirectoryRootAtCut(path);
        if (boundary === 'root') replaceClaim();
        return root;
      },
      fileRead: async (input) => {
        const file = await readDirectoryFileAtCut(input);
        if (boundary === 'file' || boundary === 'renewal') replaceClaim();
        return file;
      },
    });
    const root = temporaryDirectory('sapilume-claim-loss-');
    write(root, 'retained.md', '# canonical content\n');
    const { binding } = test.service.authorizeAndBindDirectory({ userId: 'user-1', rootPath: root });
    const operation = test.service.requestDirectoryScan({ bindingId: binding.bindingId });
    const sync = test.sourceEvidence.directorySync;
    const first = sync.claimDue(Date.now(), 1)[0]!;
    let successor: OwnerWorkClaim | undefined;
    replaceClaim = () => {
      replaceClaim = () => {};
      expect(sync.recoverExpiredClaims(Date.now() + 10_000)).toBe(1);
      successor = sync.claimDue(Date.now(), 1)[0]!;
      expect(successor.claimToken).not.toBe(first.claimToken);
      if (boundary === 'renewal') {
        const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 600);
        restoreClock = () => clock.mockRestore();
      }
    };
    let pages = 0;
    if (boundary === 'enumeration')
      enumeration.afterPage = () => {
        pages += 1;
        replaceClaim();
      };
    const prepare = test.sourceEvidence.prepareFileIngestion.bind(test.sourceEvidence);
    const preparation = vi.spyOn(test.sourceEvidence, 'prepareFileIngestion');
    if (boundary === 'prepare') {
      preparation.mockImplementation(async (input) => {
        const prepared = await prepare(input);
        replaceClaim();
        return prepared;
      });
    }
    const failure: unknown = await sync.executeClaim(first, new AbortController().signal).catch((error: unknown) => error);
    expect(successor).toBeDefined();
    expect(test.database.get('SELECT COUNT(*) AS count FROM se_sources')).toEqual({ count: 0 });
    expect(sync.directoryEntries(binding.bindingId)).toEqual([]);
    expect(preparation).toHaveBeenCalledTimes(boundary === 'prepare' ? 1 : 0);
    if (boundary === 'enumeration') expect(pages).toBe(1);
    expect(failure).toMatchObject({ message: 'DIRECTORY_SCAN_CLAIM_LOST' });
    restoreClock();
    const pending = sync.scanOperation(operation.operationId);
    expect(pending).toMatchObject({ state: 'RUNNING', claimToken: successor!.claimToken, counts: { new: 0, missing: 0 } });
    sync.failClaim(first, { errorCode: 'OLD_CLAIM_FAILED' });
    expect(sync.scanOperation(operation.operationId)).toEqual(pending);
    await sync.executeClaim(successor!, new AbortController().signal);
    expect(sync.scanOperation(operation.operationId)).toMatchObject({ state: 'COMPLETED', counts: { new: 1, missing: 0 } });
    expect(sync.directoryEntries(binding.bindingId)).toMatchObject([{ relativePath: 'retained.md', lastOutcome: 'NEW_COMMITTED' }]);
  },
);

it('propagates a failed ownership check during enumeration and closes its native handles', async () => {
  const test = harness();
  const root = temporaryDirectory('sapilume-claim-read-failure-');
  write(root, 'retained.md', '# unchanged claim database failure\n');
  const { binding } = test.service.authorizeAndBindDirectory({ userId: 'user-1', rootPath: root });
  test.service.requestDirectoryScan({ bindingId: binding.bindingId });
  const sync = test.sourceEvidence.directorySync;
  const claim = sync.claimDue(Date.now(), 1)[0]!;
  const failure = new Error('injected claim read failure');
  enumeration.afterPage = () => {
    enumeration.afterPage = null;
    vi.spyOn(SqliteSourceDirectoryRepository.prototype, 'isDirectoryScanClaimCurrent').mockImplementation(() => {
      throw failure;
    });
  };
  await expect(sync.executeClaim(claim, new AbortController().signal)).rejects.toBe(failure);
  expect(enumeration.handles.size).toBe(0);
  expect(sync.directoryEntries(binding.bindingId)).toEqual([]);
  expect(test.database.get('SELECT COUNT(*) AS count FROM se_sources')).toEqual({ count: 0 });
});

it('does not delete a prior source after losing the claim during the final root read', async () => {
  let rootReads = 0;
  let replaceClaim = () => {};
  const test = harness({
    claimLeaseMs: 1_000,
    rootRead: async (path) => {
      const root = await readDirectoryRootAtCut(path);
      rootReads += 1;
      if (rootReads === 2) replaceClaim();
      return root;
    },
  });
  const root = temporaryDirectory('sapilume-missing-claim-loss-');
  write(root, 'prior.md', '# preserve until current claimant deletes\n');
  const { binding } = test.service.authorizeAndBindDirectory({ userId: 'user-1', rootPath: root });
  test.service.requestDirectoryScan({ bindingId: binding.bindingId });
  await driveScans(test.sourceEvidence.directorySync);
  const sync = test.sourceEvidence.directorySync;
  const prior = sync.directoryEntries(binding.bindingId);
  rmSync(join(root, 'prior.md'));
  rootReads = 0;
  const operation = test.service.requestDirectoryScan({ bindingId: binding.bindingId });
  const first = sync.claimDue(Date.now(), 1)[0]!;
  let successor: OwnerWorkClaim | undefined;
  replaceClaim = () => {
    replaceClaim = () => {};
    expect(sync.recoverExpiredClaims(Date.now() + 10_000)).toBe(1);
    successor = sync.claimDue(Date.now(), 1)[0]!;
  };
  const failure: unknown = await sync.executeClaim(first, new AbortController().signal).catch((error: unknown) => error);
  expect(sync.directoryEntries(binding.bindingId)).toEqual(prior);
  expect(test.sourceEvidence.inspectSource(prior[0]!.sourceId!)).toMatchObject({ source: { lifecycleState: 'ACTIVE' } });
  expect(failure).toMatchObject({ message: 'DIRECTORY_SCAN_CLAIM_LOST' });
  await sync.executeClaim(successor!, new AbortController().signal);
  expect(sync.scanOperation(operation.operationId)).toMatchObject({ state: 'COMPLETED', counts: { missing: 1 } });
  expect(test.sourceEvidence.inspectSource(prior[0]!.sourceId!)).toMatchObject({ source: { lifecycleState: 'CONTENT_REMOVED' } });
});
