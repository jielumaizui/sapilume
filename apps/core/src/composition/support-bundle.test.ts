import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { canonicalJsonScj1 } from '../support/canonical-json.js';
import type { DiagnosticsReadModel } from '../support/diagnostics-read-model.js';
import { SupportBundleService } from './support-bundle.js';
import { scanSupportBundle } from './support-redaction.js';

const roots: string[] = [];
afterEach(() => {
  while (roots.length > 0) rmSync(roots.pop()!, { recursive: true, force: true });
  vi.useRealTimers();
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
