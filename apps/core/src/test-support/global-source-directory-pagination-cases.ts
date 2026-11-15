import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { driveScans, harness, temporaryDirectory, write } from './source-directory-test-harness.js';

describe('global SourceEvidence directory pagination', () => {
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

  it.each(['READ', 'CLEANUP'] as const)('lets queued cancellation stop the %s phase between bounded pages', async (phase) => {
    const root = temporaryDirectory('sapilume-directory-root-');
    const controller = new AbortController();
    let cancellation: NodeJS.Immediate | undefined;
    let armed = false;
    const { database, sourceEvidence, service, reconcilePageReads } = harness({
      countReconcileReads: true,
      reconcilePageHook: (page) => {
        if (phase === 'READ' && page === 1) cancellation = setImmediate(() => controller.abort());
      },
      eligibilityHook: () => {
        if (phase !== 'CLEANUP' || !armed || cancellation !== undefined) return;
        const row = database.get<{ count: number }>('SELECT COUNT(*) AS count FROM se_directory_entries')!;
        if (row.count < 600) cancellation = setImmediate(() => controller.abort());
      },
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
    armed = true;
    try {
      await expect(sourceEvidence.directorySync.executeClaim(claim, controller.signal)).rejects.toMatchObject({ name: 'AbortError' });
      expect(reconcilePageReads()).toBe(phase === 'READ' ? 1 : 3);
      // Reads preserve every receipt; admitted cleanup settles only its first
      // page before yielding to queued cancellation.
      expect(sourceEvidence.directorySync.directoryEntryCount(binding.bindingId)).toBe(phase === 'READ' ? 600 : 344);
      expect(database.get('SELECT COUNT(*) AS count FROM se_sources')).toEqual({ count: 0 });
    } finally {
      if (cancellation !== undefined) clearImmediate(cancellation);
    }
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
