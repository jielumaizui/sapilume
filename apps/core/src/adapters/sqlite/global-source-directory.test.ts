import { appendFileSync, chmodSync, linkSync, lstatSync, mkdirSync, realpathSync, renameSync, rmSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { DirectoryBindingInvalid, DirectorySyncNotAuthorized } from '../../modules/source-evidence/source-directory-contract.js';
import { readDirectoryFileAtCut, readDirectoryRootAtCut } from '../../modules/source-evidence/source-directory-scan-fs.js';
import { SourceFileParseTimeout } from '../../modules/source-evidence/source-evidence-values.js';
import type { OfficeParsePort } from '../../modules/source-evidence/source-parsers.js';
import {
  deferred,
  driveScans,
  harness,
  nestedRelativePath,
  temporaryDirectory,
  trackTemporaryDirectory,
  write,
} from '../../test-support/source-directory-test-harness.js';

// Windows cannot make a directory unreadable from Node: chmod has no DACL
// semantics and DACL denies are not enforceable for this host's token. The
// unreadable-subtree test therefore injects the exact enumeration failure the
// scan walker must survive, through the one filesystem port it lists with.
// The switch stays disarmed outside that test's fault window, so every other
// call passes through to the real readdir byte-for-byte.
const unreadableEnumeration = vi.hoisted(() => ({ armed: false, reads: 0, abortAfterRead: null as AbortController | null }));
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    readdir: ((path: unknown, options?: unknown) => {
      unreadableEnumeration.reads += 1;
      if (unreadableEnumeration.armed && String(path).split(/[\\/]/u).pop() === 'sealed') {
        const error = new Error(`EPERM: operation not permitted, scandir '${String(path)}'`) as NodeJS.ErrnoException;
        error.code = 'EPERM';
        return Promise.reject(error);
      }
      const result = (actual.readdir as (path: unknown, options?: unknown) => Promise<unknown>)(path, options);
      return result.then((entries) => {
        unreadableEnumeration.abortAfterRead?.abort(new Error('directory preview replaced during enumeration'));
        return entries;
      });
    }) as typeof actual.readdir,
  };
});

describe('global SourceEvidence directory owner', () => {
  it('stops an obsolete directory preview before starting filesystem traversal', async () => {
    const { sourceEvidence, service } = harness();
    const root = join(temporaryDirectory('sapilume-directory-preview-abort-'), 'missing');
    const controller = new AbortController();
    controller.abort(new Error('directory preview superseded'));
    const readsBeforePreview = unreadableEnumeration.reads;

    await expect(service.previewDirectoryBinding({ userId: 'user-1', rootPath: root, signal: controller.signal })).rejects.toThrow(
      'directory preview superseded',
    );
    expect(unreadableEnumeration.reads).toBe(readsBeforePreview);
    expect(sourceEvidence.directorySync.directoryBindingsPage({ userId: 'user-1', after: null })).toEqual({ bindings: [], nextCursor: null });
  });

  it('stops a directory preview immediately after an in-flight enumeration is superseded', async () => {
    const { service } = harness();
    const root = temporaryDirectory('sapilume-directory-preview-replaced-');
    write(root, 'obsolete.md', '# obsolete\n');
    const controller = new AbortController();
    const readsBeforePreview = unreadableEnumeration.reads;
    unreadableEnumeration.abortAfterRead = controller;
    try {
      await expect(service.previewDirectoryBinding({ userId: 'user-1', rootPath: root, signal: controller.signal })).rejects.toThrow(
        'directory preview replaced during enumeration',
      );
    } finally {
      unreadableEnumeration.abortAfterRead = null;
    }
    expect(unreadableEnumeration.reads).toBe(readsBeforePreview + 1);
  });

  it('stops a directory preview immediately after an in-flight enumeration is superseded on an empty directory', async () => {
    const { service } = harness();
    const root = temporaryDirectory('sapilume-directory-preview-empty-replaced-');
    const controller = new AbortController();
    const readsBeforePreview = unreadableEnumeration.reads;
    unreadableEnumeration.abortAfterRead = controller;
    try {
      await expect(service.previewDirectoryBinding({ userId: 'user-1', rootPath: root, signal: controller.signal })).rejects.toThrow(
        'directory preview replaced during enumeration',
      );
    } finally {
      unreadableEnumeration.abortAfterRead = null;
    }
    expect(unreadableEnumeration.reads).toBe(readsBeforePreview + 1);
  });

  it('binds a canonical root, rejects symlink and file roots and replays duplicate binds', () => {
    const { sourceEvidence, service } = harness();
    const root = temporaryDirectory('sapilume-directory-root-');
    const { binding, grant } = service.authorizeAndBindDirectory({
      userId: 'user-1',
      rootPath: root,
    });
    expect(binding).toMatchObject({
      userId: 'user-1',
      state: 'ACTIVE',
      scanGeneration: 0,
    });
    expect(binding.rootPath).toBe(realpathSync.native(root));
    expect(binding.rootDev).not.toBeNull();
    expect(binding.rootIno).not.toBeNull();
    expect(grant.useKind).toBe('DIRECTORY_SYNC');
    expect(grant.scope.binding).toEqual({ mode: 'EXACT', value: binding.bindingId });

    const replay = service.authorizeAndBindDirectory({ userId: 'user-1', rootPath: root });
    expect(replay.binding.bindingId).toBe(binding.bindingId);
    expect(replay.grant.permissionId).toBe(grant.permissionId);

    const linkRoot = join(temporaryDirectory('sapilume-directory-link-'), 'link');
    symlinkSync(root, linkRoot);
    expect(() => sourceEvidence.directorySync.bindDirectory({ userId: 'user-1', rootPath: linkRoot })).toThrowError(DirectoryBindingInvalid);
    const fileRoot = join(root, 'plain.md');
    write(root, 'plain.md', 'not a directory');
    expect(() => sourceEvidence.directorySync.bindDirectory({ userId: 'user-1', rootPath: fileRoot })).toThrowError(DirectoryBindingInvalid);
    expect(() =>
      sourceEvidence.directorySync.bindDirectory({
        userId: 'user-1',
        rootPath: join(root, 'missing'),
      }),
    ).toThrowError(DirectoryBindingInvalid);
  });

  it('commits every supported entry as NEW_COMMITTED on the first complete scan', async () => {
    const { database, sourceEvidence, service } = harness();
    const root = temporaryDirectory('sapilume-directory-root-');
    write(root, 'a.md', '# alpha\n');
    write(root, 'b.txt', 'bravo text\n');
    write(root, 'sub/c.md', '# charlie\n');

    const { binding } = service.authorizeAndBindDirectory({ userId: 'user-1', rootPath: root });
    const requested = service.requestDirectoryScan({ bindingId: binding.bindingId });
    expect(requested).toMatchObject({
      bindingId: binding.bindingId,
      scanGeneration: 1,
      state: 'PENDING',
      authorizationGeneration: 1,
    });
    expect(requested.parserFingerprint).toContain('markdown@1');
    expect(requested.deadlineAtMs).toBeGreaterThan(Date.now());

    await driveScans(sourceEvidence.directorySync);

    const operation = sourceEvidence.directorySync.scanOperation(requested.operationId);
    expect(operation).toMatchObject({
      state: 'COMPLETED',
      counts: { new: 3, changed: 0, moved: 0, missing: 0, unsupported: 0, gap: 0 },
      lastErrorCode: null,
    });
    const entries = sourceEvidence.directorySync.directoryEntries(binding.bindingId);
    expect(entries.map((entry) => [entry.relativePath, entry.lastOutcome, entry.identityQuality])).toEqual([
      ['a.md', 'NEW_COMMITTED', 'STABLE'],
      ['b.txt', 'NEW_COMMITTED', 'STABLE'],
      ['sub/c.md', 'NEW_COMMITTED', 'STABLE'],
    ]);
    for (const entry of entries) {
      expect(entry.sourceId).not.toBeNull();
      expect(entry.contentSha256).toMatch(/^[a-f0-9]{64}$/);
      const detail = sourceEvidence.inspectSource(entry.sourceId!);
      expect(detail?.source.sourceKind).toBe('FILE');
      expect(detail?.latestRevision?.revisionSeq).toBe(1);
      expect(detail?.spans.map((span) => span.quote).join('')).toContain(entry.relativePath === 'b.txt' ? 'bravo text' : '#');
    }
    expect(database.get(`SELECT COUNT(*) AS count FROM se_source_representations`)).toEqual({ count: 3 });
  });

  it('projects only the NFC leaf name into the parser while retaining long relative-path receipts', async () => {
    const { sourceEvidence, service } = harness();
    const root = temporaryDirectory('sapilume-directory-root-');
    const leafName = 'cafe\u0301.md'.normalize('NFC');
    const relativePaths = [nestedRelativePath(513, leafName), nestedRelativePath(1_025, leafName)];
    for (const [index, relativePath] of relativePaths.entries()) {
      expect(relativePath).toHaveLength(index === 0 ? 513 : 1_025);
      write(root, relativePath, `# long path ${index}\n`);
    }
    const preparedCommands: Array<{ readonly fileName: string; readonly displayName: string; readonly importRequestId: string }> = [];
    const prepareFile = sourceEvidence.prepareFileIngestion.bind(sourceEvidence);
    vi.spyOn(sourceEvidence, 'prepareFileIngestion').mockImplementation(async (command) => {
      preparedCommands.push(command);
      return prepareFile(command);
    });

    const { binding } = service.authorizeAndBindDirectory({ userId: 'user-1', rootPath: root });
    const requested = service.requestDirectoryScan({ bindingId: binding.bindingId });
    await driveScans(sourceEvidence.directorySync);

    expect(sourceEvidence.directorySync.scanOperation(requested.operationId)).toMatchObject({
      state: 'COMPLETED',
      counts: { new: 2, changed: 0, moved: 0, missing: 0, unsupported: 0, gap: 0 },
    });
    expect(new Set(sourceEvidence.directorySync.directoryEntries(binding.bindingId).map((entry) => entry.relativePath))).toEqual(new Set(relativePaths));
    expect(preparedCommands).toHaveLength(2);
    expect(preparedCommands.every((command) => command.fileName === leafName && command.displayName === leafName)).toBe(true);
    expect(new Set(preparedCommands.map((command) => command.importRequestId.split(`directory-scan ${requested.operationId} `)[1]))).toEqual(
      new Set(relativePaths),
    );
  });

  it('writes nothing when a second complete scan observes an unchanged tree', async () => {
    const { database, sourceEvidence, service } = harness();
    const root = temporaryDirectory('sapilume-directory-root-');
    write(root, 'a.md', '# alpha\n');
    write(root, 'sub/b.md', '# bravo\n');
    const { binding } = service.authorizeAndBindDirectory({ userId: 'user-1', rootPath: root });
    service.requestDirectoryScan({ bindingId: binding.bindingId });
    await driveScans(sourceEvidence.directorySync);

    const before = sourceEvidence.directorySync.directoryEntries(binding.bindingId);
    const second = service.requestDirectoryScan({ bindingId: binding.bindingId });
    expect(second.scanGeneration).toBe(2);
    await driveScans(sourceEvidence.directorySync);

    const operation = sourceEvidence.directorySync.scanOperation(second.operationId);
    expect(operation).toMatchObject({
      state: 'COMPLETED',
      counts: { new: 0, changed: 0, moved: 0, missing: 0, unsupported: 0, gap: 0 },
    });
    const after = sourceEvidence.directorySync.directoryEntries(binding.bindingId);
    // UNCHANGED entries are not rewritten: receipts keep their first-scan
    // outcome, generation and update timestamp.
    expect(after).toEqual(before);
    expect(database.get(`SELECT COUNT(*) AS count FROM se_source_revisions`)).toEqual({ count: 2 });
  });

  it('commits a new revision as CHANGED_COMMITTED when content changes in place', async () => {
    const { sourceEvidence, service } = harness();
    const root = temporaryDirectory('sapilume-directory-root-');
    write(root, 'a.md', '# alpha\n');
    const { binding } = service.authorizeAndBindDirectory({ userId: 'user-1', rootPath: root });
    service.requestDirectoryScan({ bindingId: binding.bindingId });
    await driveScans(sourceEvidence.directorySync);
    const committed = sourceEvidence.directorySync.directoryEntries(binding.bindingId)[0]!;

    await new Promise((resolve) => setTimeout(resolve, 5));
    write(root, 'a.md', '# alpha revised\n');
    const second = service.requestDirectoryScan({ bindingId: binding.bindingId });
    await driveScans(sourceEvidence.directorySync);

    expect(sourceEvidence.directorySync.scanOperation(second.operationId)).toMatchObject({
      state: 'COMPLETED',
      counts: { new: 0, changed: 1, moved: 0, missing: 0, unsupported: 0, gap: 0 },
    });
    const entry = sourceEvidence.directorySync.directoryEntries(binding.bindingId)[0]!;
    expect(entry).toMatchObject({
      lastOutcome: 'CHANGED_COMMITTED',
      identityQuality: 'STABLE',
      sourceId: committed.sourceId,
      lastScanGeneration: 2,
    });
    const detail = sourceEvidence.inspectSource(committed.sourceId!);
    expect(detail?.latestRevision?.revisionSeq).toBe(2);
    expect(detail?.spans.map((span) => span.quote).join('')).toContain('revised');
  });

  it('records a same-inode rename as MOVED_COMMITTED without touching Source identity', async () => {
    const { sourceEvidence, service } = harness();
    const root = temporaryDirectory('sapilume-directory-root-');
    write(root, 'a.md', '# alpha\n');
    const { binding } = service.authorizeAndBindDirectory({ userId: 'user-1', rootPath: root });
    service.requestDirectoryScan({ bindingId: binding.bindingId });
    await driveScans(sourceEvidence.directorySync);
    const committed = sourceEvidence.directorySync.directoryEntries(binding.bindingId)[0]!;

    mkdirSync(join(root, 'docs'), { recursive: true });
    renameSync(join(root, 'a.md'), join(root, 'docs', 'renamed.md'));
    const second = service.requestDirectoryScan({ bindingId: binding.bindingId });
    await driveScans(sourceEvidence.directorySync);

    expect(sourceEvidence.directorySync.scanOperation(second.operationId)).toMatchObject({
      state: 'COMPLETED',
      counts: { new: 0, changed: 0, moved: 1, missing: 0, unsupported: 0, gap: 0 },
    });
    const entries = sourceEvidence.directorySync.directoryEntries(binding.bindingId);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      relativePath: 'docs/renamed.md',
      lastOutcome: 'MOVED_COMMITTED',
      identityQuality: 'STABLE',
      sourceId: committed.sourceId,
      contentSha256: committed.contentSha256,
    });
    const detail = sourceEvidence.inspectSource(committed.sourceId!);
    expect(detail?.latestRevision?.revisionSeq).toBe(1);
    expect(sourceEvidence.sourceOrganization(committed.sourceId!)).toMatchObject({
      observedPathHint: 'docs/renamed.md',
    });
  });

  it('records a replacement write (new inode, same path) as PATH_SCOPED CHANGED', async () => {
    const { sourceEvidence, service } = harness();
    const root = temporaryDirectory('sapilume-directory-root-');
    write(root, 'a.md', '# alpha\n');
    const { binding } = service.authorizeAndBindDirectory({ userId: 'user-1', rootPath: root });
    service.requestDirectoryScan({ bindingId: binding.bindingId });
    await driveScans(sourceEvidence.directorySync);
    const committed = sourceEvidence.directorySync.directoryEntries(binding.bindingId)[0]!;

    const staging = join(root, '.a.md.tmp');
    writeFileSync(staging, '# alpha replaced\n');
    renameSync(staging, join(root, 'a.md'));
    const second = service.requestDirectoryScan({ bindingId: binding.bindingId });
    await driveScans(sourceEvidence.directorySync);

    expect(sourceEvidence.directorySync.scanOperation(second.operationId)).toMatchObject({
      state: 'COMPLETED',
      counts: { new: 0, changed: 1, moved: 0, missing: 0, unsupported: 0, gap: 0 },
    });
    const entries = sourceEvidence.directorySync.directoryEntries(binding.bindingId);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      relativePath: 'a.md',
      lastOutcome: 'CHANGED_COMMITTED',
      identityQuality: 'PATH_SCOPED',
      sourceId: committed.sourceId,
    });
    expect(entries[0]!.entryIno).not.toBe(committed.entryIno);
    expect(sourceEvidence.inspectSource(committed.sourceId!)?.latestRevision?.revisionSeq).toBe(2);
  });

  it('drains a deleted file through the Source deletion chain inside a complete ScanCut', async () => {
    const { database, sourceEvidence, service } = harness();
    const root = temporaryDirectory('sapilume-directory-root-');
    write(root, 'keep.md', '# keep\n');
    write(root, 'gone.md', '# gone\n');
    const { binding } = service.authorizeAndBindDirectory({ userId: 'user-1', rootPath: root });
    service.requestDirectoryScan({ bindingId: binding.bindingId });
    await driveScans(sourceEvidence.directorySync);
    const committed = sourceEvidence.directorySync.directoryEntries(binding.bindingId);
    const gone = committed.find((entry) => entry.relativePath === 'gone.md')!;
    database.run(
      `INSERT INTO cg_cognitions (cognition_id, current_revision_id, lifecycle_state, created_at_ms)
       VALUES ('cognition-1', NULL, 'ACTIVE', 1)`,
    );

    rmSync(join(root, 'gone.md'));
    const second = service.requestDirectoryScan({ bindingId: binding.bindingId });
    await driveScans(sourceEvidence.directorySync);

    expect(sourceEvidence.directorySync.scanOperation(second.operationId)).toMatchObject({
      state: 'COMPLETED',
      counts: { new: 0, changed: 0, moved: 0, missing: 1, unsupported: 0, gap: 0 },
    });
    const entry = sourceEvidence.directorySync.directoryEntries(binding.bindingId).find((candidate) => candidate.relativePath === 'gone.md')!;
    expect(entry).toMatchObject({ lastOutcome: 'MISSING_OBSERVED', sourceId: gone.sourceId });
    expect(sourceEvidence.inspectSource(gone.sourceId!)).toMatchObject({
      source: { lifecycleState: 'CONTENT_REMOVED' },
    });
    expect(database.get(`SELECT target_key FROM dl_deletion_tombstones WHERE target_key = ?`, gone.sourceId!)).toEqual({
      target_key: gone.sourceId,
    });
    // Default deletion keeps Cognition untouched (provenance degrades by read).
    expect(database.get(`SELECT lifecycle_state FROM cg_cognitions WHERE cognition_id = 'cognition-1'`)).toEqual({
      lifecycle_state: 'ACTIVE',
    });
  });

  it('turns an unreadable subtree into BLOCKING_GAP, holds the cursor and deletes nothing', async () => {
    const { sourceEvidence, service } = harness();
    const root = temporaryDirectory('sapilume-directory-root-');
    write(root, 'sealed/secret.md', '# secret\n');
    write(root, 'removed.md', '# removed\n');
    const { binding } = service.authorizeAndBindDirectory({ userId: 'user-1', rootPath: root });
    service.requestDirectoryScan({ bindingId: binding.bindingId });
    await driveScans(sourceEvidence.directorySync);
    const before = sourceEvidence.directorySync.directoryEntries(binding.bindingId);
    const removed = before.find((entry) => entry.relativePath === 'removed.md')!;

    rmSync(join(root, 'removed.md'));
    // POSIX makes the subtree unreadable with chmod 0o000; on Windows the same
    // enumeration failure is injected through the mocked filesystem port above.
    if (process.platform === 'win32') {
      unreadableEnumeration.armed = true;
    } else {
      chmodSync(join(root, 'sealed'), 0o000);
    }
    try {
      const second = service.requestDirectoryScan({ bindingId: binding.bindingId });
      await driveScans(sourceEvidence.directorySync);

      expect(sourceEvidence.directorySync.scanOperation(second.operationId)).toMatchObject({
        state: 'COMPLETED_WITH_GAPS',
        lastErrorCode: 'DIRECTORY_ENUMERATION_FAILED',
      });
      expect(sourceEvidence.directorySync.scanOperation(second.operationId)?.counts.gap).toBeGreaterThan(0);
      // The incomplete ScanCut suppresses every MISSING deletion.
      expect(sourceEvidence.inspectSource(removed.sourceId!)).toMatchObject({
        source: { lifecycleState: 'ACTIVE' },
      });
      const sealed = sourceEvidence.directorySync.directoryEntries(binding.bindingId).find((entry) => entry.relativePath === 'sealed');
      expect(sealed).toMatchObject({ lastOutcome: 'BLOCKING_GAP' });
    } finally {
      unreadableEnumeration.armed = false;
      chmodSync(join(root, 'sealed'), 0o755);
    }
  });

  it('records unsupported formats and oversize files as TERMINAL_UNSUPPORTED without a Source', async () => {
    const { sourceEvidence, service } = harness();
    sourceEvidence.configureFileMaxSizeMiB(1, 0);
    const root = temporaryDirectory('sapilume-directory-root-');
    write(root, 'notes.exe', 'MZ not importable');
    write(root, 'big.md', Buffer.alloc(1024 * 1024 + 1, 0x61));
    write(root, 'small.md', '# small\n');
    const { binding } = service.authorizeAndBindDirectory({ userId: 'user-1', rootPath: root });
    const requested = service.requestDirectoryScan({ bindingId: binding.bindingId });
    await driveScans(sourceEvidence.directorySync);

    expect(sourceEvidence.directorySync.scanOperation(requested.operationId)).toMatchObject({
      state: 'COMPLETED',
      counts: { new: 1, changed: 0, moved: 0, missing: 0, unsupported: 2, gap: 0 },
    });
    const entries = sourceEvidence.directorySync.directoryEntries(binding.bindingId);
    expect(entries.find((entry) => entry.relativePath === 'notes.exe')).toMatchObject({
      lastOutcome: 'TERMINAL_UNSUPPORTED',
      sourceId: null,
    });
    expect(entries.find((entry) => entry.relativePath === 'big.md')).toMatchObject({
      lastOutcome: 'TERMINAL_UNSUPPORTED',
      sourceId: null,
    });
    expect(entries.find((entry) => entry.relativePath === 'small.md')).toMatchObject({ lastOutcome: 'NEW_COMMITTED' });
  });

  it('rejects new scans after revocation and ends an in-flight scan as REVOKED', async () => {
    const { dataLifecycle, sourceEvidence, service } = harness();
    const root = temporaryDirectory('sapilume-directory-root-');
    write(root, 'a.md', '# alpha\n');
    const { binding, grant } = service.authorizeAndBindDirectory({ userId: 'user-1', rootPath: root });

    // Frozen at request, revoked before the claim executes: every entry commit
    // rechecks the frozen generation, so the scan ends REVOKED with zero writes.
    const requested = service.requestDirectoryScan({ bindingId: binding.bindingId });
    dataLifecycle.revokeGrant(grant.permissionId);
    await driveScans(sourceEvidence.directorySync);
    expect(sourceEvidence.directorySync.scanOperation(requested.operationId)).toMatchObject({
      state: 'REVOKED',
      counts: { new: 0, changed: 0, moved: 0, missing: 0, unsupported: 0, gap: 0 },
    });
    expect(sourceEvidence.directorySync.directoryEntries(binding.bindingId)).toEqual([]);

    expect(() => service.requestDirectoryScan({ bindingId: binding.bindingId })).toThrowError(DirectorySyncNotAuthorized);

    // Re-granting restarts the flow under the new authorization generation.
    const reGranted = dataLifecycle.grantUse({
      useKind: 'DIRECTORY_SYNC',
      userId: 'user-1',
      scope: grant.scope,
    });
    expect(reGranted.permissionId).not.toBe(grant.permissionId);
    const second = service.requestDirectoryScan({ bindingId: binding.bindingId });
    await driveScans(sourceEvidence.directorySync);
    expect(sourceEvidence.directorySync.scanOperation(second.operationId)).toMatchObject({
      state: 'COMPLETED',
      counts: { new: 1, changed: 0, moved: 0, missing: 0, unsupported: 0, gap: 0 },
    });
  });

  it('recycles expired claims and bounds retries of failed scan work', async () => {
    const { sourceEvidence, service } = harness({ claimLeaseMs: 25, maxAttempts: 2 });
    const root = temporaryDirectory('sapilume-directory-root-');
    write(root, 'a.md', '# alpha\n');
    const { binding } = service.authorizeAndBindDirectory({ userId: 'user-1', rootPath: root });
    const requested = service.requestDirectoryScan({ bindingId: binding.bindingId });

    const firstClaim = sourceEvidence.directorySync.claimDue(Date.now(), 1)[0]!;
    expect(firstClaim.workId).toBe(requested.operationId);
    // The claim is never executed; an expired lease returns the work to PENDING.
    expect(sourceEvidence.directorySync.recoverExpiredClaims(Date.now() + 10_000)).toBe(1);
    expect(sourceEvidence.directorySync.scanOperation(requested.operationId)).toMatchObject({
      state: 'PENDING',
      claimToken: null,
    });

    const reclaimed = sourceEvidence.directorySync.claimDue(Date.now(), 1)[0]!;
    sourceEvidence.directorySync.failClaim(reclaimed, { errorCode: 'SYNTHETIC_SCAN_FAILURE' });
    expect(sourceEvidence.directorySync.scanOperation(requested.operationId)).toMatchObject({
      state: 'PENDING',
      lastErrorCode: 'SYNTHETIC_SCAN_FAILURE',
    });

    const retry = sourceEvidence.directorySync.claimDue(Date.now() + 10_000, 1)[0]!;
    sourceEvidence.directorySync.failClaim(retry, { errorCode: 'SYNTHETIC_SCAN_FAILURE' });
    expect(sourceEvidence.directorySync.scanOperation(requested.operationId)).toMatchObject({
      state: 'FAILED',
      lastErrorCode: 'SYNTHETIC_SCAN_FAILURE',
    });
  });

  it('returns the same operation for concurrent scan requests of one generation', async () => {
    const { database, sourceEvidence, service } = harness();
    const root = temporaryDirectory('sapilume-directory-root-');
    write(root, 'a.md', '# alpha\n');
    const { binding } = service.authorizeAndBindDirectory({ userId: 'user-1', rootPath: root });
    const first = service.requestDirectoryScan({ bindingId: binding.bindingId });
    const second = service.requestDirectoryScan({ bindingId: binding.bindingId });
    expect(second.operationId).toBe(first.operationId);
    expect(second.scanGeneration).toBe(1);
    expect(database.get<{ count: number }>(`SELECT COUNT(*) AS count FROM se_directory_scan_operations WHERE binding_id = ?`, binding.bindingId)).toEqual({
      count: 1,
    });
    await driveScans(sourceEvidence.directorySync);
    const third = service.requestDirectoryScan({ bindingId: binding.bindingId });
    expect(third.operationId).not.toBe(first.operationId);
    expect(third.scanGeneration).toBe(2);
  });

  it('ends as REVOKED when the grant is revoked after the first move commit', async () => {
    const root = temporaryDirectory('sapilume-directory-root-');
    let armedCalls = 0;
    let armed = false;
    const { dataLifecycle, sourceEvidence, service } = harness({
      eligibilityHook: () => {
        if (!armed) return;
        armedCalls += 1;
        // Armed scan calls: 1 = request freeze, 2 = first move recheck; the
        // third check (second move) observes the revocation and must stop.
        if (armedCalls === 3) revoke();
      },
    });
    write(root, 'm1.md', '# one\n');
    write(root, 'm2.md', '# two\n');
    const { binding, grant } = service.authorizeAndBindDirectory({ userId: 'user-1', rootPath: root });
    // Revoke through the real owner so the frozen generation moves.
    const revoke = () => {
      dataLifecycle.revokeGrant(grant.permissionId);
    };
    service.requestDirectoryScan({ bindingId: binding.bindingId });
    await driveScans(sourceEvidence.directorySync);
    mkdirSync(join(root, 'moved'), { recursive: true });
    renameSync(join(root, 'm1.md'), join(root, 'moved', 'm1.md'));
    renameSync(join(root, 'm2.md'), join(root, 'moved', 'm2.md'));

    armed = true;
    const second = service.requestDirectoryScan({ bindingId: binding.bindingId });
    await driveScans(sourceEvidence.directorySync);

    expect(sourceEvidence.directorySync.scanOperation(second.operationId)).toMatchObject({
      state: 'REVOKED',
      counts: { new: 0, changed: 0, moved: 1, missing: 0, unsupported: 0, gap: 0 },
    });
    const entries = sourceEvidence.directorySync.directoryEntries(binding.bindingId);
    expect(entries.filter((entry) => entry.lastOutcome === 'MOVED_COMMITTED')).toHaveLength(1);
    // The second move never committed: its old-path receipt survives untouched.
    expect(entries.some((entry) => entry.relativePath.startsWith('moved/') && entry.lastOutcome === 'MOVED_COMMITTED')).toBe(true);
    expect(entries.some((entry) => !entry.relativePath.startsWith('moved/'))).toBe(true);
  });

  it('ends as REVOKED when the grant is revoked after the first deletion commit', async () => {
    const root = temporaryDirectory('sapilume-directory-root-');
    let armedCalls = 0;
    let armed = false;
    const { dataLifecycle, sourceEvidence, service } = harness({
      eligibilityHook: () => {
        if (!armed) return;
        armedCalls += 1;
        // Armed scan calls: 1 = request freeze; 2/3 bracket the first
        // deletion's asynchronous root stat; the fourth check (second
        // deletion) observes the revocation.
        if (armedCalls === 4) revoke();
      },
    });
    write(root, 'd1.md', '# one\n');
    write(root, 'd2.md', '# two\n');
    const { binding, grant } = service.authorizeAndBindDirectory({ userId: 'user-1', rootPath: root });
    const revoke = () => {
      dataLifecycle.revokeGrant(grant.permissionId);
    };
    service.requestDirectoryScan({ bindingId: binding.bindingId });
    await driveScans(sourceEvidence.directorySync);
    const committed = sourceEvidence.directorySync.directoryEntries(binding.bindingId);
    rmSync(join(root, 'd1.md'));
    rmSync(join(root, 'd2.md'));

    armed = true;
    const second = service.requestDirectoryScan({ bindingId: binding.bindingId });
    await driveScans(sourceEvidence.directorySync);

    expect(sourceEvidence.directorySync.scanOperation(second.operationId)).toMatchObject({
      state: 'REVOKED',
      counts: { new: 0, changed: 0, moved: 0, missing: 1, unsupported: 0, gap: 0 },
    });
    // d1 sorts before d2: the first deletion committed, the second was stopped.
    const d1 = committed.find((entry) => entry.relativePath === 'd1.md')!;
    const d2 = committed.find((entry) => entry.relativePath === 'd2.md')!;
    expect(sourceEvidence.inspectSource(d1.sourceId!)).toMatchObject({
      source: { lifecycleState: 'CONTENT_REMOVED' },
    });
    expect(sourceEvidence.inspectSource(d2.sourceId!)).toMatchObject({
      source: { lifecycleState: 'ACTIVE' },
    });
  });

  it('rechecks the frozen grant after a deferred file read before writing any entry effect', async () => {
    const root = temporaryDirectory('sapilume-directory-root-');
    write(root, 'deferred-read.md', '# deferred read\n');
    const readFinished = deferred();
    const releaseRead = deferred();
    const { database, dataLifecycle, sourceEvidence, service } = harness({
      fileRead: async (input) => {
        const result = await readDirectoryFileAtCut(input);
        readFinished.resolve();
        await releaseRead.promise;
        return result;
      },
    });
    const { binding, grant } = service.authorizeAndBindDirectory({ userId: 'user-1', rootPath: root });
    const requested = service.requestDirectoryScan({ bindingId: binding.bindingId });
    const claim = sourceEvidence.directorySync.claimDue(Date.now(), 1)[0]!;
    const execution = sourceEvidence.directorySync.executeClaim(claim, new AbortController().signal);

    await readFinished.promise;
    dataLifecycle.revokeGrant(grant.permissionId);
    releaseRead.resolve();
    await execution;

    expect(sourceEvidence.directorySync.scanOperation(requested.operationId)).toMatchObject({ state: 'REVOKED', counts: { new: 0 } });
    expect(sourceEvidence.directorySync.directoryEntries(binding.bindingId)).toEqual([]);
    expect(database.get(`SELECT COUNT(*) AS count FROM se_sources`)).toEqual({ count: 0 });
  });

  it('rechecks the frozen grant after deferred file preparation before the synchronous commit', async () => {
    const root = temporaryDirectory('sapilume-directory-root-');
    write(root, 'deferred-prepare.md', '# deferred prepare\n');
    const prepareFinished = deferred();
    const releasePrepare = deferred();
    const { database, dataLifecycle, sourceEvidence, service } = harness();
    const prepareFile = sourceEvidence.prepareFileIngestion.bind(sourceEvidence);
    vi.spyOn(sourceEvidence, 'prepareFileIngestion').mockImplementation(async (command) => {
      const prepared = await prepareFile(command);
      prepareFinished.resolve();
      await releasePrepare.promise;
      return prepared;
    });
    const { binding, grant } = service.authorizeAndBindDirectory({ userId: 'user-1', rootPath: root });
    const requested = service.requestDirectoryScan({ bindingId: binding.bindingId });
    const claim = sourceEvidence.directorySync.claimDue(Date.now(), 1)[0]!;
    const execution = sourceEvidence.directorySync.executeClaim(claim, new AbortController().signal);

    await prepareFinished.promise;
    dataLifecycle.revokeGrant(grant.permissionId);
    releasePrepare.resolve();
    await execution;

    expect(sourceEvidence.directorySync.scanOperation(requested.operationId)).toMatchObject({ state: 'REVOKED', counts: { new: 0 } });
    expect(sourceEvidence.directorySync.directoryEntries(binding.bindingId)).toEqual([]);
    expect(database.get(`SELECT COUNT(*) AS count FROM se_sources`)).toEqual({ count: 0 });
  });

  it('rechecks the frozen grant after the missing-entry root stat before deletion', async () => {
    const root = temporaryDirectory('sapilume-directory-root-');
    write(root, 'deferred-delete.md', '# deferred delete\n');
    const rootStatFinished = deferred();
    const releaseRootStat = deferred();
    let armed = false;
    let armedReads = 0;
    const { dataLifecycle, sourceEvidence, service } = harness({
      rootRead: async (rootPath) => {
        const result = await readDirectoryRootAtCut(rootPath);
        if (armed) {
          armedReads += 1;
          if (armedReads === 2) {
            rootStatFinished.resolve();
            await releaseRootStat.promise;
          }
        }
        return result;
      },
    });
    const { binding, grant } = service.authorizeAndBindDirectory({ userId: 'user-1', rootPath: root });
    service.requestDirectoryScan({ bindingId: binding.bindingId });
    await driveScans(sourceEvidence.directorySync);
    const committed = sourceEvidence.directorySync.directoryEntries(binding.bindingId)[0]!;
    rmSync(join(root, 'deferred-delete.md'));

    armed = true;
    const requested = service.requestDirectoryScan({ bindingId: binding.bindingId });
    const claim = sourceEvidence.directorySync.claimDue(Date.now(), 1)[0]!;
    const execution = sourceEvidence.directorySync.executeClaim(claim, new AbortController().signal);
    await rootStatFinished.promise;
    dataLifecycle.revokeGrant(grant.permissionId);
    releaseRootStat.resolve();
    await execution;

    expect(sourceEvidence.directorySync.scanOperation(requested.operationId)).toMatchObject({ state: 'REVOKED', counts: { missing: 0 } });
    expect(sourceEvidence.inspectSource(committed.sourceId!)).toMatchObject({ source: { lifecycleState: 'ACTIVE' } });
    expect(sourceEvidence.directorySync.directoryEntries(binding.bindingId)[0]).toMatchObject({ lastOutcome: 'NEW_COMMITTED' });
  });

  it('degrades without deleting when the root is swapped mid-scan', async () => {
    const root = temporaryDirectory('sapilume-directory-root-');
    let armedCalls = 0;
    let armed = false;
    const { sourceEvidence, service } = harness({
      eligibilityHook: () => {
        if (!armed) return;
        armedCalls += 1;
        // Armed scan calls: 1 = request freeze; the first missing-phase
        // recheck swaps the root before its deletion commit re-lstats the
        // frozen root identity.
        if (armedCalls === 2) {
          renameSync(binding.rootPath, `${binding.rootPath}-swapped`);
          trackTemporaryDirectory(`${binding.rootPath}-swapped`);
          mkdirSync(binding.rootPath, { recursive: true });
        }
      },
    });
    write(root, 'gone.md', '# gone\n');
    const { binding } = service.authorizeAndBindDirectory({ userId: 'user-1', rootPath: root });
    service.requestDirectoryScan({ bindingId: binding.bindingId });
    await driveScans(sourceEvidence.directorySync);
    const committed = sourceEvidence.directorySync.directoryEntries(binding.bindingId)[0]!;
    rmSync(join(root, 'gone.md'));

    armed = true;
    const second = service.requestDirectoryScan({ bindingId: binding.bindingId });
    await driveScans(sourceEvidence.directorySync);

    expect(sourceEvidence.directorySync.scanOperation(second.operationId)).toMatchObject({
      state: 'COMPLETED_WITH_GAPS',
      lastErrorCode: 'DIRECTORY_ROOT_UNAVAILABLE',
    });
    expect(sourceEvidence.inspectSource(committed.sourceId!)).toMatchObject({
      source: { lifecycleState: 'ACTIVE' },
    });
    expect(sourceEvidence.directorySync.directoryBinding(binding.bindingId)).toMatchObject({ state: 'SUSPENDED' });
  });

  it('marks an entry replaced between enumeration and read as BLOCKING_GAP', async () => {
    const root = temporaryDirectory('sapilume-directory-root-');
    let armedCalls = 0;
    let armed = false;
    const { sourceEvidence, service } = harness({
      eligibilityHook: () => {
        if (!armed) return;
        armedCalls += 1;
        // Armed scan calls: 1 = request freeze; the creation recheck replaces
        // the file (new inode) before its bounded read re-lstats it.
        if (armedCalls === 2) {
          const staging = join(root, '.x.md.tmp');
          writeFileSync(staging, '# swapped mid-scan\n');
          renameSync(staging, join(root, 'x.md'));
        }
      },
    });
    write(root, 'x.md', '# original\n');
    const { binding } = service.authorizeAndBindDirectory({ userId: 'user-1', rootPath: root });
    service.requestDirectoryScan({ bindingId: binding.bindingId });
    await driveScans(sourceEvidence.directorySync);
    const committed = sourceEvidence.directorySync.directoryEntries(binding.bindingId)[0]!;

    write(root, 'x.md', '# changed content\n');
    armed = true;
    const second = service.requestDirectoryScan({ bindingId: binding.bindingId });
    await driveScans(sourceEvidence.directorySync);

    expect(sourceEvidence.directorySync.scanOperation(second.operationId)).toMatchObject({
      state: 'COMPLETED_WITH_GAPS',
      lastErrorCode: 'DIRECTORY_ENTRY_CHANGED_MID_SCAN',
      counts: { new: 0, changed: 0, moved: 0, missing: 0, unsupported: 0, gap: 1 },
    });
    const entry = sourceEvidence.directorySync.directoryEntries(binding.bindingId)[0]!;
    expect(entry.lastOutcome).toBe('BLOCKING_GAP');
    expect(sourceEvidence.inspectSource(committed.sourceId!)?.latestRevision?.revisionSeq).toBe(1);
  });

  it.each([
    ['same-inode overwrite', (path: string) => writeFileSync(path, Buffer.alloc(192 * 1024, 0x62)), true],
    ['same-inode truncate', (path: string) => truncateSync(path, 96 * 1024), true],
    ['same-inode append', (path: string) => appendFileSync(path, Buffer.alloc(64 * 1024, 0x63)), true],
    [
      'path replacement',
      (path: string) => {
        const staging = `${path}.replacement`;
        const previous = `${path}.previous`;
        writeFileSync(staging, Buffer.alloc(192 * 1024, 0x64));
        renameSync(path, previous);
        renameSync(staging, path);
      },
      false,
    ],
  ] as const)('rejects a %s after the first fd read chunk with zero Source revision', async (_mutationName, mutate, preservesInode) => {
    const root = temporaryDirectory('sapilume-directory-root-');
    let armed = false;
    let mutated = false;
    let inodeBeforeMutation: bigint | null = null;
    const { sourceEvidence, service } = harness({
      fileReadPlatform: 'win32',
      fileReadAfterChunk: (absolutePath, chunkIndex) => {
        if (!armed || mutated || chunkIndex !== 0) return;
        mutated = true;
        inodeBeforeMutation = lstatSync(absolutePath, { bigint: true }).ino;
        mutate(absolutePath);
        const inodeAfterMutation = lstatSync(absolutePath, { bigint: true }).ino;
        if (preservesInode) expect(inodeAfterMutation).toBe(inodeBeforeMutation);
        else expect(inodeAfterMutation).not.toBe(inodeBeforeMutation);
      },
    });
    write(root, 'x.md', '# original\n');
    const { binding } = service.authorizeAndBindDirectory({ userId: 'user-1', rootPath: root });
    service.requestDirectoryScan({ bindingId: binding.bindingId });
    await driveScans(sourceEvidence.directorySync);
    const committed = sourceEvidence.directorySync.directoryEntries(binding.bindingId)[0]!;

    write(root, 'x.md', Buffer.alloc(192 * 1024, 0x61));
    armed = true;
    const second = service.requestDirectoryScan({ bindingId: binding.bindingId });
    await driveScans(sourceEvidence.directorySync);

    expect(mutated).toBe(true);
    expect(inodeBeforeMutation).not.toBeNull();
    expect(sourceEvidence.directorySync.scanOperation(second.operationId)).toMatchObject({
      state: 'COMPLETED_WITH_GAPS',
      lastErrorCode: 'DIRECTORY_ENTRY_CHANGED_MID_SCAN',
      counts: { new: 0, changed: 0, moved: 0, missing: 0, unsupported: 0, gap: 1 },
    });
    expect(sourceEvidence.directorySync.directoryEntries(binding.bindingId)[0]).toMatchObject({
      lastOutcome: 'BLOCKING_GAP',
      sourceId: committed.sourceId,
    });
    expect(sourceEvidence.inspectSource(committed.sourceId!)?.latestRevision?.revisionSeq).toBe(1);
  });

  it('never follows an in-tree symlink and never rewrites its identical receipt', async () => {
    const { sourceEvidence, service } = harness();
    const outside = temporaryDirectory('sapilume-directory-outside-');
    write(outside, 'secret.md', '# outside the tree\n');
    const root = temporaryDirectory('sapilume-directory-root-');
    write(root, 'a.md', '# alpha\n');
    symlinkSync(join(outside, 'secret.md'), join(root, 'linked.md'));
    const { binding } = service.authorizeAndBindDirectory({ userId: 'user-1', rootPath: root });
    service.requestDirectoryScan({ bindingId: binding.bindingId });
    await driveScans(sourceEvidence.directorySync);

    let entries = sourceEvidence.directorySync.directoryEntries(binding.bindingId);
    expect(entries.find((entry) => entry.relativePath === 'linked.md')).toMatchObject({
      lastOutcome: 'TERMINAL_UNSUPPORTED',
      sourceId: null,
    });
    expect(entries).toHaveLength(2);
    const linkedReceipt = entries.find((entry) => entry.relativePath === 'linked.md')!;

    const second = service.requestDirectoryScan({ bindingId: binding.bindingId });
    await driveScans(sourceEvidence.directorySync);
    expect(sourceEvidence.directorySync.scanOperation(second.operationId)).toMatchObject({
      state: 'COMPLETED',
      counts: { new: 0, changed: 0, moved: 0, missing: 0, unsupported: 1, gap: 0 },
    });
    entries = sourceEvidence.directorySync.directoryEntries(binding.bindingId);
    expect(entries.find((entry) => entry.relativePath === 'linked.md')).toEqual(linkedReceipt);
    // No out-of-tree content ever entered the owner.
    expect(sourceEvidence.directorySync.directoryEntries(binding.bindingId).some((entry) => entry.relativePath.includes('secret'))).toBe(false);
  });

  it('records the second path of a hardlink pair as TERMINAL_UNSUPPORTED', async () => {
    const { sourceEvidence, service } = harness();
    const root = temporaryDirectory('sapilume-directory-root-');
    write(root, 'h1.md', '# hardlinked\n');
    linkSync(join(root, 'h1.md'), join(root, 'h2.md'));
    const { binding } = service.authorizeAndBindDirectory({ userId: 'user-1', rootPath: root });
    const requested = service.requestDirectoryScan({ bindingId: binding.bindingId });
    await driveScans(sourceEvidence.directorySync);

    expect(sourceEvidence.directorySync.scanOperation(requested.operationId)).toMatchObject({
      state: 'COMPLETED',
      counts: { new: 1, changed: 0, moved: 0, missing: 0, unsupported: 1, gap: 0 },
    });
    const outcomes = sourceEvidence.directorySync.directoryEntries(binding.bindingId).map((entry) => [entry.relativePath, entry.lastOutcome]);
    expect(outcomes).toEqual([
      ['h1.md', 'NEW_COMMITTED'],
      ['h2.md', 'TERMINAL_UNSUPPORTED'],
    ]);
  });

  it('rebinds a revived inode as a new Source after the deletion of the old one', async () => {
    const { sourceEvidence, service } = harness();
    const root = temporaryDirectory('sapilume-directory-root-');
    const stash = temporaryDirectory('sapilume-directory-stash-');
    write(root, 'f.md', '# revived\n');
    linkSync(join(root, 'f.md'), join(stash, 'f.md'));
    const { binding } = service.authorizeAndBindDirectory({ userId: 'user-1', rootPath: root });
    service.requestDirectoryScan({ bindingId: binding.bindingId });
    await driveScans(sourceEvidence.directorySync);
    const first = sourceEvidence.directorySync.directoryEntries(binding.bindingId)[0]!;

    rmSync(join(root, 'f.md'));
    service.requestDirectoryScan({ bindingId: binding.bindingId });
    await driveScans(sourceEvidence.directorySync);
    expect(sourceEvidence.inspectSource(first.sourceId!)).toMatchObject({
      source: { lifecycleState: 'CONTENT_REMOVED' },
    });

    // The same inode comes back; the deletion stands and the file is a new
    // observation with a fresh Source identity.
    renameSync(join(stash, 'f.md'), join(root, 'f.md'));
    const third = service.requestDirectoryScan({ bindingId: binding.bindingId });
    await driveScans(sourceEvidence.directorySync);
    expect(sourceEvidence.directorySync.scanOperation(third.operationId)).toMatchObject({
      state: 'COMPLETED',
      counts: { new: 1, changed: 0, moved: 0, missing: 0, unsupported: 0, gap: 0 },
    });
    const revived = sourceEvidence.directorySync.directoryEntries(binding.bindingId)[0]!;
    expect(revived).toMatchObject({ relativePath: 'f.md', lastOutcome: 'NEW_COMMITTED' });
    expect(revived.sourceId).not.toBe(first.sourceId);
    expect(
      sourceEvidence
        .inspectSource(revived.sourceId!)
        ?.spans.map((span) => span.quote)
        .join(''),
    ).toContain('# revived');
    expect(sourceEvidence.inspectSource(first.sourceId!)).toMatchObject({
      source: { lifecycleState: 'CONTENT_REMOVED' },
    });
  });

  it('retires a binding whose root identity changed and rebinds the same path', async () => {
    const { database, sourceEvidence, service } = harness();
    const root = temporaryDirectory('sapilume-directory-root-');
    write(root, 'r.md', '# retired\n');
    const { binding } = service.authorizeAndBindDirectory({ userId: 'user-1', rootPath: root });
    service.requestDirectoryScan({ bindingId: binding.bindingId });
    await driveScans(sourceEvidence.directorySync);
    const committed = sourceEvidence.directorySync.directoryEntries(binding.bindingId)[0]!;

    // The root is deleted and recreated: a new identity at the same path.
    rmSync(binding.rootPath, { recursive: true, force: true });
    mkdirSync(binding.rootPath, { recursive: true });
    write(binding.rootPath, 'r2.md', '# rebound\n');
    const drifted = service.requestDirectoryScan({ bindingId: binding.bindingId });
    await driveScans(sourceEvidence.directorySync);
    expect(sourceEvidence.directorySync.scanOperation(drifted.operationId)).toMatchObject({
      state: 'COMPLETED_WITH_GAPS',
      lastErrorCode: 'DIRECTORY_ROOT_UNAVAILABLE',
    });
    expect(sourceEvidence.directorySync.directoryBinding(binding.bindingId)).toMatchObject({ state: 'SUSPENDED' });
    expect(() => service.requestDirectoryScan({ bindingId: binding.bindingId })).toThrowError();

    const retired = sourceEvidence.directorySync.retireDirectoryBinding({
      bindingId: binding.bindingId,
    });
    expect(retired.state).toBe('RETIRED');
    expect(sourceEvidence.inspectSource(committed.sourceId!)).toMatchObject({
      source: { lifecycleState: 'CONTENT_REMOVED' },
    });
    expect(database.get(`SELECT target_key FROM dl_deletion_tombstones WHERE target_key = ?`, committed.sourceId!)).toEqual({ target_key: committed.sourceId });
    // Retire is idempotent.
    expect(sourceEvidence.directorySync.retireDirectoryBinding({ bindingId: binding.bindingId }).state).toBe('RETIRED');

    const rebound = service.authorizeAndBindDirectory({ userId: 'user-1', rootPath: root });
    expect(rebound.binding.bindingId).not.toBe(binding.bindingId);
    expect(rebound.binding.state).toBe('ACTIVE');
    const requested = service.requestDirectoryScan({ bindingId: rebound.binding.bindingId });
    await driveScans(sourceEvidence.directorySync);
    expect(sourceEvidence.directorySync.scanOperation(requested.operationId)).toMatchObject({
      state: 'COMPLETED',
      counts: { new: 1, changed: 0, moved: 0, missing: 0, unsupported: 0, gap: 0 },
    });
    expect(sourceEvidence.directorySync.directoryEntries(rebound.binding.bindingId)[0]).toMatchObject({
      relativePath: 'r2.md',
      lastOutcome: 'NEW_COMMITTED',
    });
  });

  it('stores one NFC receipt for an NFD-named file and stays stable across scans', async () => {
    const { sourceEvidence, service } = harness();
    const root = temporaryDirectory('sapilume-directory-root-');
    write(root, 'café.md'.normalize('NFD'), '# café\n');
    const { binding } = service.authorizeAndBindDirectory({ userId: 'user-1', rootPath: root });
    service.requestDirectoryScan({ bindingId: binding.bindingId });
    await driveScans(sourceEvidence.directorySync);

    const entries = sourceEvidence.directorySync.directoryEntries(binding.bindingId);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      relativePath: 'café.md'.normalize('NFC'),
      lastOutcome: 'NEW_COMMITTED',
    });
    expect(
      sourceEvidence
        .inspectSource(entries[0]!.sourceId!)
        ?.spans.map((span) => span.quote)
        .join(''),
    ).toContain('# café');

    const second = service.requestDirectoryScan({ bindingId: binding.bindingId });
    await driveScans(sourceEvidence.directorySync);
    expect(sourceEvidence.directorySync.scanOperation(second.operationId)).toMatchObject({
      state: 'COMPLETED',
      counts: { new: 0, changed: 0, moved: 0, missing: 0, unsupported: 0, gap: 0 },
    });
    expect(sourceEvidence.directorySync.directoryEntries(binding.bindingId)).toEqual(entries);
  });

  it('turns an office parser timeout into one BLOCKING_GAP entry, not a failed scan', async () => {
    const officeParser: OfficeParsePort = {
      parse: () => Promise.reject(new SourceFileParseTimeout()),
    };
    const { sourceEvidence, service } = harness({ officeParser });
    const root = temporaryDirectory('sapilume-directory-root-');
    write(root, 'ok.md', '# fine\n');
    write(root, 'slow.pdf', Buffer.from('%PDF-1.4 synthetic'));
    const { binding } = service.authorizeAndBindDirectory({ userId: 'user-1', rootPath: root });
    const requested = service.requestDirectoryScan({ bindingId: binding.bindingId });
    await driveScans(sourceEvidence.directorySync);

    expect(sourceEvidence.directorySync.scanOperation(requested.operationId)).toMatchObject({
      state: 'COMPLETED_WITH_GAPS',
      lastErrorCode: 'SOURCE_FILE_PARSE_TIMEOUT',
      counts: { new: 1, changed: 0, moved: 0, missing: 0, unsupported: 0, gap: 1 },
    });
    const entries = sourceEvidence.directorySync.directoryEntries(binding.bindingId);
    expect(entries.find((entry) => entry.relativePath === 'slow.pdf')).toMatchObject({
      lastOutcome: 'BLOCKING_GAP',
      sourceId: null,
    });
    expect(entries.find((entry) => entry.relativePath === 'ok.md')).toMatchObject({ lastOutcome: 'NEW_COMMITTED' });
  });

  it('fences the whole scan when the frozen parser fingerprint drifted', async () => {
    const { database, sourceEvidence, service } = harness();
    const root = temporaryDirectory('sapilume-directory-root-');
    write(root, 'a.md', '# alpha\n');
    const { binding } = service.authorizeAndBindDirectory({ userId: 'user-1', rootPath: root });
    const requested = service.requestDirectoryScan({ bindingId: binding.bindingId });
    database.run(
      `UPDATE se_directory_scan_operations SET parser_fingerprint = 'tampered'
       WHERE operation_id = ?`,
      requested.operationId,
    );
    await driveScans(sourceEvidence.directorySync);

    expect(sourceEvidence.directorySync.scanOperation(requested.operationId)).toMatchObject({
      state: 'COMPLETED_WITH_GAPS',
      lastErrorCode: 'DIRECTORY_PARSER_FINGERPRINT_DRIFT',
      counts: { new: 0, changed: 0, moved: 0, missing: 0, unsupported: 0, gap: 1 },
    });
    expect(sourceEvidence.directorySync.directoryEntries(binding.bindingId)).toEqual([]);
    expect(sourceEvidence.directorySync.directoryBinding(binding.bindingId)).toMatchObject({ state: 'ACTIVE' });
  });

  it('does not rewrite or recount an already-settled MISSING receipt', async () => {
    const { sourceEvidence, service } = harness();
    const root = temporaryDirectory('sapilume-directory-root-');
    write(root, 'gone.md', '# gone\n');
    const { binding } = service.authorizeAndBindDirectory({ userId: 'user-1', rootPath: root });
    service.requestDirectoryScan({ bindingId: binding.bindingId });
    await driveScans(sourceEvidence.directorySync);
    rmSync(join(root, 'gone.md'));
    service.requestDirectoryScan({ bindingId: binding.bindingId });
    await driveScans(sourceEvidence.directorySync);
    const settled = sourceEvidence.directorySync.directoryEntries(binding.bindingId)[0]!;
    expect(settled.lastOutcome).toBe('MISSING_OBSERVED');

    const third = service.requestDirectoryScan({ bindingId: binding.bindingId });
    await driveScans(sourceEvidence.directorySync);
    expect(sourceEvidence.directorySync.scanOperation(third.operationId)).toMatchObject({
      state: 'COMPLETED',
      counts: { new: 0, changed: 0, moved: 0, missing: 0, unsupported: 0, gap: 0 },
    });
    expect(sourceEvidence.directorySync.directoryEntries(binding.bindingId)[0]).toEqual(settled);
  });

  it('commits a rename with changed content as CHANGED on the same Source', async () => {
    const { sourceEvidence, service } = harness();
    const root = temporaryDirectory('sapilume-directory-root-');
    write(root, 'c.md', '# carried\n');
    const { binding } = service.authorizeAndBindDirectory({ userId: 'user-1', rootPath: root });
    service.requestDirectoryScan({ bindingId: binding.bindingId });
    await driveScans(sourceEvidence.directorySync);
    const committed = sourceEvidence.directorySync.directoryEntries(binding.bindingId)[0]!;

    mkdirSync(join(root, 'sub'), { recursive: true });
    renameSync(join(root, 'c.md'), join(root, 'sub', 'c.md'));
    await new Promise((resolve) => setTimeout(resolve, 5));
    write(root, 'sub/c.md', '# carried and changed\n');
    const second = service.requestDirectoryScan({ bindingId: binding.bindingId });
    await driveScans(sourceEvidence.directorySync);

    expect(sourceEvidence.directorySync.scanOperation(second.operationId)).toMatchObject({
      state: 'COMPLETED',
      counts: { new: 0, changed: 1, moved: 0, missing: 0, unsupported: 0, gap: 0 },
    });
    const entries = sourceEvidence.directorySync.directoryEntries(binding.bindingId);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      relativePath: 'sub/c.md',
      lastOutcome: 'CHANGED_COMMITTED',
      sourceId: committed.sourceId,
    });
    expect(sourceEvidence.inspectSource(committed.sourceId!)?.latestRevision?.revisionSeq).toBe(2);
    expect(sourceEvidence.sourceOrganization(committed.sourceId!)?.observedPathHint).toBeNull();
  });

  it('counts entries and active Sources through aggregate SQL, not row scans', async () => {
    const root = temporaryDirectory('sapilume-directory-root-');
    write(root, 'keep.md', '# keep\n');
    write(root, 'skip.exe', 'MZ synthetic');
    write(root, 'gone.md', '# gone\n');
    const { sourceEvidence, service, entryRowScans } = harness({ countEntryRowScans: true });
    const { binding } = service.authorizeAndBindDirectory({ userId: 'user-1', rootPath: root });

    expect(sourceEvidence.directorySync.directoryEntryCount(binding.bindingId)).toBe(0);
    expect(sourceEvidence.directorySync.directoryActiveSourceCount(binding.bindingId)).toBe(0);

    // sourceId-less rows count as entries but never as active Sources.
    service.requestDirectoryScan({ bindingId: binding.bindingId });
    await driveScans(sourceEvidence.directorySync);
    const scansBeforeReads = entryRowScans();
    expect(sourceEvidence.directorySync.directoryEntryCount(binding.bindingId)).toBe(3);
    expect(sourceEvidence.directorySync.directoryActiveSourceCount(binding.bindingId)).toBe(2);
    expect(
      sourceEvidence.directorySync.directoryEntriesPage({
        bindingId: binding.bindingId,
        scanGeneration: sourceEvidence.directorySync.directoryBinding(binding.bindingId)!.scanGeneration,
        after: null,
        limit: 2,
      }).entries,
    ).toHaveLength(2);
    expect(sourceEvidence.directorySync.directoryBindingsPage({ userId: 'user-1', after: null }).bindings).toHaveLength(1);
    expect(entryRowScans()).toBe(scansBeforeReads);

    // A deleted Source leaves the ACTIVE denominator through the aggregate too.
    rmSync(join(root, 'gone.md'));
    service.requestDirectoryScan({ bindingId: binding.bindingId });
    await driveScans(sourceEvidence.directorySync);
    const scansBeforeFinal = entryRowScans();
    expect(sourceEvidence.directorySync.directoryActiveSourceCount(binding.bindingId)).toBe(1);
    expect(entryRowScans()).toBe(scansBeforeFinal);
    // Cross-binding isolation: another binding's entries never leak into the count.
    expect(sourceEvidence.directorySync.directoryActiveSourceCount('binding-other')).toBe(0);
    expect(sourceEvidence.directorySync.directoryEntryCount('binding-other')).toBe(0);
  });

  it('reconciles a small live tree against large inactive history with bounded joined pages and no per-row Source reads', async () => {
    const root = temporaryDirectory('sapilume-directory-root-');
    write(root, 'keep.md', '# keep\n');
    const { database, sourceEvidence, service, reconcilePageReads, sourceIdentityReads } = harness({ countReconcileReads: true });
    const { binding } = service.authorizeAndBindDirectory({ userId: 'user-1', rootPath: root });
    database.transaction(() => {
      for (let index = 0; index < 1_000; index += 1) {
        const suffix = String(index).padStart(4, '0');
        const sourceId = `inactive-source-${suffix}`;
        database.run(
          `INSERT INTO se_sources (
             source_id, user_id, source_kind, stable_origin_key, source_generation,
             lifecycle_state, created_at_ms
           ) VALUES (?, 'user-1', 'FILE', ?, 1, 'CONTENT_REMOVED', 1)`,
          sourceId,
          Buffer.from(`inactive-origin-${suffix}`),
        );
        database.run(
          `INSERT INTO se_directory_entries (
             binding_id, relative_path, identity_quality, entry_dev, entry_ino,
             byte_length, mtime_ns, content_sha256, source_id, last_outcome,
             last_scan_generation, updated_at_ms
           ) VALUES (?, ?, 'STABLE', '1', ?, 1, '1', NULL, ?, 'MISSING_OBSERVED', 0, 1)`,
          binding.bindingId,
          `history/${suffix}.md`,
          suffix,
          sourceId,
        );
      }
    });

    service.requestDirectoryScan({ bindingId: binding.bindingId });
    await driveScans(sourceEvidence.directorySync);

    expect(reconcilePageReads()).toBe(4);
    expect(sourceIdentityReads()).toBeLessThanOrEqual(2);
    expect(sourceEvidence.directorySync.latestScanOperation(binding.bindingId)).toMatchObject({
      state: 'COMPLETED',
      counts: { new: 1, changed: 0, moved: 0, missing: 0, unsupported: 0, gap: 0 },
    });
    expect(sourceEvidence.directorySync.directoryEntryCount(binding.bindingId)).toBe(1_001);
  });

  it('honors cancellation after one bounded history page without mutating its rows', async () => {
    const root = temporaryDirectory('sapilume-directory-root-');
    const controller = new AbortController();
    const { database, sourceEvidence, service, reconcilePageReads } = harness({
      countReconcileReads: true,
      reconcilePageHook: () => controller.abort(),
    });
    const { binding } = service.authorizeAndBindDirectory({ userId: 'user-1', rootPath: root });
    database.transaction(() => {
      for (let index = 0; index < 600; index += 1) {
        database.run(
          `INSERT INTO se_directory_entries (
             binding_id, relative_path, identity_quality, entry_dev, entry_ino,
             byte_length, mtime_ns, content_sha256, source_id, last_outcome,
             last_scan_generation, updated_at_ms
           ) VALUES (?, ?, 'UNAVAILABLE', NULL, NULL, NULL, NULL, NULL, NULL,
             'TERMINAL_UNSUPPORTED', 0, 1)`,
          binding.bindingId,
          `stale/${String(index).padStart(4, '0')}.exe`,
        );
      }
    });
    service.requestDirectoryScan({ bindingId: binding.bindingId });
    const claim = sourceEvidence.directorySync.claimDue(Date.now(), 1)[0]!;

    await expect(sourceEvidence.directorySync.executeClaim(claim, controller.signal)).rejects.toMatchObject({ name: 'AbortError' });
    expect(reconcilePageReads()).toBe(1);
    expect(sourceEvidence.directorySync.directoryEntryCount(binding.bindingId)).toBe(600);
  });

  it('pages ACTIVE bindings first and traverses 500 retired rows without omissions or duplicates', () => {
    const { database, sourceEvidence } = harness();
    for (let index = 0; index < 500; index += 1) {
      database.run(
        `INSERT INTO se_directory_bindings (
           binding_id, user_id, root_path, root_dev, root_ino, state,
           scan_generation, created_at_ms, updated_at_ms
         ) VALUES (?, 'user-1', ?, NULL, NULL, 'RETIRED', 0, ?, ?)`,
        `binding-${String(index).padStart(3, '0')}`,
        `/seed/${index}`,
        index + 1,
        index + 1,
      );
    }
    database.run(
      `INSERT INTO se_directory_bindings (
         binding_id, user_id, root_path, root_dev, root_ino, state,
         scan_generation, created_at_ms, updated_at_ms
       ) VALUES ('binding-active', 'user-1', '/seed/active', NULL, NULL, 'ACTIVE', 0, 1000, 1000)`,
    );

    const bindings = [];
    let cursor = null;
    for (let pageCount = 0; pageCount < 6; pageCount += 1) {
      const page = sourceEvidence.directorySync.directoryBindingsPage({ userId: 'user-1', after: cursor });
      bindings.push(...page.bindings);
      cursor = page.nextCursor;
      if (cursor === null) break;
    }
    expect(cursor).toBeNull();
    expect(bindings).toHaveLength(501);
    expect(new Set(bindings.map((binding) => binding.bindingId))).toHaveLength(501);
    expect(bindings[0]).toMatchObject({ bindingId: 'binding-active', state: 'ACTIVE' });
    expect(bindings[1]).toMatchObject({ bindingId: 'binding-000', state: 'RETIRED' });
    expect(bindings.at(-1)).toMatchObject({ bindingId: 'binding-499', state: 'RETIRED' });
  });
});
