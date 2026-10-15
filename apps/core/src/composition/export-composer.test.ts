import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SqliteCognitionRepository } from '../adapters/sqlite/cognition-repository.js';
import { SqliteDataLifecycleRepository } from '../adapters/sqlite/data-lifecycle-repository.js';
import { openDatabase, type SqliteDatabase } from '../adapters/sqlite/database.js';
import { runMigrations } from '../adapters/sqlite/migrations.js';
import { SqliteSourceEvidenceRepository } from '../adapters/sqlite/source-evidence-repository.js';
import { DataLifecycle } from '../modules/data-lifecycle/data-lifecycle.js';
import { SourceEvidence } from '../modules/source-evidence/source-evidence.js';
import type { SourceFileImportCommit } from '../modules/source-evidence/source-evidence-contract.js';
import { ActivityLog } from '../support/activity-log.js';
import { NeedsAttention } from '../support/needs-attention.js';
import { ReadModelStore } from '../support/read-models/read-model-store.js';
import { productionResourceCleanupPolicy } from '../support/resource-cleanup.js';
import { seedCognitionFixture } from '../test-support/cognition-fixture.mjs';
import { commitFileFixture } from '../test-support/source-evidence-fixture.js';
import { createCoreStackLifecycle } from './core-stack-lifecycle.js';
import {
  type ExportCancelled,
  type ExportCutStale,
  type ExportDestinationInvalid,
  type ExportDiskSpaceInsufficient,
  type ExportIntegrityViolation,
  type ExportOperationInProgress,
  type ExportPreviewInvalid,
  exportCutDigest,
  HumanReadableExportCoordinator,
  sweepExportStagingDirectories,
} from './export-composer.js';
import { canonicalJson } from './export-render.js';
import * as exportTarget from './export-target.js';
import { defaultMigrationsDir } from './paths.js';

const fsFaults = vi.hoisted(() => ({
  tamperExportReads: false,
  deepManifestField: false,
  lowDisk: false,
  enospcOnStagingWrite: false,
  strayStagingDirectory: false,
  publishFsyncFailure: false,
  publishRenameSeen: false,
  publishFsyncThrown: false,
  abortAfterVerifyRead: null as (() => void) | null,
  verifyReadSeen: false,
  stagingCleanupFailuresRemaining: 0,
}));

// Filesystem fault injection for the failure-generation proofs. The default
// path delegates to the real implementation; an armed flag corrupts exactly
// one behavior (staging read-back tamper, or a nearly-full filesystem).
vi.mock('node:fs', async (importOriginal) => {
  const original = await importOriginal<typeof import('node:fs')>();
  return {
    ...original,
    readFileSync: ((...args: Parameters<typeof original.readFileSync>) => {
      const target = typeof args[0] === 'string' ? args[0] : '';
      if (fsFaults.strayStagingDirectory && target.includes('.sapilume-export-') && target.endsWith('manifest.json')) {
        // A stray empty directory appearing between assembly and the reopen.
        original.mkdirSync(join(dirname(target), 'stray-empty'), { recursive: true });
      }
      const result = (original.readFileSync as (...inner: unknown[]) => unknown)(...(args as unknown[]));
      if (fsFaults.deepManifestField && target.includes('.sapilume-export-') && target.endsWith('manifest.json') && Buffer.isBuffer(result)) {
        return Buffer.concat([result.subarray(0, -1), Buffer.from(`,"unknown":${'['.repeat(10_000)}0${']'.repeat(10_000)}}`)]);
      }
      if (fsFaults.abortAfterVerifyRead !== null && target.includes('.sapilume-export-') && target.endsWith('manifest.json')) {
        fsFaults.verifyReadSeen = true;
        fsFaults.abortAfterVerifyRead();
      }
      if (fsFaults.tamperExportReads && target.includes('.sapilume-export-') && target.endsWith('.md') && Buffer.isBuffer(result)) {
        return Buffer.concat([result, Buffer.from('tampered')]);
      }
      return result;
    }) as typeof original.readFileSync,
    writeFileSync: ((...args: Parameters<typeof original.writeFileSync>) => {
      const target = typeof args[0] === 'string' ? args[0] : '';
      if (fsFaults.enospcOnStagingWrite && target.includes('.sapilume-export-')) {
        const error = new Error('no space left on device') as NodeJS.ErrnoException;
        error.code = 'ENOSPC';
        throw error;
      }
      return (original.writeFileSync as (...inner: unknown[]) => unknown)(...(args as unknown[]));
    }) as typeof original.writeFileSync,
    renameSync: ((...args: Parameters<typeof original.renameSync>) => {
      original.renameSync(...args);
      if (fsFaults.publishFsyncFailure && typeof args[0] === 'string' && (args[0] as string).includes('.sapilume-export-')) {
        expect(original.existsSync(args[0])).toBe(false);
        expect(original.lstatSync(args[1]).isDirectory()).toBe(true);
        fsFaults.publishRenameSeen = true;
      }
    }) as typeof original.renameSync,
    rmSync: ((...args: Parameters<typeof original.rmSync>) => {
      const target = typeof args[0] === 'string' ? args[0] : '';
      if (fsFaults.stagingCleanupFailuresRemaining > 0 && target.includes('.sapilume-export-')) {
        fsFaults.stagingCleanupFailuresRemaining -= 1;
        const error = new Error('synthetic staging cleanup failure') as NodeJS.ErrnoException;
        error.code = 'EACCES';
        throw error;
      }
      return original.rmSync(...args);
    }) as typeof original.rmSync,
  };
});

// Filesystem truth moved to the native owner.  These faults therefore target
// that one owner directly instead of reviving the replaced Node fs path.
vi.mock('@sapilume/agent-connector-bridge/secure-native-files', async (importOriginal) => {
  const original = await importOriginal<typeof import('@sapilume/agent-connector-bridge/secure-native-files')>();
  const native = Object.create(original.secureNativeFiles) as typeof original.secureNativeFiles;
  Object.defineProperties(native, {
    availableBytes: {
      value: (path: string): bigint => (fsFaults.lowDisk ? 0n : original.secureNativeFiles.availableBytes(path)),
    },
    syncDirectory: {
      value: (path: string): void => {
        if (fsFaults.publishFsyncFailure && fsFaults.publishRenameSeen && !fsFaults.publishFsyncThrown) {
          fsFaults.publishFsyncThrown = true;
          throw new Error('synthetic publish fsync failure');
        }
        original.secureNativeFiles.syncDirectory(path);
      },
    },
  });
  return {
    ...original,
    secureNativeFiles: native,
  };
});

const directories: string[] = [];
const databases: SqliteDatabase[] = [];

function temporaryDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), 'sapilume-export-'));
  directories.push(directory);
  return directory;
}

interface CognitionSeed {
  cognitionId: string;
  revisionId: string;
  statement: string;
  basisSpanRefs?: readonly {
    readonly evidenceSpanId: string;
    readonly sourceRevisionId: string;
    readonly sourceId: string;
  }[];
}

function harness() {
  const dataDir = temporaryDirectory();
  const database = openDatabase(join(dataDir, 'sapilume.db'), 1_000);
  databases.push(database);
  runMigrations(database, defaultMigrationsDir);
  database.run(`INSERT INTO uc_users VALUES ('user-1', 'en', 'done', 1, 1)`);
  const dataLifecycle = new DataLifecycle(new SqliteDataLifecycleRepository(database, new ReadModelStore(database)));
  const sourceRepository = new SqliteSourceEvidenceRepository(database, new ReadModelStore(database));
  const sourceEvidence = new SourceEvidence(sourceRepository, dataLifecycle);
  dataLifecycle.attachSourceDeletion({
    participants: [sourceEvidence],
    retryPolicy: { maxAttempts: 1, delayMs: () => 1 },
    claimLeaseMs: 1_000,
  });
  const cognitionRepository = new SqliteCognitionRepository(database, new ReadModelStore(database));
  const activityLog = new ActivityLog(database);
  const coordinator = new HumanReadableExportCoordinator({
    dataDir,
    installationId: 'installation-1',
    transact: <T>(operation: () => T) => database.transaction(operation),
    dataLifecycle,
    cognition: cognitionRepository,
    sourceEvidence,
    activitySupport: {
      transaction: <T>(operation: () => T) => database.transaction(operation),
      activityLog,
      needsAttention: new NeedsAttention(database),
    },
  });

  const seedCognition = (seed: CognitionSeed): void =>
    seedCognitionFixture({
      database,
      repository: cognitionRepository,
      cognitionId: seed.cognitionId,
      revisionId: seed.revisionId,
      statement: seed.statement,
      basisSpanRefs: seed.basisSpanRefs,
    });

  const seedFileSource = async (name: string, text: string): Promise<SourceFileImportCommit> =>
    commitFileFixture(sourceEvidence, {
      importRequestId: `import-${name}`,
      fileOriginId: `origin-${name}`,
      userId: 'user-1',
      mode: 'IMPORT_ONLY',
      displayName: `${name}.md`,
      permissionGeneration: 0,
      originalBytes: Buffer.from(text, 'utf8'),
      target: null,
      receivedAtMs: 5,
    });

  return {
    dataDir,
    database,
    dataLifecycle,
    sourceEvidence,
    sourceRepository,
    cognitionRepository,
    activityLog,
    coordinator,
    seedCognition,
    seedFileSource,
  };
}

afterEach(() => {
  fsFaults.tamperExportReads = false;
  fsFaults.deepManifestField = false;
  fsFaults.lowDisk = false;
  fsFaults.enospcOnStagingWrite = false;
  fsFaults.strayStagingDirectory = false;
  fsFaults.publishFsyncFailure = false;
  fsFaults.publishRenameSeen = false;
  fsFaults.publishFsyncThrown = false;
  fsFaults.abortAfterVerifyRead = null;
  fsFaults.verifyReadSeen = false;
  fsFaults.stagingCleanupFailuresRemaining = 0;
  productionResourceCleanupPolicy.run('export composer fixture cleanup failed', [
    ...databases.map(() => () => databases.pop()?.close()),
    ...directories.map(() => () => rmSync(directories.pop()!, { recursive: true, force: true })),
  ]);
});

it.each(['shutdown', 'online-restore', 'direct-retirement'] as const)('drains a real export before %s retires SQLite', async (scenario) => {
  const fixture = harness();
  const lifecycle = createCoreStackLifecycle({
    durableWorkRunner: { stop: async () => undefined },
    portableArchive: { stop: async () => undefined },
    humanReadableExport: fixture.coordinator,
    context: { close: async () => undefined },
    officeParsePool: { close: async () => undefined },
  } as unknown as Parameters<typeof createCoreStackLifecycle>[0]);
  const preview = fixture.coordinator.createPreview({ requestId: 'retirement', userId: 'user-1', includeEvidence: false });
  const destinationPath = join(temporaryDirectory(), 'retirement-export');
  const handle = fixture.coordinator.start({ previewId: preview.previewId, userId: 'user-1', destinationPath });
  const result = handle.completion.catch((error: unknown) => error);

  if (scenario !== 'direct-retirement') await lifecycle.stopBackgroundWork();
  if (scenario !== 'online-restore') await lifecycle.closeForDatabaseReplacement();
  const stateAtRetirement = fixture.coordinator.status().state;
  const activitiesAtRetirement = fixture.activityLog.recent(5).map((entry) => entry.kind);
  fixture.database.close();

  expect(await result).toMatchObject({ code: 'EXPORT_CANCELLED' });
  expect(stateAtRetirement).toBe('CANCELLED');
  expect(activitiesAtRetirement).toContain('EXPORT_CANCELLED');
  expect(existsSync(destinationPath)).toBe(false);
  expect(readdirSync(fixture.dataDir).filter((name) => name.startsWith('.sapilume-export-'))).toEqual([]);
});

describe('human-readable export previews', () => {
  it('freezes the owner cut idempotently and rejects a conflicting request replay', async () => {
    const fixture = harness();
    const file = await fixture.seedFileSource('alpha', 'alpha body');
    fixture.seedCognition({ cognitionId: 'cognition-1', revisionId: 'revision-1', statement: 'one' });

    const preview = fixture.coordinator.createPreview({
      requestId: 'request-1',
      userId: 'user-1',
      includeEvidence: false,
    });
    expect(preview).toMatchObject({
      requestId: 'request-1',
      userId: 'user-1',
      includeEvidence: false,
      cognitionCount: 1,
      evidenceSpanCount: 0,
      status: 'ACTIVE',
      confirmedAtMs: null,
      exportOperationId: null,
    });
    expect(preview.estimatedBytes).toBeGreaterThan(0);
    expect(preview.cutDigest).toMatch(/^[a-f0-9]{64}$/);

    const replay = fixture.coordinator.createPreview({
      requestId: 'request-1',
      userId: 'user-1',
      includeEvidence: false,
    });
    expect(replay.previewId).toBe(preview.previewId);
    expect(() =>
      fixture.coordinator.createPreview({
        requestId: 'request-1',
        userId: 'user-1',
        includeEvidence: true,
      }),
    ).toThrowError(
      expect.objectContaining<Partial<ExportPreviewInvalid>>({
        reason: 'REQUEST_CONFLICT',
        code: 'EXPORT_PREVIEW_REQUEST_CONFLICT',
      }),
    );

    // The stored row is the DataLifecycle owner's own truth.
    expect(fixture.dataLifecycle.exportPreview(preview.previewId)).toEqual(preview);
    expect(fixture.dataLifecycle.exportPreviewByRequest('user-1', 'request-1')?.previewId).toBe(preview.previewId);
    expect(file.sourceId).toHaveLength(36);
  });

  it('detects owner-cut drift between preview and confirm as DRIFTED', async () => {
    const fixture = harness();
    fixture.seedCognition({ cognitionId: 'cognition-1', revisionId: 'revision-1', statement: 'one' });
    const preview = fixture.coordinator.createPreview({
      requestId: 'request-1',
      userId: 'user-1',
      includeEvidence: false,
    });
    fixture.seedCognition({ cognitionId: 'cognition-2', revisionId: 'revision-2', statement: 'two' });

    await expect(fixture.coordinator.run({ previewId: preview.previewId, userId: 'user-1' })).rejects.toThrowError(
      expect.objectContaining<Partial<ExportPreviewInvalid>>({
        reason: 'DRIFTED',
        code: 'EXPORT_PREVIEW_DRIFTED',
      }),
    );
    // A drifted confirm never consumes the preview.
    expect(fixture.dataLifecycle.exportPreview(preview.previewId)?.status).toBe('ACTIVE');
  });

  it('rejects an expired preview and expires it through owner maintenance', async () => {
    const fixture = harness();
    fixture.seedCognition({ cognitionId: 'cognition-1', revisionId: 'revision-1', statement: 'one' });
    const preview = fixture.coordinator.createPreview({
      requestId: 'request-1',
      userId: 'user-1',
      includeEvidence: false,
    });
    fixture.database.run(`UPDATE dl_export_previews SET created_at_ms = 1, expires_at_ms = 2 WHERE preview_id = ?`, preview.previewId);

    await expect(fixture.coordinator.run({ previewId: preview.previewId, userId: 'user-1' })).rejects.toThrowError(
      expect.objectContaining<Partial<ExportPreviewInvalid>>({
        reason: 'EXPIRED',
        code: 'EXPORT_PREVIEW_EXPIRED',
      }),
    );

    fixture.dataLifecycle.claimDue(3, 10);
    expect(fixture.dataLifecycle.exportPreview(preview.previewId)?.status).toBe('EXPIRED');
  });

  it('rejects a consumed preview after a successful export', async () => {
    const fixture = harness();
    fixture.seedCognition({ cognitionId: 'cognition-1', revisionId: 'revision-1', statement: 'one' });
    const preview = fixture.coordinator.createPreview({
      requestId: 'request-1',
      userId: 'user-1',
      includeEvidence: false,
    });
    const destination = join(temporaryDirectory(), 'export-out');
    const lost = new Error('response lost after export completed');
    await expect(
      fixture.coordinator
        .run({
          previewId: preview.previewId,
          userId: 'user-1',
          destinationPath: destination,
        })
        .then(() => {
          throw lost;
        }),
    ).rejects.toBe(lost);
    expect(existsSync(destination)).toBe(true);
    expect(fixture.dataLifecycle.exportPreview(preview.previewId)).toMatchObject({
      status: 'CONFIRMED',
      exportOperationId: expect.any(String),
    });

    await expect(fixture.coordinator.run({ previewId: preview.previewId, userId: 'user-1' })).rejects.toThrowError(
      expect.objectContaining<Partial<ExportPreviewInvalid>>({
        reason: 'CONSUMED',
        code: 'EXPORT_PREVIEW_CONSUMED',
      }),
    );
  });
});

describe('human-readable export publication', () => {
  it('publishes a cognition-only export whose manifest reconciles byte-for-byte', async () => {
    const fixture = harness();
    fixture.seedCognition({
      cognitionId: 'cognition-1',
      revisionId: 'revision-1',
      statement: 'First statement with a --- line\n---\nand ``` fences inside',
    });
    fixture.seedCognition({ cognitionId: 'cognition-2', revisionId: 'revision-2', statement: '第二' });
    const preview = fixture.coordinator.createPreview({
      requestId: 'request-1',
      userId: 'user-1',
      includeEvidence: false,
    });
    const destination = join(temporaryDirectory(), 'export-out');

    const result = await fixture.coordinator.run({
      previewId: preview.previewId,
      userId: 'user-1',
      destinationPath: destination,
    });
    expect(result).toMatchObject({
      path: destination,
      cognitionCount: 2,
      evidenceSpanCount: 0,
    });
    expect(result.sizeBytes).toBeGreaterThan(0);

    const rawManifest = readFileSync(join(destination, 'manifest.json'), 'utf8');
    const manifest = JSON.parse(rawManifest) as {
      formatVersion: number;
      product: string;
      installationId: string;
      previewId: string;
      exportOperationId: string;
      includeEvidence: boolean;
      cutDigest: string;
      cognitionCount: number;
      evidenceSpanCount: number;
      files: { path: string; sha256: string; bytes: number }[];
    };
    expect(manifest).toMatchObject({
      formatVersion: 1,
      product: 'sapilume',
      installationId: 'installation-1',
      previewId: preview.previewId,
      exportOperationId: result.exportOperationId,
      includeEvidence: false,
      cutDigest: preview.cutDigest,
      cognitionCount: 2,
      evidenceSpanCount: 0,
    });
    // Canonical form: the persisted bytes are exactly the canonical encoding.
    expect(rawManifest).toBe(canonicalJson(JSON.parse(rawManifest)));
    expect(manifest.files.map((file) => file.path).sort()).toEqual(['cognitions/cognition-1.md', 'cognitions/cognition-2.md']);
    for (const file of manifest.files) {
      const bytes = readFileSync(join(destination, file.path));
      expect(bytes.byteLength).toBe(file.bytes);
      expect(createHash('sha256').update(bytes).digest('hex')).toBe(file.sha256);
    }
    const cognitionMarkdown = readFileSync(join(destination, 'cognitions/cognition-1.md'), 'utf8');
    expect(cognitionMarkdown).toContain('cognitionId: "cognition-1"');
    expect(cognitionMarkdown).toContain('type: "WorldClaim"');
    expect(cognitionMarkdown).toContain('temporalValidity: {"kind":"STANDING"}');
    expect(cognitionMarkdown.endsWith('First statement with a --- line\n---\nand ``` fences inside\n')).toBe(true);
    expect(readFileSync(join(destination, 'cognitions/cognition-2.md'), 'utf8')).toContain('第二');
    expect(fixture.activityLog.recent(5).map((entry) => entry.kind)).toContain('EXPORT_CREATED');
    // Publication consumed the staging directory.
    expect(readdirSync(fixture.dataDir).filter((name) => name.startsWith('.sapilume-export-'))).toEqual([]);
  });

  it('includes byte-verified evidence quotes and native locators when requested', async () => {
    const fixture = harness();
    const file = await fixture.seedFileSource('alpha', 'alpha body with ``` fence');
    const spans = fixture.sourceEvidence.inspectSource(file.sourceId)?.spans ?? [];
    expect(spans.length).toBeGreaterThan(0);
    fixture.sourceRepository.insertSpanNativeLocators([
      {
        evidenceSpanId: file.evidenceSpanId,
        locatorJson: JSON.stringify({ format: 'pdf', page: 3 }),
        createdAtMs: 6,
      },
    ]);
    fixture.seedCognition({
      cognitionId: 'cognition-1',
      revisionId: 'revision-1',
      statement: 'grounded cognition',
      basisSpanRefs: spans.map((span) => ({
        evidenceSpanId: span.evidenceSpanId,
        sourceRevisionId: span.sourceRevisionId,
        sourceId: span.sourceId,
      })),
    });
    const preview = fixture.coordinator.createPreview({
      requestId: 'request-1',
      userId: 'user-1',
      includeEvidence: true,
    });
    expect(preview.evidenceSpanCount).toBe(spans.length);
    const destination = join(temporaryDirectory(), 'export-out');

    const result = await fixture.coordinator.run({
      previewId: preview.previewId,
      userId: 'user-1',
      destinationPath: destination,
    });
    expect(result.evidenceSpanCount).toBe(spans.length);

    const evidenceMarkdown = readFileSync(join(destination, 'evidence', `${file.sourceId}.md`), 'utf8');
    expect(evidenceMarkdown).toContain(`sourceId: "${file.sourceId}"`);
    expect(evidenceMarkdown).toContain('nativeLocator: {"format":"pdf","page":3}');
    // The quote keeps its verbatim text behind an adaptive fence that its own
    // backtick run can never close early.
    expect(evidenceMarkdown).toContain('alpha body with ``` fence');
    expect(evidenceMarkdown).toContain('````\nalpha body with ``` fence\n````');
    const cognitionMarkdown = readFileSync(join(destination, 'cognitions/cognition-1.md'), 'utf8');
    expect(cognitionMarkdown).toContain(`evidenceSpanId: "${file.evidenceSpanId}"`);
    expect(cognitionMarkdown).toContain('linkRole: "BASIS"');
  });

  it('refuses to publish a forbidden payload shape and leaves no trace', async () => {
    const fixture = harness();
    fixture.seedCognition({
      cognitionId: 'cognition-1',
      revisionId: 'revision-1',
      statement: 'leaked -----BEGIN RSA PRIVATE KEY----- material',
    });
    const preview = fixture.coordinator.createPreview({
      requestId: 'request-1',
      userId: 'user-1',
      includeEvidence: false,
    });
    const destination = join(temporaryDirectory(), 'export-out');

    await expect(
      fixture.coordinator.run({
        previewId: preview.previewId,
        userId: 'user-1',
        destinationPath: destination,
      }),
    ).rejects.toThrowError(
      expect.objectContaining<Partial<ExportIntegrityViolation>>({
        code: 'EXPORT_INTEGRITY_VIOLATION',
      }),
    );
    expect(existsSync(destination)).toBe(false);
    expect(readdirSync(fixture.dataDir).filter((name) => name.startsWith('.sapilume-export-'))).toEqual([]);
    expect(fixture.activityLog.recent(5).map((entry) => entry.kind)).toContain('EXPORT_FAILED');
  });

  it('refuses a staging file tampered before the independent reopen', async () => {
    const fixture = harness();
    fixture.seedCognition({ cognitionId: 'cognition-1', revisionId: 'revision-1', statement: 'one' });
    const preview = fixture.coordinator.createPreview({
      requestId: 'request-1',
      userId: 'user-1',
      includeEvidence: false,
    });
    const destination = join(temporaryDirectory(), 'export-out');

    fsFaults.tamperExportReads = true;

    await expect(
      fixture.coordinator.run({
        previewId: preview.previewId,
        userId: 'user-1',
        destinationPath: destination,
      }),
    ).rejects.toThrowError(
      expect.objectContaining<Partial<ExportIntegrityViolation>>({
        code: 'EXPORT_INTEGRITY_VIOLATION',
      }),
    );
    expect(existsSync(destination)).toBe(false);
    expect(readdirSync(fixture.dataDir).filter((name) => name.startsWith('.sapilume-export-'))).toEqual([]);
  });

  it('rejects an unknown deep manifest field before publishing an export', async () => {
    const fixture = harness();
    fixture.seedCognition({ cognitionId: 'cognition-1', revisionId: 'revision-1', statement: 'one' });
    const preview = fixture.coordinator.createPreview({ requestId: 'request-1', userId: 'user-1', includeEvidence: false });
    const destination = join(temporaryDirectory(), 'export-out');
    fsFaults.deepManifestField = true;
    await expect(fixture.coordinator.run({ previewId: preview.previewId, userId: 'user-1', destinationPath: destination })).rejects.toMatchObject({
      code: 'EXPORT_INTEGRITY_VIOLATION',
      message: expect.stringContaining('manifest failed validation'),
    });
    expect(existsSync(destination)).toBe(false);
    expect(readdirSync(fixture.dataDir).filter((name) => name.startsWith('.sapilume-export-'))).toEqual([]);
  });

  it('cancel mid-run leaves the destination untouched and sweeps staging', async () => {
    const fixture = harness();
    const file = await fixture.seedFileSource('alpha', 'alpha body');
    fixture.seedCognition({
      cognitionId: 'cognition-1',
      revisionId: 'revision-1',
      statement: 'grounded',
      basisSpanRefs: [
        {
          evidenceSpanId: file.evidenceSpanId,
          sourceRevisionId: file.sourceRevisionId,
          sourceId: file.sourceId,
        },
      ],
    });
    const preview = fixture.coordinator.createPreview({
      requestId: 'request-1',
      userId: 'user-1',
      includeEvidence: true,
    });
    const destination = join(temporaryDirectory(), 'export-out');
    const controller = new AbortController();
    const write = exportTarget.writeStagingBytes;
    let stagedFiles = 0;
    const writeSpy = vi.spyOn(exportTarget, 'writeStagingBytes').mockImplementation((...args) => {
      write(...args);
      if (args[0].endsWith(join('cognitions', 'cognition-1.md'))) {
        expect(readFileSync(args[0])).toEqual(args[1]);
        stagedFiles += 1;
        controller.abort();
      }
    });
    try {
      await expect(
        fixture.coordinator.run({
          previewId: preview.previewId,
          userId: 'user-1',
          destinationPath: destination,
          signal: controller.signal,
        }),
      ).rejects.toThrowError(expect.objectContaining<Partial<ExportCancelled>>({ code: 'EXPORT_CANCELLED' }));
    } finally {
      writeSpy.mockRestore();
    }
    expect(stagedFiles).toBe(1);
    expect(existsSync(destination)).toBe(false);
    expect(readdirSync(fixture.dataDir).filter((name) => name.startsWith('.sapilume-export-'))).toEqual([]);
    expect(fixture.activityLog.recent(5).map((entry) => entry.kind)).toContain('EXPORT_CANCELLED');
    // Cancellation never consumes the confirmed preview binding silently.
    expect(fixture.dataLifecycle.exportPreview(preview.previewId)?.status).toBe('CONFIRMED');
  });

  it('never overwrites an existing destination', async () => {
    const fixture = harness();
    fixture.seedCognition({ cognitionId: 'cognition-1', revisionId: 'revision-1', statement: 'one' });
    const preview = fixture.coordinator.createPreview({
      requestId: 'request-1',
      userId: 'user-1',
      includeEvidence: false,
    });
    const destination = join(temporaryDirectory(), 'export-out');
    mkdirSync(destination, { recursive: true });
    writeFileSync(join(destination, 'keep.txt'), 'untouched');

    await expect(
      fixture.coordinator.run({
        previewId: preview.previewId,
        userId: 'user-1',
        destinationPath: destination,
      }),
    ).rejects.toThrowError(
      expect.objectContaining<Partial<ExportDestinationInvalid>>({
        code: 'EXPORT_DESTINATION_INVALID',
      }),
    );
    expect(readFileSync(join(destination, 'keep.txt'), 'utf8')).toBe('untouched');
    // A failed preflight runs before the confirm CAS: the preview is not burned.
    expect(fixture.dataLifecycle.exportPreview(preview.previewId)?.status).toBe('ACTIVE');
  });

  it('pre-checks free space before staging begins', async () => {
    const fixture = harness();
    fixture.seedCognition({ cognitionId: 'cognition-1', revisionId: 'revision-1', statement: 'one' });
    const preview = fixture.coordinator.createPreview({
      requestId: 'request-1',
      userId: 'user-1',
      includeEvidence: false,
    });
    const destination = join(temporaryDirectory(), 'export-out');

    fsFaults.lowDisk = true;

    await expect(
      fixture.coordinator.run({
        previewId: preview.previewId,
        userId: 'user-1',
        destinationPath: destination,
      }),
    ).rejects.toThrowError(
      expect.objectContaining<Partial<ExportDiskSpaceInsufficient>>({
        code: 'EXPORT_DISK_SPACE_INSUFFICIENT',
      }),
    );
    expect(existsSync(destination)).toBe(false);
    expect(fixture.dataLifecycle.exportPreview(preview.previewId)?.status).toBe('ACTIVE');
  });

  it('runs one export at a time', async () => {
    const fixture = harness();
    fixture.seedCognition({ cognitionId: 'cognition-1', revisionId: 'revision-1', statement: 'one' });
    const first = fixture.coordinator.createPreview({
      requestId: 'request-1',
      userId: 'user-1',
      includeEvidence: false,
    });
    const second = fixture.coordinator.createPreview({
      requestId: 'request-2',
      userId: 'user-1',
      includeEvidence: false,
    });
    const firstRun = fixture.coordinator.run({ previewId: first.previewId, userId: 'user-1' });
    try {
      await expect(fixture.coordinator.run({ previewId: second.previewId, userId: 'user-1' })).rejects.toThrowError(
        expect.objectContaining<Partial<ExportOperationInProgress>>({
          code: 'EXPORT_OPERATION_IN_PROGRESS',
        }),
      );
    } finally {
      await firstRun;
    }
  });

  it('stops and drains a fire-and-forget export after its first pagination turn', async () => {
    const fixture = harness();
    fixture.seedCognition({ cognitionId: 'cognition-1', revisionId: 'revision-1', statement: 'one' });
    let running = false;
    let firstPageObserved!: () => void;
    const firstPage = new Promise<void>((resolve) => {
      firstPageObserved = resolve;
    });
    let runPages = 0;
    const coordinator = new HumanReadableExportCoordinator({
      dataDir: fixture.dataDir,
      installationId: 'installation-1',
      transact: <T>(operation: () => T) => fixture.database.transaction(operation),
      dataLifecycle: fixture.dataLifecycle,
      cognition: {
        cognitionHeadIdentity: () => fixture.cognitionRepository.cognitionHeadIdentity(),
        enumerateExportableRevisions: (input) => {
          const page = fixture.cognitionRepository.enumerateExportableRevisions(input);
          if (!running || runPages > 0) return page;
          runPages += 1;
          firstPageObserved();
          return { ...page, nextAfterRevisionId: 'after-first-page' };
        },
      },
      sourceEvidence: fixture.sourceEvidence,
      activitySupport: {
        transaction: <T>(operation: () => T) => fixture.database.transaction(operation),
        activityLog: fixture.activityLog,
        needsAttention: new NeedsAttention(fixture.database),
      },
    });
    const preview = coordinator.createPreview({ requestId: 'request-lifecycle', userId: 'user-1', includeEvidence: false });
    const signal = new AbortController();
    const removeAbortListener = vi.spyOn(signal.signal, 'removeEventListener');
    running = true;

    const handle = coordinator.start({
      previewId: preview.previewId,
      userId: 'user-1',
      destinationPath: join(temporaryDirectory(), 'export-out'),
      signal: signal.signal,
    });
    let completionSettled = false;
    void handle.completion.then(
      () => {
        completionSettled = true;
      },
      () => {
        completionSettled = true;
      },
    );
    try {
      expect(completionSettled).toBe(false);
      await firstPage;
      expect(readdirSync(fixture.dataDir).filter((name) => name.startsWith('.sapilume-export-'))).toHaveLength(1);

      await expect(coordinator.stop()).resolves.toBeUndefined();
      expect(readdirSync(fixture.dataDir).filter((name) => name.startsWith('.sapilume-export-'))).toEqual([]);
      await expect(handle.completion).rejects.toMatchObject({ code: 'EXPORT_CANCELLED' });
      expect(coordinator.status().state).toBe('CANCELLED');
      expect(coordinator.cancel()).toBe(false);
      expect(removeAbortListener).toHaveBeenCalledWith('abort', expect.any(Function));
    } finally {
      await coordinator.stop();
      await handle.completion.catch(() => undefined);
    }
  });
});

describe('human-readable export deletion barrier', () => {
  it('withholds a deleted Source from the span read and detects preview drift', async () => {
    const fixture = harness();
    const file = await fixture.seedFileSource('alpha', 'alpha body');
    fixture.seedCognition({
      cognitionId: 'cognition-1',
      revisionId: 'revision-1',
      statement: 'grounded',
      basisSpanRefs: [
        {
          evidenceSpanId: file.evidenceSpanId,
          sourceRevisionId: file.sourceRevisionId,
          sourceId: file.sourceId,
        },
      ],
    });
    const preview = fixture.coordinator.createPreview({
      requestId: 'request-1',
      userId: 'user-1',
      includeEvidence: true,
    });
    expect(preview.evidenceSpanCount).toBe(1);

    // The owner-level barrier read: a tombstoned Source's spans are omitted,
    // never exported.
    fixture.database.transaction(() => {
      const pending = fixture.sourceEvidence.markSourceDeletePending(file.sourceId, 1);
      fixture.dataLifecycle.beginSourceDeletion(file.sourceId, pending.sourceGeneration);
    });
    const read = fixture.sourceEvidence.exportEvidenceSpans({
      refs: [{ evidenceSpanId: file.evidenceSpanId, sourceRevisionId: file.sourceRevisionId }],
    });
    expect(read.spans).toEqual([]);
    expect(read.omittedCount).toBe(1);

    // The frozen preview detects the deletion as cut drift at confirm.
    await expect(fixture.coordinator.run({ previewId: preview.previewId, userId: 'user-1' })).rejects.toThrowError(
      expect.objectContaining<Partial<ExportPreviewInvalid>>({
        reason: 'DRIFTED',
      }),
    );
    expect(
      exportCutDigest({
        sourceWatermark: fixture.sourceEvidence.sourceMutationWatermark(),
        cognitionWatermark: 0,
        cognitionHeadDigest: '0'.repeat(64),
        cognitionHeadCount: 0,
        deletionGeneration: 0,
        includeEvidence: true,
      }),
    ).not.toBe(preview.cutDigest);
  });

  it('exports without an already-deleted Source whose omission predates the preview', async () => {
    const fixture = harness();
    const file = await fixture.seedFileSource('alpha', 'alpha body');
    fixture.seedCognition({
      cognitionId: 'cognition-1',
      revisionId: 'revision-1',
      statement: 'grounded',
      basisSpanRefs: [
        {
          evidenceSpanId: file.evidenceSpanId,
          sourceRevisionId: file.sourceRevisionId,
          sourceId: file.sourceId,
        },
      ],
    });
    // The deletion completes before the preview: the omission is part of the
    // frozen cut, so the export publishes the cognition without that Evidence.
    fixture.database.transaction(() => {
      const pending = fixture.sourceEvidence.markSourceDeletePending(file.sourceId, 1);
      fixture.dataLifecycle.beginSourceDeletion(file.sourceId, pending.sourceGeneration);
    });
    const preview = fixture.coordinator.createPreview({
      requestId: 'request-1',
      userId: 'user-1',
      includeEvidence: true,
    });
    expect(preview.cognitionCount).toBe(1);
    expect(preview.evidenceSpanCount).toBe(0);
    const destination = join(temporaryDirectory(), 'export-out');

    const result = await fixture.coordinator.run({
      previewId: preview.previewId,
      userId: 'user-1',
      destinationPath: destination,
    });
    expect(result.evidenceSpanCount).toBe(0);
    expect(existsSync(join(destination, 'cognitions', 'cognition-1.md'))).toBe(true);
    expect(existsSync(join(destination, 'evidence'))).toBe(false);
  });
});

describe('export cut staleness inside a run', () => {
  it('abandons publication when the assembled content no longer matches the frozen cut', async () => {
    const fixture = harness();
    fixture.seedCognition({ cognitionId: 'cognition-1', revisionId: 'revision-1', statement: 'one' });
    const preview = fixture.coordinator.createPreview({
      requestId: 'request-1',
      userId: 'user-1',
      includeEvidence: false,
    });
    // A compromised enumeration port that resurrects a retracted head after
    // the confirm fence: the assembled count can never match the frozen cut.
    const real = fixture.cognitionRepository;
    const stale = new HumanReadableExportCoordinator({
      dataDir: fixture.dataDir,
      installationId: 'installation-1',
      transact: <T>(operation: () => T) => fixture.database.transaction(operation),
      dataLifecycle: fixture.dataLifecycle,
      cognition: {
        cognitionHeadIdentity: () => real.cognitionHeadIdentity(),
        enumerateExportableRevisions: (input) => {
          const page = real.enumerateExportableRevisions(input);
          if (input.afterRevisionId !== null || page.revisions.length === 0) return page;
          return {
            revisions: [...page.revisions, { ...page.revisions[0]!, revisionId: 'ghost-revision', cognitionId: 'ghost-cognition' }],
            nextAfterRevisionId: null,
          };
        },
      },
      sourceEvidence: fixture.sourceEvidence,
      activitySupport: {
        transaction: <T>(operation: () => T) => fixture.database.transaction(operation),
        activityLog: fixture.activityLog,
        needsAttention: new NeedsAttention(fixture.database),
      },
    });
    const destination = join(temporaryDirectory(), 'export-out');

    await expect(
      stale.run({
        previewId: preview.previewId,
        userId: 'user-1',
        destinationPath: destination,
      }),
    ).rejects.toThrowError(
      expect.objectContaining<Partial<ExportCutStale>>({
        code: 'EXPORT_CUT_STALE',
      }),
    );
    expect(existsSync(destination)).toBe(false);
    expect(readdirSync(fixture.dataDir).filter((name) => name.startsWith('.sapilume-export-'))).toEqual([]);
  });
});

describe('export audit failure generations', () => {
  it('maps a mid-run ENOSPC to the typed disk failure and cleans staging', async () => {
    const fixture = harness();
    fixture.seedCognition({ cognitionId: 'cognition-1', revisionId: 'revision-1', statement: 'one' });
    const preview = fixture.coordinator.createPreview({
      requestId: 'request-1',
      userId: 'user-1',
      includeEvidence: false,
    });
    const destination = join(temporaryDirectory(), 'export-out');
    fsFaults.enospcOnStagingWrite = true;

    await expect(
      fixture.coordinator.run({
        previewId: preview.previewId,
        userId: 'user-1',
        destinationPath: destination,
      }),
    ).rejects.toThrowError(
      expect.objectContaining<Partial<ExportDiskSpaceInsufficient>>({
        code: 'EXPORT_DISK_SPACE_INSUFFICIENT',
      }),
    );
    expect(existsSync(destination)).toBe(false);
    expect(readdirSync(fixture.dataDir).filter((name) => name.startsWith('.sapilume-export-'))).toEqual([]);
  });

  it('settles run state and preserves both failures when staging cleanup fails', async () => {
    const fixture = harness();
    fixture.seedCognition({ cognitionId: 'cognition-1', revisionId: 'revision-1', statement: 'one' });
    const preview = fixture.coordinator.createPreview({
      requestId: 'request-1',
      userId: 'user-1',
      includeEvidence: false,
    });
    const signal = new AbortController();
    const removeAbortListener = vi.spyOn(signal.signal, 'removeEventListener');
    fsFaults.enospcOnStagingWrite = true;
    fsFaults.stagingCleanupFailuresRemaining = 1;

    const failure = await fixture.coordinator
      .run({
        previewId: preview.previewId,
        userId: 'user-1',
        destinationPath: join(temporaryDirectory(), 'first-export'),
        signal: signal.signal,
      })
      .catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(AggregateError);
    expect((failure as AggregateError).errors).toEqual([
      expect.objectContaining<Partial<ExportDiskSpaceInsufficient>>({ code: 'EXPORT_DISK_SPACE_INSUFFICIENT' }),
      expect.objectContaining<Partial<NodeJS.ErrnoException>>({ code: 'EACCES' }),
    ]);
    expect(removeAbortListener).toHaveBeenCalledWith('abort', expect.any(Function));
    expect(fixture.coordinator.cancel()).toBe(false);
    expect(fixture.coordinator.status()).toMatchObject({ state: 'FAILED', code: 'ExportDiskSpaceInsufficient' });
    expect(readdirSync(fixture.dataDir).filter((name) => name.startsWith('.sapilume-export-'))).toHaveLength(1);

    fsFaults.enospcOnStagingWrite = false;
    const second = fixture.coordinator.createPreview({
      requestId: 'request-2',
      userId: 'user-1',
      includeEvidence: false,
    });
    await expect(
      fixture.coordinator.run({
        previewId: second.previewId,
        userId: 'user-1',
        destinationPath: join(temporaryDirectory(), 'second-export'),
      }),
    ).resolves.toMatchObject({ exportOperationId: expect.any(String) });
    expect(fixture.coordinator.cancel()).toBe(false);

    sweepExportStagingDirectories(fixture.dataDir);
    expect(readdirSync(fixture.dataDir).filter((name) => name.startsWith('.sapilume-export-'))).toEqual([]);
  });

  it('rejects a stray empty directory at the independent reopen', async () => {
    const fixture = harness();
    fixture.seedCognition({ cognitionId: 'cognition-1', revisionId: 'revision-1', statement: 'one' });
    const preview = fixture.coordinator.createPreview({
      requestId: 'request-1',
      userId: 'user-1',
      includeEvidence: false,
    });
    const destination = join(temporaryDirectory(), 'export-out');
    fsFaults.strayStagingDirectory = true;

    await expect(
      fixture.coordinator.run({
        previewId: preview.previewId,
        userId: 'user-1',
        destinationPath: destination,
      }),
    ).rejects.toThrowError(
      expect.objectContaining<Partial<ExportIntegrityViolation>>({
        code: 'EXPORT_INTEGRITY_VIOLATION',
      }),
    );
    expect(existsSync(destination)).toBe(false);
  });

  it('honors a cancel that lands during the independent reopen', async () => {
    const fixture = harness();
    fixture.seedCognition({ cognitionId: 'cognition-1', revisionId: 'revision-1', statement: 'one' });
    const preview = fixture.coordinator.createPreview({
      requestId: 'request-1',
      userId: 'user-1',
      includeEvidence: false,
    });
    const destination = join(temporaryDirectory(), 'export-out');
    const controller = new AbortController();
    fsFaults.abortAfterVerifyRead = () => controller.abort();

    await expect(
      fixture.coordinator.run({
        previewId: preview.previewId,
        userId: 'user-1',
        destinationPath: destination,
        signal: controller.signal,
      }),
    ).rejects.toThrowError(
      expect.objectContaining<Partial<ExportCancelled>>({
        code: 'EXPORT_CANCELLED',
      }),
    );
    expect(existsSync(destination)).toBe(false);
    expect(fsFaults.verifyReadSeen).toBe(true);
    expect(controller.signal.aborted).toBe(true);
    expect(readdirSync(fixture.dataDir).filter((name) => name.startsWith('.sapilume-export-'))).toEqual([]);
    expect(fixture.coordinator.status().state).toBe('CANCELLED');
  });

  it('rolls the directory back to staging when a post-rename check fails', async () => {
    const fixture = harness();
    fixture.seedCognition({ cognitionId: 'cognition-1', revisionId: 'revision-1', statement: 'one' });
    const preview = fixture.coordinator.createPreview({
      requestId: 'request-1',
      userId: 'user-1',
      includeEvidence: false,
    });
    const destination = join(temporaryDirectory(), 'export-out');
    fsFaults.publishFsyncFailure = true;

    await expect(
      fixture.coordinator.run({
        previewId: preview.previewId,
        userId: 'user-1',
        destinationPath: destination,
      }),
    ).rejects.toThrow('synthetic publish fsync failure');
    expect(fsFaults.publishRenameSeen).toBe(true);
    expect(fsFaults.publishFsyncThrown).toBe(true);
    // The rollback moved the directory back; the run cleanup removed it and
    // the destination never pretends to hold a published export.
    expect(existsSync(destination)).toBe(false);
    expect(readdirSync(fixture.dataDir).filter((name) => name.startsWith('.sapilume-export-'))).toEqual([]);
    expect(fixture.coordinator.status().state).toBe('FAILED');
    await expect(fixture.coordinator.run({ previewId: preview.previewId, userId: 'user-1' })).rejects.toThrowError(
      expect.objectContaining<Partial<ExportPreviewInvalid>>({ reason: 'CONSUMED', code: 'EXPORT_PREVIEW_CONSUMED' }),
    );
  });

  it('replaces terminal control characters in published content', async () => {
    const fixture = harness();
    fixture.seedCognition({
      cognitionId: 'cognition-1',
      revisionId: 'revision-1',
      statement: 'before\u001b]8;;x\u0007bell\u0007 after',
    });
    const preview = fixture.coordinator.createPreview({
      requestId: 'request-1',
      userId: 'user-1',
      includeEvidence: false,
    });
    const destination = join(temporaryDirectory(), 'export-out');
    await fixture.coordinator.run({
      previewId: preview.previewId,
      userId: 'user-1',
      destinationPath: destination,
    });
    const published = readFileSync(join(destination, 'cognitions', 'cognition-1.md'), 'utf8');
    expect(published).not.toContain('\u001b');
    expect(published).not.toContain('\u0007');
    expect(published).toContain('before\ufffd]8;;x\ufffdbell\ufffd after');
  });

  it('ages out CONFIRMED preview rows through owner maintenance', async () => {
    const fixture = harness();
    fixture.seedCognition({ cognitionId: 'cognition-1', revisionId: 'revision-1', statement: 'one' });
    const preview = fixture.coordinator.createPreview({
      requestId: 'request-1',
      userId: 'user-1',
      includeEvidence: false,
    });
    await fixture.coordinator.run({
      previewId: preview.previewId,
      userId: 'user-1',
      destinationPath: join(temporaryDirectory(), 'export-out'),
    });
    expect(fixture.dataLifecycle.exportPreview(preview.previewId)?.status).toBe('CONFIRMED');
    fixture.database.run(`UPDATE dl_export_previews SET confirmed_at_ms = 1 WHERE preview_id = ?`, preview.previewId);
    fixture.dataLifecycle.claimDue(Date.now() + 40 * 24 * 60 * 60 * 1000, 10);
    expect(fixture.dataLifecycle.exportPreview(preview.previewId)).toBeNull();
  });
});

describe('export span eligibility consistency', () => {
  it('excludes a span whose content is missing identically in measure and export', async () => {
    const fixture = harness();
    const file = await fixture.seedFileSource('alpha', 'alpha body');
    fixture.seedCognition({
      cognitionId: 'cognition-1',
      revisionId: 'revision-1',
      statement: 'grounded',
      basisSpanRefs: [
        {
          evidenceSpanId: file.evidenceSpanId,
          sourceRevisionId: file.sourceRevisionId,
          sourceId: file.sourceId,
        },
      ],
    });
    // The Source row stays ACTIVE but its content payload is gone: the two
    // export reads must exclude the span identically, or the frozen preview
    // count would disagree with the run and misreport STALE.
    fixture.database.run(
      `UPDATE se_content_objects SET payload = NULL, removed_at_ms = 1
       WHERE content_id = (SELECT content_id FROM se_source_revisions WHERE source_revision_id = ?)`,
      file.sourceRevisionId,
    );
    const refs = [{ evidenceSpanId: file.evidenceSpanId, sourceRevisionId: file.sourceRevisionId }];
    expect(fixture.sourceEvidence.measureExportEvidenceSpans({ refs })).toEqual({
      spanCount: 0,
      quoteBytes: 0,
      omittedCount: 1,
    });
    expect(fixture.sourceEvidence.exportEvidenceSpans({ refs })).toEqual({ spans: [], omittedCount: 1 });

    const preview = fixture.coordinator.createPreview({
      requestId: 'request-1',
      userId: 'user-1',
      includeEvidence: true,
    });
    expect(preview.evidenceSpanCount).toBe(0);
    const destination = join(temporaryDirectory(), 'export-out');
    const result = await fixture.coordinator.run({
      previewId: preview.previewId,
      userId: 'user-1',
      destinationPath: destination,
    });
    expect(result.evidenceSpanCount).toBe(0);
    expect(existsSync(join(destination, 'evidence'))).toBe(false);
  });
});

describe('export staging startup sweep', () => {
  it('removes crash-orphaned staging directories and keeps everything else', () => {
    const dataDir = temporaryDirectory();
    mkdirSync(join(dataDir, '.sapilume-export-0b1c4d2e-4f3a-4b5c-8d6e-7f8091a2b3c4'));
    writeFileSync(join(dataDir, '.sapilume-export-0b1c4d2e-4f3a-4b5c-8d6e-7f8091a2b3c4', 'partial.md'), 'orphaned');
    mkdirSync(join(dataDir, 'exports'));
    writeFileSync(join(dataDir, 'exports', 'keep.txt'), 'keep');
    mkdirSync(join(dataDir, '.sapilume-export-notes'));

    sweepExportStagingDirectories(dataDir);

    expect(readdirSync(dataDir).sort()).toEqual(['.sapilume-export-notes', 'exports']);
    expect(readFileSync(join(dataDir, 'exports', 'keep.txt'), 'utf8')).toBe('keep');
  });
});
