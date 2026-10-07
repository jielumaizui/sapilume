import { execFileSync } from 'node:child_process';
import { linkSync, mkdirSync, renameSync, rmSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { readDirectoryFileAtCut } from '../modules/source-evidence/source-directory-scan-fs.js';
import { sourceDigest } from '../modules/source-evidence/source-evidence-values.js';
import { driveScans, harness, temporaryDirectory, trackTemporaryDirectory, write } from './source-directory-test-harness.js';

export function registerDirectoryIdentityCases(enumerationBoundary: { afterIo: ((kind: 'read' | 'stat', path: string) => void) | null }): void {
  it.skipIf(process.platform !== 'win32')('does not alias an unpaired Windows filename onto a valid Unicode receipt key', async () => {
    const root = temporaryDirectory('sapilume-directory-unicode-cut-');
    const validName = 'name-\ufffd.md';
    write(root, validName, 'VALID');
    const fixturePath = "[IO.Path]::Combine($env:SAPILUME_TEST_DIRECTORY, ('name-' + [char]0xD800 + '.md'))";
    const fixture = (command: string) =>
      execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command], {
        env: { ...process.env, SAPILUME_TEST_DIRECTORY: root },
        timeout: 30_000,
      });
    fixture(`[IO.File]::WriteAllText((${fixturePath}), 'INVALID')`);
    try {
      const { database, sourceEvidence, service } = harness();
      const { binding } = service.authorizeAndBindDirectory({ userId: 'user-1', rootPath: root });
      const request = service.requestDirectoryScan({ bindingId: binding.bindingId });
      await driveScans(sourceEvidence.directorySync);
      expect(sourceEvidence.directorySync.scanOperation(request.operationId)).toMatchObject({
        state: 'COMPLETED_WITH_GAPS',
        counts: { new: 1, missing: 0, gap: 1 },
      });
      expect(database.get('SELECT COUNT(*) AS count FROM se_sources')).toEqual({ count: 1 });
      expect(sourceEvidence.directorySync.directoryEntries(binding.bindingId)).toContainEqual(
        expect.objectContaining({
          relativePath: validName,
          lastOutcome: 'NEW_COMMITTED',
          contentSha256: sourceDigest(Buffer.from('VALID')),
        }),
      );
    } finally {
      fixture(`[IO.File]::Delete((${fixturePath}))`);
    }
  });

  it('keeps a missing Source when its enumerated ancestor changes during another file preparation', async () => {
    const root = temporaryDirectory('sapilume-missing-ancestor-cut-');
    const nested = join(root, 'nested');
    write(nested, 'retained.md', 'ORIGINAL');
    const { sourceEvidence, service } = harness();
    const { binding } = service.authorizeAndBindDirectory({ userId: 'user-1', rootPath: root });
    service.requestDirectoryScan({ bindingId: binding.bindingId });
    await driveScans(sourceEvidence.directorySync);
    const prior = sourceEvidence.directorySync.directoryEntries(binding.bindingId)[0]!;
    rmSync(join(nested, 'retained.md'));
    write(root, 'new.md', 'NEW');
    const original = trackTemporaryDirectory(`${nested}-original`);
    const prepare = sourceEvidence.prepareFileIngestion.bind(sourceEvidence);
    let swapped = false;
    sourceEvidence.prepareFileIngestion = async (input) => {
      const result = await prepare(input);
      renameSync(nested, original);
      mkdirSync(nested);
      swapped = true;
      return result;
    };
    try {
      const request = service.requestDirectoryScan({ bindingId: binding.bindingId });
      await driveScans(sourceEvidence.directorySync);
      expect(swapped).toBe(true);
      expect(sourceEvidence.directorySync.scanOperation(request.operationId)).toMatchObject({
        state: 'COMPLETED_WITH_GAPS',
        counts: { new: 1, missing: 0 },
      });
      expect(sourceEvidence.inspectSource(prior.sourceId!)).toMatchObject({ source: { lifecycleState: 'ACTIVE' } });
    } finally {
      sourceEvidence.prepareFileIngestion = prepare;
    }
  });

  it('does not publish a move through a replaced ancestor even when the file inode is unchanged', async () => {
    const root = temporaryDirectory('sapilume-moved-ancestor-cut-');
    const nested = join(root, 'nested');
    write(nested, 'before.md', 'ORIGINAL');
    const { sourceEvidence, service } = harness();
    const { binding } = service.authorizeAndBindDirectory({ userId: 'user-1', rootPath: root });
    service.requestDirectoryScan({ bindingId: binding.bindingId });
    await driveScans(sourceEvidence.directorySync);
    const prior = sourceEvidence.directorySync.directoryEntries(binding.bindingId)[0]!;
    renameSync(join(nested, 'before.md'), join(nested, 'after.md'));
    const original = trackTemporaryDirectory(`${nested}-original`);
    let swapped = false;
    enumerationBoundary.afterIo = (kind, path) => {
      if (swapped || kind !== 'stat' || path !== join(nested, 'after.md')) return;
      renameSync(nested, original);
      mkdirSync(nested);
      linkSync(join(original, 'after.md'), join(nested, 'after.md'));
      swapped = true;
    };
    try {
      const request = service.requestDirectoryScan({ bindingId: binding.bindingId });
      await driveScans(sourceEvidence.directorySync);
      expect(swapped).toBe(true);
      expect(sourceEvidence.directorySync.scanOperation(request.operationId)).toMatchObject({
        state: 'COMPLETED_WITH_GAPS',
        counts: { new: 0, changed: 0, moved: 0, missing: 0 },
      });
      expect(sourceEvidence.inspectSource(prior.sourceId!)).toMatchObject({ source: { lifecycleState: 'ACTIVE' } });
      expect(sourceEvidence.directorySync.directoryEntries(binding.bindingId)).toContainEqual(
        expect.objectContaining({
          sourceId: prior.sourceId,
          relativePath: 'nested/before.md',
        }),
      );
    } finally {
      enumerationBoundary.afterIo = null;
    }
  });

  it.each(
    (['root', 'ancestor'] as const).flatMap((location) =>
      (['directory', 'link'] as const).flatMap((replacement) =>
        (['after-directory-stat', 'before-file-open', 'after-read', 'after-prepare'] as const).map((phase) => ({ location, replacement, phase })),
      ),
    ),
  )('rejects a replaced $location by $replacement at $phase before accepting any Source', async ({ location, replacement, phase }) => {
    const root = temporaryDirectory('sapilume-root-cut-');
    const directory = location === 'root' ? root : join(root, 'nested');
    write(directory, 'new.md', 'ORIGINAL_CONTENT');
    const original = trackTemporaryDirectory(`${directory}-original`);
    let swapped = false;
    const swap = () => {
      if (swapped) return;
      swapped = true;
      renameSync(directory, original);
      const target = replacement === 'directory' ? directory : temporaryDirectory('sapilume-replacement-cut-');
      if (replacement === 'directory') mkdirSync(target);
      // Holding the original file inode still cannot authorize a different parent.
      if (phase === 'after-directory-stat') write(target, 'new.md', 'REPLACEMENT_CONTENT');
      else linkSync(join(original, 'new.md'), join(target, 'new.md'));
      if (replacement === 'link') symlinkSync(target, directory, process.platform === 'win32' ? 'junction' : 'dir');
    };
    const { database, sourceEvidence, service } = harness({
      ...(phase === 'before-file-open'
        ? {
            fileRead: async (input: Parameters<typeof readDirectoryFileAtCut>[0]) => {
              swap();
              return readDirectoryFileAtCut(input);
            },
          }
        : {}),
      ...(phase === 'after-read' ? { fileReadAfterChunk: () => swap() } : {}),
    });
    const { binding } = service.authorizeAndBindDirectory({ userId: 'user-1', rootPath: root });
    let listed = false;
    if (phase === 'after-directory-stat')
      enumerationBoundary.afterIo = (kind, path) => {
        if (path !== directory) return;
        if (kind === 'read') listed = true;
        else if (listed) swap();
      };
    const prepare = sourceEvidence.prepareFileIngestion.bind(sourceEvidence);
    if (phase === 'after-prepare')
      sourceEvidence.prepareFileIngestion = async (input) => {
        const result = await prepare(input);
        swap();
        return result;
      };
    try {
      const request = service.requestDirectoryScan({ bindingId: binding.bindingId });
      await driveScans(sourceEvidence.directorySync);
      expect(swapped).toBe(true);
      expect(sourceEvidence.directorySync.scanOperation(request.operationId)).toMatchObject({
        state: 'COMPLETED_WITH_GAPS',
        counts: { new: 0, changed: 0, moved: 0, missing: 0 },
      });
      expect(sourceEvidence.directorySync.scanOperation(request.operationId)?.counts.gap).toBeGreaterThan(0);
      for (const table of ['se_sources', 'se_source_revisions', 'se_evidence', 'se_evidence_spans', 'se_import_receipts', 'dl_deletion_tombstones']) {
        expect(database.get(`SELECT COUNT(*) AS count FROM ${table}`)).toEqual({ count: 0 });
      }
    } finally {
      enumerationBoundary.afterIo = null;
      sourceEvidence.prepareFileIngestion = prepare;
    }
  });

  it('preserves a prior Source when an empty replacement is restored after listing', async () => {
    const root = temporaryDirectory('sapilume-transient-directory-cut-');
    const directory = join(root, 'nested');
    const original = trackTemporaryDirectory(`${directory}-original`);
    write(directory, 'retained.md', 'ORIGINAL_CONTENT');
    const { database, sourceEvidence, service } = harness();
    const { binding } = service.authorizeAndBindDirectory({ userId: 'user-1', rootPath: root });
    service.requestDirectoryScan({ bindingId: binding.bindingId });
    await driveScans(sourceEvidence.directorySync);
    const prior = sourceEvidence.directorySync.directoryEntries(binding.bindingId)[0]!;
    const tables = ['se_sources', 'se_source_revisions', 'se_evidence', 'se_evidence_spans', 'se_import_receipts', 'dl_deletion_tombstones'];
    const snapshot = () => tables.map((table) => database.all(`SELECT * FROM ${table} ORDER BY rowid`));
    const before = snapshot();
    let swapped = false;
    let restored = false;
    const restore = () => {
      if (!swapped || restored) return;
      rmSync(directory, { recursive: true, force: true });
      renameSync(original, directory);
      restored = true;
    };
    enumerationBoundary.afterIo = (kind, path) => {
      if (path !== directory) return;
      if (!swapped && kind === 'stat') {
        renameSync(directory, original);
        mkdirSync(directory);
        swapped = true;
      } else if (swapped && kind === 'read') restore();
    };
    try {
      const request = service.requestDirectoryScan({ bindingId: binding.bindingId });
      await driveScans(sourceEvidence.directorySync);
      expect(swapped).toBe(true);
      expect(sourceEvidence.directorySync.scanOperation(request.operationId)).toMatchObject({
        state: 'COMPLETED_WITH_GAPS',
        counts: { new: 0, changed: 0, moved: 0, missing: 0 },
      });
      expect(sourceEvidence.inspectSource(prior.sourceId!)).toMatchObject({ source: { lifecycleState: 'ACTIVE' } });
      expect(snapshot()).toEqual(before);
    } finally {
      enumerationBoundary.afterIo = null;
      restore();
    }
  });
}
