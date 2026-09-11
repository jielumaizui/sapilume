import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { canonicalJsonScj1 } from '../support/canonical-json.js';
import { productionResourceCleanupPolicy } from '../support/resource-cleanup.js';
import type { DiagnosticsReadModel } from '../support/diagnostics-read-model.js';
import { SupportBundleService } from './support-bundle.js';
import { scanSupportBundle } from './support-redaction.js';

const publicationFault = vi.hoisted(() => ({ afterLink: null as Error | null, stagingCleanup: null as Error | null }));
vi.mock('./fs-target-discipline.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./fs-target-discipline.js')>();
  return {
    ...actual,
    publishRegularFileNoFollow: (input: Parameters<typeof actual.publishRegularFileNoFollow>[0]) => {
      const published = actual.publishRegularFileNoFollow(input);
      if (publicationFault.afterLink !== null) throw publicationFault.afterLink;
      return published;
    },
    unlinkPublishedStagingRegularFileNoFollow: (...args: Parameters<typeof actual.unlinkPublishedStagingRegularFileNoFollow>) => {
      if (publicationFault.stagingCleanup !== null) throw publicationFault.stagingCleanup;
      return actual.unlinkPublishedStagingRegularFileNoFollow(...args);
    },
  };
});

const roots: string[] = [];
afterEach(() => {
  productionResourceCleanupPolicy.run('support bundle fixture cleanup failed', [
    ...roots.map(() => () => rmSync(roots.pop()!, { recursive: true, force: true })),
    () => {
      publicationFault.afterLink = null;
      publicationFault.stagingCleanup = null;
    },
    () => {
      vi.useRealTimers();
    },
  ]);
});

function diagnostics(): DiagnosticsReadModel {
  const summary = {
    coreVersion: '1.0.0',
    pendingJobs: 2,
    failedJobs: 1,
    cognition: {
      pendingOperations: 1,
      processingOperations: 0,
      failedOperations: 0,
      openTails: 0,
      conflictOperations: 0,
      technical: {
        processorVersion: 'v1',
        coveredSegments: 1,
        holeSegments: 0,
        lexicalPendingReceipts: 0,
        lexicalFailedReceipts: 0,
        lexicalWatermarkSeq: 1,
        semanticRelations: 0,
      },
    },
    recentActivity: [{ entryId: 'secret-entry', kind: 'OWNER_FAILED', summary: 'secret body', createdAtMs: 1 }],
    readModels: Object.fromEntries(
      ['sources', 'workshop', 'hive', 'garden'].map((space) => [
        space,
        {
          schemaVersion: 1,
          ownerWatermark: 1,
          latestWrittenOwnerWatermark: 1,
          displayCacheGeneration: 0,
          permissionGeneration: 0,
          deletionGeneration: 0,
          readiness: 'CURRENT',
          backlogCount: 0,
          lastErrorCode: null,
        },
      ]),
    ),
  };
  return {
    f1Summary: () => summary,
    fullRecheck: async () => ({
      schema: 'DIAGNOSTIC_RUN_RECEIPT_V1',
      registryVersion: 'P2_06G_DIAGNOSTIC_REGISTRY_V1',
      mode: 'ONLINE',
      cost: 'FULL',
      status: 'PASS',
      startedAtMs: 1,
      completedAtMs: 2,
      checks: [
        {
          checkId: 'ONLINE_SUMMARY',
          area: 'RUNTIME',
          status: 'PASS',
          reasonCode: 'OK',
          recoveryAction: 'NONE',
          durationMs: 1,
          facts: summary,
        },
        {
          checkId: 'QUICK_CHECK',
          area: 'STORAGE',
          status: 'PASS',
          reasonCode: 'OK',
          recoveryAction: 'NONE',
          durationMs: 1,
          facts: { resultRows: 1 },
        },
      ],
      cut: { storeRevision: 2, activePairRevision: 3, activePairBindingId: 'binding-secret-stable', ownerWatermark: 1 },
      stale: false,
    }),
  } as unknown as DiagnosticsReadModel;
}

describe('redacted support bundle', () => {
  it('retains a published bundle and consumes its token when the response is lost', async () => {
    const root = mkdtempSync(join(tmpdir(), 'sapilume-support-lost-response-'));
    roots.push(root);
    const dataDir = join(root, 'data');
    const output = join(root, 'managed');
    mkdirSync(dataDir);
    mkdirSync(output);
    const service = new SupportBundleService(diagnostics(), dataDir);
    const preview = await service.preview();
    const destinationPath = join(output, 'support.json');
    const lost = new Error('response lost after create completed');
    await expect(
      service.create({ previewId: preview.previewId, destinationPath }).then(() => {
        throw lost;
      }),
    ).rejects.toBe(lost);
    const published = readFileSync(destinationPath);
    expect(() => scanSupportBundle(published)).not.toThrow();
    await expect(service.create({ previewId: preview.previewId, destinationPath })).rejects.toThrow('preview is absent or expired');
    expect(readFileSync(destinationPath)).toEqual(published);
  });

  it('previews then independently scans and atomically publishes one bounded SCJ1 file', async () => {
    const root = mkdtempSync(join(tmpdir(), 'sapilume-support-bundle-'));
    roots.push(root);
    const dataDir = join(root, 'data');
    mkdirSync(dataDir);
    const output = join(root, 'managed');
    mkdirSync(output);
    const model = diagnostics();
    const fullCheck = vi.spyOn(model, 'fullRecheck');
    const service = new SupportBundleService(model, dataDir);
    const controller = new AbortController();
    const preview = await service.preview(controller.signal);
    expect(preview).toMatchObject({ maximumBytes: 4 * 1024 * 1024, counts: { checks: 2 } });
    const created = await service.create({
      previewId: preview.previewId,
      destinationPath: join(output, 'support.json'),
    });
    const bytes = readFileSync(created.path);
    expect(bytes.length).toBe(created.bytes);
    expect(() => scanSupportBundle(bytes)).not.toThrow();
    const text = bytes.toString('utf8');
    expect(text).not.toContain('binding-secret-stable');
    expect(text).not.toContain('secret-entry');
    expect(text).not.toContain('secret body');
    expect(text).toContain('alias-');
    expect(fullCheck).toHaveBeenCalledOnce();
    expect(fullCheck).toHaveBeenCalledWith(controller.signal);
    await expect(service.create({ previewId: preview.previewId, destinationPath: join(output, 'second.json') })).rejects.toThrow(
      'preview is absent or expired',
    );
  });

  it.runIf(process.platform === 'win32')('preserves a foreign destination and removes staging after a pre-link failure', async () => {
    const root = mkdtempSync(join(tmpdir(), 'sapilume-support-pre-link-'));
    roots.push(root);
    const dataDir = join(root, 'data');
    const output = join(root, 'managed');
    mkdirSync(dataDir);
    mkdirSync(output);
    const destinationPath = join(output, 'support.json');
    writeFileSync(destinationPath, 'foreign');
    const service = new SupportBundleService(diagnostics(), dataDir);
    const preview = await service.preview();

    await expect(service.create({ previewId: preview.previewId, destinationPath })).rejects.toThrow();
    expect(readFileSync(destinationPath, 'utf8')).toBe('foreign');
    expect(readdirSync(output).filter((leaf) => leaf.startsWith('.sapilume-support-'))).toEqual([]);
    await expect(service.create({ previewId: preview.previewId, destinationPath: join(output, 'retry.json') })).rejects.toThrow('preview is absent or expired');
  });

  it.runIf(process.platform === 'win32')('preserves publication and removes staging when the native result is lost after linking', async () => {
    const root = mkdtempSync(join(tmpdir(), 'sapilume-support-after-link-'));
    roots.push(root);
    const dataDir = join(root, 'data');
    const output = join(root, 'managed');
    mkdirSync(dataDir);
    mkdirSync(output);
    const destinationPath = join(output, 'support.json');
    const failure = new Error('native result lost after link');
    publicationFault.afterLink = failure;
    const service = new SupportBundleService(diagnostics(), dataDir);
    const preview = await service.preview();

    await expect(service.create({ previewId: preview.previewId, destinationPath })).rejects.toBe(failure);
    expect(() => scanSupportBundle(readFileSync(destinationPath))).not.toThrow();
    expect(readdirSync(output).filter((leaf) => leaf.startsWith('.sapilume-support-'))).toEqual([]);
    await expect(service.create({ previewId: preview.previewId, destinationPath: join(output, 'retry.json') })).rejects.toThrow('preview is absent or expired');
  });

  it.runIf(process.platform === 'win32')('keeps the published file and reports a staging cleanup failure once', async () => {
    const root = mkdtempSync(join(tmpdir(), 'sapilume-support-cleanup-failure-'));
    roots.push(root);
    const dataDir = join(root, 'data');
    const output = join(root, 'managed');
    mkdirSync(dataDir);
    mkdirSync(output);
    const destinationPath = join(output, 'support.json');
    const cleanupFailure = new Error('staging cleanup failed');
    publicationFault.stagingCleanup = cleanupFailure;
    const service = new SupportBundleService(diagnostics(), dataDir);
    const preview = await service.preview();

    await expect(service.create({ previewId: preview.previewId, destinationPath })).rejects.toBe(cleanupFailure);
    expect(() => scanSupportBundle(readFileSync(destinationPath))).not.toThrow();
    expect(readdirSync(output).filter((leaf) => leaf.startsWith('.sapilume-support-'))).toHaveLength(1);
    await expect(service.create({ previewId: preview.previewId, destinationPath: join(output, 'retry.json') })).rejects.toThrow('preview is absent or expired');
  });

  it.runIf(process.platform === 'win32')('preserves the publication failure first when the linked staging cleanup also fails', async () => {
    const root = mkdtempSync(join(tmpdir(), 'sapilume-support-after-link-cleanup-failure-'));
    roots.push(root);
    const dataDir = join(root, 'data');
    const output = join(root, 'managed');
    mkdirSync(dataDir);
    mkdirSync(output);
    const destinationPath = join(output, 'support.json');
    const publicationFailure = new Error('native result lost after link');
    const cleanupFailure = new Error('staging cleanup failed');
    publicationFault.afterLink = publicationFailure;
    publicationFault.stagingCleanup = cleanupFailure;
    const service = new SupportBundleService(diagnostics(), dataDir);
    const preview = await service.preview();

    await expect(service.create({ previewId: preview.previewId, destinationPath })).rejects.toMatchObject({
      name: 'AggregateError',
      errors: [publicationFailure, cleanupFailure],
    });
    expect(() => scanSupportBundle(readFileSync(destinationPath))).not.toThrow();
    expect(readdirSync(output).filter((leaf) => leaf.startsWith('.sapilume-support-'))).toHaveLength(1);
  });

  it('keeps all eight valid preview tokens consumable in arbitrary order', async () => {
    const root = mkdtempSync(join(tmpdir(), 'sapilume-support-capacity-'));
    roots.push(root);
    const dataDir = join(root, 'data');
    const output = join(root, 'managed');
    mkdirSync(dataDir);
    mkdirSync(output);
    const service = new SupportBundleService(diagnostics(), dataDir);
    const previews = await Promise.all(Array.from({ length: 8 }, () => service.preview()));

    for (const index of [3, 0, 7, 1, 6, 2, 5, 4]) {
      await expect(service.create({ previewId: previews[index]!.previewId, destinationPath: join(output, `${index}.json`) })).resolves.toMatchObject({
        preview: { previewId: previews[index]!.previewId },
      });
    }
    await expect(service.create({ previewId: previews[3]!.previewId, destinationPath: join(output, 'repeat.json') })).rejects.toThrow(
      'preview is absent or expired',
    );
  });

  it.runIf(process.platform === 'win32')('rejects a support bundle target inside data through a case alias', async () => {
    const root = mkdtempSync(join(tmpdir(), 'sapilume-support-ancestry-'));
    roots.push(root);
    const dataDir = join(root, 'Data');
    const nested = join(dataDir, 'Output');
    mkdirSync(nested, { recursive: true });
    const service = new SupportBundleService(diagnostics(), dataDir);
    const preview = await service.preview();
    await expect(service.create({ previewId: preview.previewId, destinationPath: join(nested.toUpperCase(), 'support.json') })).rejects.toThrow(
      'custom destination must be outside',
    );
  });

  it('evicts the oldest valid token only when reserving a ninth preview slot', async () => {
    const root = mkdtempSync(join(tmpdir(), 'sapilume-support-eviction-'));
    roots.push(root);
    const dataDir = join(root, 'data');
    const output = join(root, 'managed');
    mkdirSync(dataDir);
    mkdirSync(output);
    const service = new SupportBundleService(diagnostics(), dataDir);
    const previews = [];
    for (let index = 0; index < 9; index += 1) previews.push(await service.preview());

    await expect(service.create({ previewId: previews[0]!.previewId, destinationPath: join(output, 'oldest.json') })).rejects.toThrow(
      'preview is absent or expired',
    );
    await expect(service.create({ previewId: previews[1]!.previewId, destinationPath: join(output, 'second.json') })).resolves.toBeDefined();
    await expect(service.create({ previewId: previews[8]!.previewId, destinationPath: join(output, 'newest.json') })).resolves.toBeDefined();
  });

  it('removes genuinely expired previews before consumption', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-09-05T00:00:00.000Z'));
    const root = mkdtempSync(join(tmpdir(), 'sapilume-support-expiry-'));
    roots.push(root);
    const dataDir = join(root, 'data');
    const output = join(root, 'managed');
    mkdirSync(dataDir);
    mkdirSync(output);
    const service = new SupportBundleService(diagnostics(), dataDir);
    const preview = await service.preview();
    vi.advanceTimersByTime(5 * 60_000);

    await expect(service.create({ previewId: preview.previewId, destinationPath: join(output, 'expired.json') })).rejects.toThrow(
      'preview is absent or expired',
    );
  });

  it('rejects bodies, secrets, stable ids, paths, URL queries and content digests', () => {
    const envelope = () => ({
      schema: 'SAPILUME_SUPPORT_BUNDLE_V1',
      createdAtMs: 1,
      registryVersion: 'P2_06G_DIAGNOSTIC_REGISTRY_V1',
      platform: { runtime: 'v24.19.0', operatingSystem: 'darwin', architecture: 'arm64' },
      build: { coreVersion: '1.0.0' },
      cut: {
        storeRevision: 1,
        activePairRevision: 1,
        activePairAlias: 'alias-abcdefghijklmnop',
        ownerWatermark: 1,
        stale: false,
      },
      summary: {
        pendingJobs: 0,
        failedJobs: 0,
        cognitionPending: 0,
        cognitionFailed: 0,
        readModels: Object.fromEntries(
          ['sources', 'workshop', 'hive', 'garden'].map((space) => [
            space,
            {
              ownerWatermark: 1,
              latestWrittenOwnerWatermark: 1,
              backlogCount: 0,
              readiness: 'CURRENT',
            },
          ]),
        ),
      },
      checks: [
        {
          checkId: 'QUICK_CHECK',
          area: 'STORAGE',
          status: 'PASS',
          reasonCode: 'OK',
          recoveryAction: 'NONE',
          durationMs: 1,
          facts: { resultRows: 1 },
        },
      ],
      findings: [],
      events: [{ kind: 'OWNER_FAILED', createdAtMs: 1 }],
    });
    const attacks = [
      { ...envelope(), checks: [{ ...envelope().checks[0], facts: { body: 1 } }] },
      { ...envelope(), checks: [{ ...envelope().checks[0], facts: { credential: 1 } }] },
      { ...envelope(), build: { coreVersion: '550e8400-e29b-41d4-a716-446655440000' } },
      { ...envelope(), build: { coreVersion: '/Users/alice/private.txt' } },
      { ...envelope(), build: { coreVersion: 'https://example.test/a?q=secret' } },
      { ...envelope(), build: { coreVersion: 'a'.repeat(64) } },
      { ...envelope(), events: [{ kind: 'user supplied activity', createdAtMs: 1 }] },
      { ...envelope(), harmlessButUnknown: 1 },
    ];
    for (const attack of attacks) {
      const bytes = Buffer.from(canonicalJsonScj1(attack, (detail) => new Error(detail)));
      expect(() => scanSupportBundle(bytes)).toThrow('SUPPORT_BUNDLE_REDACTION_REJECTED');
    }
    const oversized = Buffer.from(
      canonicalJsonScj1(
        {
          schema: 'SAPILUME_SUPPORT_BUNDLE_V1',
          value: 'x'.repeat(4 * 1024 * 1024),
        },
        (detail) => new Error(detail),
      ),
    );
    expect(() => scanSupportBundle(oversized)).toThrow('size limit');
  });
});
