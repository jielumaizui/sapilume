import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, renameSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { canonicalJsonScj1 } from '../support/canonical-json.js';
import { productionResourceCleanupPolicy } from '../support/resource-cleanup.js';
import {
  attestLifecycleOperationArtifact,
  discoverLifecycleOperationArtifact,
  lifecycleOperationArtifactState,
  LifecycleOperationArtifactInvalid,
  publishLifecycleOperationArtifact,
  removeLifecycleOperationArtifact,
} from './lifecycle-operation-artifact.js';

const roots: string[] = [];
const hostPlatform = process.platform === 'win32' ? ('win32' as const) : ('darwin' as const);
afterEach(() => {
  productionResourceCleanupPolicy.run(
    'lifecycle artifact fixture cleanup failed',
    roots.map(() => () => rmSync(roots.pop()!, { recursive: true, force: true })),
  );
});

function installEntries(operationId: string, marker: string) {
  const service = Buffer.from(marker, 'utf8');
  const plan = Buffer.from(canonicalJsonScj1({ schema: 'LIFECYCLE_ACTION_PLAN_V1', actions: [] }, Error));
  const serviceRef = {
    path: 'service.bin',
    contentSchema: 'LIFECYCLE_ACTION_STATE_BYTES_V1',
    bytes: service.length,
    sha256: createHash('sha256').update(service).digest('hex'),
  };
  const planRef = {
    path: 'cleanup.scj1',
    contentSchema: 'LIFECYCLE_ACTION_PLAN_V1',
    bytes: plan.length,
    sha256: createHash('sha256').update(plan).digest('hex'),
  };
  const facts = Buffer.from(
    canonicalJsonScj1(
      {
        schema: 'INSTALL_FACTS_V1',
        operationId,
        installMode: 'FRESH',
        targetPair: { marker },
        serviceDefinitionRef: serviceRef,
        createdCredentialRefs: [],
        cleanupPlanRef: planRef,
      },
      Error,
    ),
  );
  return [
    { path: 'cleanup.scj1', contentSchema: 'LIFECYCLE_ACTION_PLAN_V1', content: plan },
    { path: 'facts.scj1', contentSchema: 'INSTALL_FACTS_V1', content: facts },
    { path: 'service.bin', contentSchema: 'LIFECYCLE_ACTION_STATE_BYTES_V1', content: service },
  ] as const;
}

function fixture() {
  const installationRoot = mkdtempSync(join(tmpdir(), 'sapilume-operation-artifact-'));
  roots.push(installationRoot);
  const operationsRoot = join(installationRoot, 'operations');
  const operationId = randomUUID();
  const contents = installEntries(operationId, 'fixed');
  // Adverse cleanup fixtures must begin from the exact production owner. On
  // Windows chmod cannot create the protected owner-only DACL required here.
  const descriptor = publishLifecycleOperationArtifact({
    operationId,
    kind: 'INSTALL',
    operationsRoot,
    platform: hostPlatform,
    entries: contents,
  });
  return {
    operationId,
    operationsRoot,
    root: descriptor.root,
    manifestPath: descriptor.manifestPath,
    descriptor,
  };
}

describe('lifecycle operation artifact', () => {
  it('publishes the complete tree once and binds its descriptor', () => {
    const installationRoot = mkdtempSync(join(tmpdir(), 'sapilume-operation-publish-'));
    roots.push(installationRoot);
    const operationsRoot = join(installationRoot, 'operations');
    const operationId = randomUUID();
    const entries = installEntries(operationId, 'published');
    const descriptor = publishLifecycleOperationArtifact({
      operationId,
      kind: 'INSTALL',
      operationsRoot,
      platform: hostPlatform,
      entries,
    });
    expect(attestLifecycleOperationArtifact({ descriptor, operationId, kind: 'INSTALL', operationsRoot })).toHaveLength(3);
    expect(discoverLifecycleOperationArtifact({ operationId, kind: 'INSTALL', operationsRoot, platform: hostPlatform })).toEqual(descriptor);
    expect(
      publishLifecycleOperationArtifact({
        operationId,
        kind: 'INSTALL',
        operationsRoot,
        platform: hostPlatform,
        entries,
      }),
    ).toEqual(descriptor);
    expect(() =>
      publishLifecycleOperationArtifact({
        operationId,
        kind: 'INSTALL',
        operationsRoot,
        platform: hostPlatform,
        entries: installEntries(operationId, 'different'),
      }),
    ).toThrow(/different bytes/u);
  });

  it('attests the exhaustive immutable tree and removes it', () => {
    const value = fixture();
    expect(attestLifecycleOperationArtifact({ ...value, kind: 'INSTALL' })).toHaveLength(3);
    removeLifecycleOperationArtifact({ ...value, kind: 'INSTALL' });
    expect(() => attestLifecycleOperationArtifact({ ...value, kind: 'INSTALL' })).toThrow();
  });

  it('rejects changed or foreign entries before cleanup', () => {
    const value = fixture();
    writeFileSync(join(value.root, 'facts.scj1'), 'changed', { mode: 0o600 });
    expect(() => removeLifecycleOperationArtifact({ ...value, kind: 'INSTALL' })).toThrow(LifecycleOperationArtifactInvalid);
  });

  it('continues after entry deletion and after the manifest-last crash edge', () => {
    for (const prefix of [1, 2, 3]) {
      const partial = fixture();
      for (const path of ['cleanup.scj1', 'facts.scj1', 'service.bin'].slice(0, prefix)) unlinkSync(join(partial.root, path));
      expect(lifecycleOperationArtifactState({ ...partial, kind: 'INSTALL' })).toBe('CLEANING');
      removeLifecycleOperationArtifact({ ...partial, kind: 'INSTALL' });
    }

    const manifestLast = fixture();
    unlinkSync(join(manifestLast.root, 'facts.scj1'));
    unlinkSync(join(manifestLast.root, 'cleanup.scj1'));
    unlinkSync(join(manifestLast.root, 'service.bin'));
    unlinkSync(manifestLast.manifestPath);
    expect(lifecycleOperationArtifactState({ ...manifestLast, kind: 'INSTALL' })).toBe('CLEANING');
    removeLifecycleOperationArtifact({ ...manifestLast, kind: 'INSTALL' });
    expect(lifecycleOperationArtifactState({ ...manifestLast, kind: 'INSTALL' })).toBe('CLEANED');
  });

  it('refuses a manifest-less root that still contains any object', () => {
    const value = fixture();
    unlinkSync(value.manifestPath);
    expect(() => lifecycleOperationArtifactState({ ...value, kind: 'INSTALL' })).toThrow();
    expect(() => removeLifecycleOperationArtifact({ ...value, kind: 'INSTALL' })).toThrow(/lost its manifest before all entries/u);
  });

  it.skipIf(process.platform !== 'win32')('rejects a different owner-only empty root after the manifest disappears', () => {
    const value = fixture();
    renameSync(value.root, `${value.root}.retained`);
    const replacement = publishLifecycleOperationArtifact({
      operationId: value.operationId,
      operationsRoot: value.operationsRoot,
      kind: 'INSTALL',
      platform: hostPlatform,
      entries: installEntries(value.operationId, 'replacement'),
    });
    for (const name of ['cleanup.scj1', 'facts.scj1', 'service.bin', 'manifest.scj1']) unlinkSync(join(replacement.root, name));
    expect(lifecycleOperationArtifactState({ ...value, descriptor: replacement, kind: 'INSTALL' })).toBe('CLEANING');
    expect(() => lifecycleOperationArtifactState({ ...value, kind: 'INSTALL' })).toThrow(LifecycleOperationArtifactInvalid);
    expect(() => removeLifecycleOperationArtifact({ ...value, kind: 'INSTALL' })).toThrow(LifecycleOperationArtifactInvalid);
  });

  it('rejects placeholder facts even when their tree and digest are internally consistent', () => {
    const installationRoot = mkdtempSync(join(tmpdir(), 'sapilume-operation-placeholder-'));
    roots.push(installationRoot);
    const operationId = randomUUID();
    expect(() =>
      publishLifecycleOperationArtifact({
        operationId,
        kind: 'INSTALL',
        operationsRoot: join(installationRoot, 'operations'),
        platform: hostPlatform,
        entries: [
          {
            path: 'facts.scj1',
            contentSchema: 'INSTALL_FACTS_V1',
            content: Buffer.from(canonicalJsonScj1({ schema: 'INSTALL_FACTS_V1', value: 'fake-green' }, Error)),
          },
        ],
      }),
    ).toThrow(/exact operation contract/u);
  });
});
