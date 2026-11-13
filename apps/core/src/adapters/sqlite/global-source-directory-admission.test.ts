import { createHash } from 'node:crypto';
import { renameSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { DirectoryEntryRecord } from '../../modules/source-evidence/source-directory-contract.js';
import { readDirectoryFileAtCut } from '../../modules/source-evidence/source-directory-scan-fs.js';
import * as sourceValues from '../../modules/source-evidence/source-evidence-values.js';
import { ReadModelStore } from '../../support/read-models/read-model-store.js';
import { driveScans, harness, temporaryDirectory, write } from '../../test-support/source-directory-test-harness.js';
import { SqliteSourceEvidenceRepository } from './source-evidence-repository.js';

const maxBytes = 1024 * 1024;

it.each([
  { label: 'single paragraph', raw: 'whole file fingerprint', spans: ['whole file fingerprint'] },
  { label: 'BOM', raw: '\uFEFFnormalized paragraph', spans: ['normalized paragraph'] },
  { label: 'separate paragraphs', raw: 'first paragraph\n\nsecond paragraph', spans: ['first paragraph', 'second paragraph'] },
])('hashes each distinct full byte range once and preserves directory and quote receipts for $label', async ({ raw, spans }) => {
  const { database, sourceEvidence, service } = harness();
  const root = temporaryDirectory('sapilume-directory-digest-');
  write(root, 'digest.md', raw);
  const { binding } = service.authorizeAndBindDirectory({ userId: 'user-1', rootPath: root });
  service.requestDirectoryScan({ bindingId: binding.bindingId });
  const digests = vi.spyOn(sourceValues, 'sourceDigest');
  try {
    await driveScans(sourceEvidence.directorySync);
    const data = Buffer.from(raw);
    const canonical = raw.startsWith('\uFEFF') ? raw.slice(1) : raw;
    for (const text of new Set([raw, canonical, ...spans])) {
      const bytes = Buffer.from(text);
      expect(digests.mock.calls.filter(([hashed]) => hashed.equals(bytes))).toHaveLength(1);
    }
    const hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
    expect(sourceEvidence.directorySync.directoryEntries(binding.bindingId)).toMatchObject([{ contentSha256: hash(data) }]);
    expect(database.all('SELECT quote_sha256 AS digest FROM se_evidence_spans ORDER BY start_utf8_byte')).toEqual(
      spans.map((text) => ({ digest: hash(Buffer.from(text)) })),
    );
  } finally {
    digests.mockRestore();
  }
});

it('rejects oversized retired and fresh files before the real directory reader allocates their bodies', async () => {
  const reads: string[] = [];
  const bodyLengths: number[] = [];
  const { database, sourceEvidence, service } = harness({
    fileRead: async (input) => {
      reads.push(input.leaf);
      const result = await readDirectoryFileAtCut(input);
      if (result.kind === 'STABLE') bodyLengths.push(result.bytes.byteLength);
      return result;
    },
  });
  sourceEvidence.configureFileMaxSizeMiB(1, 0);
  const root = temporaryDirectory('sapilume-directory-admission-');
  write(root, 'old.md', 'synthetic original');
  const { binding } = service.authorizeAndBindDirectory({ userId: 'user-1', rootPath: root });
  const scan = async (): Promise<void> => {
    const requested = service.requestDirectoryScan({ bindingId: binding.bindingId });
    await driveScans(sourceEvidence.directorySync);
    expect(sourceEvidence.directorySync.scanOperation(requested.operationId)?.state).toBe('COMPLETED');
  };
  await scan();
  const old = sourceEvidence.directorySync.directoryEntries(binding.bindingId)[0]!;
  rmSync(join(root, 'old.md'));
  await scan();
  expect(sourceEvidence.inspectSource(old.sourceId!)).toMatchObject({ source: { lifecycleState: 'CONTENT_REMOVED' } });
  const before = database.get('SELECT (SELECT COUNT(*) FROM se_sources) AS sources, (SELECT COUNT(*) FROM se_source_revisions) AS revisions');
  const oversized = Buffer.alloc(1024 * 1024 + 1, 0x61);
  write(root, 'old.md', oversized);
  write(root, 'fresh.md', oversized);
  reads.length = 0;
  bodyLengths.length = 0;
  await scan();
  expect(bodyLengths).toEqual([]);
  expect(reads).toEqual([]);
  expect(database.get('SELECT (SELECT COUNT(*) FROM se_sources) AS sources, (SELECT COUNT(*) FROM se_source_revisions) AS revisions')).toEqual(before);
  expect(sourceEvidence.inspectSource(old.sourceId!)).toMatchObject({ source: { lifecycleState: 'CONTENT_REMOVED' } });
  expect(sourceEvidence.directorySync.directoryEntries(binding.bindingId).map((entry) => [entry.relativePath, entry.lastOutcome, entry.sourceId])).toEqual([
    ['fresh.md', 'TERMINAL_UNSUPPORTED', null],
    ['old.md', 'TERMINAL_UNSUPPORTED', old.sourceId],
  ]);
});

describe.each(['fresh', 'active', 'inactive'] as const)('%s directory admission', (state) => {
  describe.each(['md', 'exe'] as const)('%s format', (extension) => {
    it.each([maxBytes - 1, maxBytes, maxBytes + 1])('preserves the size boundary at %i bytes', async (size) => {
      const reads: number[] = [];
      const { database, sourceEvidence, service } = harness({
        fileRead: async (input) => {
          expect(input.maxBytes).toBe(maxBytes);
          reads.push(input.byteLength);
          return readDirectoryFileAtCut(input);
        },
      });
      sourceEvidence.configureFileMaxSizeMiB(1, 0);
      const root = temporaryDirectory('sapilume-directory-matrix-');
      const { binding } = service.authorizeAndBindDirectory({ userId: 'user-1', rootPath: root });
      const scan = async () => {
        const requested = service.requestDirectoryScan({ bindingId: binding.bindingId });
        await driveScans(sourceEvidence.directorySync);
        const operation = sourceEvidence.directorySync.scanOperation(requested.operationId)!;
        expect(operation.state).toBe('COMPLETED');
        return operation;
      };
      let prior: DirectoryEntryRecord | undefined;
      if (state !== 'fresh') {
        write(root, 'entry.md', 'synthetic original');
        await scan();
        if (state === 'inactive') {
          rmSync(join(root, 'entry.md'));
          await scan();
        }
        prior = sourceEvidence.directorySync.directoryEntries(binding.bindingId)[0]!;
        if (extension === 'exe') {
          // Defensive legacy receipt fixture: the current catalog cannot create an
          // ACTIVE .exe Source. A real rename is covered separately below.
          const repository = new SqliteSourceEvidenceRepository(database, new ReadModelStore(database));
          repository.upsertDirectoryEntry({ ...prior, relativePath: 'entry.exe' });
          repository.deleteDirectoryEntry(binding.bindingId, 'entry.md');
          if (state === 'active') renameSync(join(root, 'entry.md'), join(root, 'entry.exe'));
        }
      }
      const oldView = prior?.sourceId == null ? null : sourceEvidence.inspectSource(prior.sourceId);
      const tombstones = database.all('SELECT * FROM dl_deletion_tombstones ORDER BY tombstone_id');
      const counts = database.get('SELECT (SELECT COUNT(*) FROM se_sources) AS sources, (SELECT COUNT(*) FROM se_source_revisions) AS revisions');
      write(root, `entry.${extension}`, Buffer.alloc(size, 0x61));
      reads.length = 0;
      const operation = await scan();
      const entry = sourceEvidence.directorySync.directoryEntries(binding.bindingId)[0]!;
      const allowed = extension === 'md' && size <= maxBytes;
      expect(reads).toEqual(allowed ? [size] : []);
      expect(database.all('SELECT * FROM dl_deletion_tombstones ORDER BY tombstone_id')).toEqual(tombstones);
      if (allowed) {
        expect(entry.lastOutcome).toBe(state === 'active' ? 'CHANGED_COMMITTED' : 'NEW_COMMITTED');
        expect(operation.counts).toMatchObject({ new: state === 'active' ? 0 : 1, changed: state === 'active' ? 1 : 0, unsupported: 0, gap: 0 });
        if (state === 'active') {
          expect(entry.sourceId).toBe(prior!.sourceId);
          expect(sourceEvidence.inspectSource(entry.sourceId!)?.latestRevision?.revisionSeq).toBe(2);
        } else {
          expect(entry.sourceId).not.toBeNull();
          expect(entry.sourceId).not.toBe(prior?.sourceId);
        }
      } else {
        expect(entry).toMatchObject({ lastOutcome: 'TERMINAL_UNSUPPORTED', sourceId: prior?.sourceId ?? null });
        expect(operation.counts).toMatchObject({ new: 0, changed: 0, unsupported: 1, gap: 0 });
        expect(database.get('SELECT (SELECT COUNT(*) FROM se_sources) AS sources, (SELECT COUNT(*) FROM se_source_revisions) AS revisions')).toEqual(counts);
        if (prior?.sourceId != null) expect(sourceEvidence.inspectSource(prior.sourceId)).toEqual(oldView);
        // Every unsupported variant is counted once but its complete receipt is retained.
        const repeated = await scan();
        expect(repeated.counts.unsupported).toBe(1);
        expect(reads).toEqual([]);
        expect(sourceEvidence.directorySync.directoryEntries(binding.bindingId)[0]).toEqual(entry);
      }
      if (state === 'inactive') expect(sourceEvidence.inspectSource(prior!.sourceId!)).toEqual(oldView);
    });
  });
});

it('preserves zero-read unchanged and moved files, while a real unsupported rename follows the existing missing path', async () => {
  const reads: string[] = [];
  const { sourceEvidence, service } = harness({
    fileRead: async (input) => {
      reads.push(input.leaf);
      return readDirectoryFileAtCut(input);
    },
  });
  const root = temporaryDirectory('sapilume-directory-admission-move-');
  write(root, 'entry.md', 'synthetic original');
  const { binding } = service.authorizeAndBindDirectory({ userId: 'user-1', rootPath: root });
  const scan = async () => {
    const requested = service.requestDirectoryScan({ bindingId: binding.bindingId });
    await driveScans(sourceEvidence.directorySync);
    return sourceEvidence.directorySync.scanOperation(requested.operationId)!;
  };
  await scan();
  const original = sourceEvidence.directorySync.directoryEntries(binding.bindingId)[0]!;
  reads.length = 0;
  await scan();
  expect(sourceEvidence.directorySync.directoryEntries(binding.bindingId)[0]).toEqual(original);
  renameSync(join(root, 'entry.md'), join(root, 'moved.md'));
  expect((await scan()).counts).toMatchObject({ moved: 1, new: 0, changed: 0, missing: 0 });
  expect(sourceEvidence.directorySync.directoryEntries(binding.bindingId)[0]?.sourceId).toBe(original.sourceId);
  expect(reads).toEqual([]);
  renameSync(join(root, 'moved.md'), join(root, 'unsupported.exe'));
  expect((await scan()).counts).toMatchObject({ moved: 0, new: 0, changed: 0, missing: 1, unsupported: 1 });
  expect(reads).toEqual([]);
  expect(sourceEvidence.inspectSource(original.sourceId!)).toMatchObject({ source: { lifecycleState: 'CONTENT_REMOVED' } });
  expect(sourceEvidence.directorySync.directoryEntries(binding.bindingId).find((entry) => entry.relativePath === 'unsupported.exe')).toMatchObject({
    lastOutcome: 'TERMINAL_UNSUPPORTED',
    sourceId: null,
  });
});

it('reopens the actual database with unchanged unsupported receipts and tombstones, then admits legal new Sources', async () => {
  const reads: string[] = [];
  const fileRead = async (input: Parameters<typeof readDirectoryFileAtCut>[0]) => {
    expect(input.maxBytes).toBe(maxBytes);
    reads.push(input.leaf);
    return readDirectoryFileAtCut(input);
  };
  const first = harness({ fileRead });
  first.sourceEvidence.configureFileMaxSizeMiB(1, 0);
  const root = temporaryDirectory('sapilume-directory-admission-restart-');
  write(root, 'old.md', 'synthetic original');
  const { binding } = first.service.authorizeAndBindDirectory({ userId: 'user-1', rootPath: root });
  const scan = async (owner: ReturnType<typeof harness>) => {
    const request = owner.service.requestDirectoryScan({ bindingId: binding.bindingId });
    await driveScans(owner.sourceEvidence.directorySync);
    expect(owner.sourceEvidence.directorySync.scanOperation(request.operationId)?.state).toBe('COMPLETED');
  };
  await scan(first);
  const oldSourceId = first.sourceEvidence.directorySync.directoryEntries(binding.bindingId)[0]!.sourceId!;
  rmSync(join(root, 'old.md'));
  await scan(first);
  write(root, 'old.md', Buffer.alloc(maxBytes + 1, 0x61));
  write(root, 'fresh.md', Buffer.alloc(maxBytes + 1, 0x61));
  reads.length = 0;
  await scan(first);
  expect(reads).toEqual([]);
  const receipts = first.sourceEvidence.directorySync.directoryEntries(binding.bindingId);
  const tombstones = first.database.all('SELECT * FROM dl_deletion_tombstones ORDER BY tombstone_id');
  expect(tombstones.length).toBeGreaterThan(0);
  first.closeDatabase();

  const reopened = harness({ reopenDatabasePath: first.databasePath, fileRead });
  expect(reopened.sourceEvidence.directorySync.directoryEntries(binding.bindingId)).toEqual(receipts);
  expect(reopened.database.all('SELECT * FROM dl_deletion_tombstones ORDER BY tombstone_id')).toEqual(tombstones);
  await scan(reopened);
  expect(reads).toEqual([]);
  expect(reopened.sourceEvidence.directorySync.directoryEntries(binding.bindingId)).toEqual(receipts);
  write(root, 'old.md', Buffer.alloc(maxBytes - 1, 0x62));
  write(root, 'fresh.md', Buffer.alloc(maxBytes, 0x63));
  await scan(reopened);
  expect(reads.sort()).toEqual(['fresh.md', 'old.md']);
  const entries = reopened.sourceEvidence.directorySync.directoryEntries(binding.bindingId);
  expect(entries).toHaveLength(2);
  for (const entry of entries) {
    expect(entry.lastOutcome).toBe('NEW_COMMITTED');
    expect(entry.sourceId).not.toBeNull();
    expect(entry.sourceId).not.toBe(oldSourceId);
  }
  expect(reopened.sourceEvidence.inspectSource(oldSourceId)).toMatchObject({ source: { lifecycleState: 'CONTENT_REMOVED' } });
  expect(reopened.database.all('SELECT * FROM dl_deletion_tombstones ORDER BY tombstone_id')).toEqual(tombstones);
  expect(reopened.database.all('PRAGMA foreign_key_check')).toEqual([]);
});
