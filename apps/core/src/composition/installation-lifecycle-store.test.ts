import { runAllCleanups } from '../support/resource-cleanup.js';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { canonicalJsonScj1 } from '../support/canonical-json.js';
import {
  InstallationLifecyclePayloadV1Schema,
  type InstallationLifecyclePayload,
  type InstallationLifecyclePayloadV1,
} from './installation-lifecycle-contract.js';
import { lifecyclePayloadFixture } from '../test-support/installation-lifecycle-fixture.js';
import { acquireInstallationLifecycleLock } from './installation-lifecycle-lock.js';
import { nativeLockDurability } from './native-lock-durability.js';
import { InstallationLifecycleStore, InstallationLifecycleStoreConflict, installationLifecycleStoreCodec } from './installation-lifecycle-store.js';

const roots: string[] = [];
const batons: ReturnType<typeof acquireInstallationLifecycleLock>[] = [];

function temporaryRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'sapilume-lifecycle-store-'));
  roots.push(root);
  return root;
}

afterEach(() => {
  if (process.platform === 'win32') {
    runAllCleanups('lifecycle store fixture cleanup failed', [
      ...batons
        .splice(0)
        .reverse()
        .map((baton) => () => baton.release()),
      ...roots
        .splice(0)
        .reverse()
        .map((root) => () => rmSync(root, { recursive: true, force: true })),
    ]);
    return;
  }
  batons.length = 0;
  while (roots.length > 0) rmSync(roots.pop()!, { recursive: true, force: true });
});

const payload = lifecyclePayloadFixture;

function v1Bytes(current: InstallationLifecyclePayload, patch?: (value: InstallationLifecyclePayloadV1) => InstallationLifecyclePayloadV1): string {
  const legacy = InstallationLifecyclePayloadV1Schema.parse({
    ...current,
    storeVersion: 1,
    coordinatorPayload: { ...current.coordinatorPayload, schema: 'INSTALLATION_LIFECYCLE_COORDINATOR_V1' },
  });
  const payloadValue = InstallationLifecyclePayloadV1Schema.parse(patch?.(legacy) ?? legacy);
  const payloadScj1 = canonicalJsonScj1(payloadValue);
  return canonicalJsonScj1({
    schema: 'INSTALLATION_LIFECYCLE_FILE_V1',
    schemaVersion: 1,
    payload: payloadValue,
    payloadSha256: createHash('sha256').update(Buffer.from(payloadScj1, 'utf8')).digest('hex'),
  });
}

describe('InstallationLifecycleStore', () => {
  it('publishes one exact SCJ1 envelope and performs revision CAS through the same owner', () => {
    const root = temporaryRoot();
    const path = join(root, 'installation-lifecycle.json');
    const store = new InstallationLifecycleStore(path);
    const initial = payload(root);
    const baton = acquireInstallationLifecycleLock(root, 'INSTALLER', nativeLockDurability);
    batons.push(baton);

    expect(store.create(initial, baton)).toEqual(initial);
    const exactBytes = readFileSync(path, 'utf8');
    expect(installationLifecycleStoreCodec.decode(exactBytes)).toEqual(initial);
    const changed = store.compareAndSwap(0, baton, (current) => ({
      ...current,
      launcherControl: {
        ...current.launcherControl,
        storeRevision: 1,
        operationalHealth: 'REPAIR_REQUIRED',
      },
    }));
    expect(changed.launcherControl).toMatchObject({ storeRevision: 1, operationalHealth: 'REPAIR_REQUIRED' });
    expect(() => store.compareAndSwap(0, baton, (current) => current)).toThrow(InstallationLifecycleStoreConflict);
    baton.release();
    expect(() =>
      store.compareAndSwap(1, baton, (current) => ({
        ...current,
        launcherControl: { ...current.launcherControl, storeRevision: 2 },
      })),
    ).toThrow('matching held lifecycle lock baton');
  });

  it('rejects unknown fields, digest drift, noncanonical bytes and skipped revisions', () => {
    const root = temporaryRoot();
    const path = join(root, 'installation-lifecycle.json');
    const store = new InstallationLifecycleStore(path);
    const initial = payload(root);
    const baton = acquireInstallationLifecycleLock(root, 'INSTALLER', nativeLockDurability);
    batons.push(baton);
    store.create(initial, baton);

    expect(() => installationLifecycleStoreCodec.encode({ ...initial, extra: true } as InstallationLifecyclePayload)).toThrow('contract failed');
    expect(() =>
      store.compareAndSwap(0, baton, (current) => ({
        ...current,
        launcherControl: { ...current.launcherControl, storeRevision: 2 },
      })),
    ).toThrow('advance store revision exactly once');

    const bytes = readFileSync(path, 'utf8');
    const envelope = JSON.parse(bytes) as { payloadSha256: string };
    envelope.payloadSha256 = `${envelope.payloadSha256[0] === '0' ? '1' : '0'}${envelope.payloadSha256.slice(1)}`;
    writeFileSync(path, canonicalJsonScj1(envelope));
    expect(() => store.read()).toThrow('payload digest');
    writeFileSync(path, bytes);
    baton.release();
    writeFileSync(path, `${bytes} `);
    expect(() => store.read()).toThrow('SCJ1');
  });

  it('rejects operation-control disagreement instead of preserving a second status owner', () => {
    const root = temporaryRoot();
    const initial = payload(root);
    expect(() =>
      installationLifecycleStoreCodec.encode({
        ...initial,
        launcherControl: {
          ...initial.launcherControl,
          operationControl: { operationId: randomUUID(), kindToken: 'INSTALL', status: 'RUNNING', updatedAtMs: 1 },
        },
      }),
    ).toThrow('operation control and coordinator operation disagree');
  });

  it('migrates a fully valid idle v1 store to v2 with one revision CAS and no dual reader', () => {
    const root = temporaryRoot();
    const path = join(root, 'installation-lifecycle.json');
    const legacy = v1Bytes(payload(root, 'ACTIVE'));
    writeFileSync(path, legacy, { mode: 0o600 });
    const baton = acquireInstallationLifecycleLock(root, 'INSTALLER', nativeLockDurability);
    batons.push(baton);
    const store = new InstallationLifecycleStore(path);

    const migrated = store.migrateV1ToV2(0, baton);
    expect(migrated).toMatchObject({ storeVersion: 2, launcherControl: { storeRevision: 1 } });
    expect(migrated.coordinatorPayload.schema).toBe('INSTALLATION_LIFECYCLE_COORDINATOR_V2');
    expect(() => store.migrateV1ToV2(0, baton)).toThrow('v1 file contract failed');
    expect(readFileSync(path, 'utf8')).not.toBe(legacy);
    baton.release();
  });

  it('migrates only an idle v2 store to v3 and initializes package trust state exactly once', () => {
    const root = temporaryRoot();
    const path = join(root, 'installation-lifecycle.json');
    const store = new InstallationLifecycleStore(path);
    const baton = acquireInstallationLifecycleLock(root, 'INSTALLER', nativeLockDurability);
    batons.push(baton);
    const initial = payload(root, 'ACTIVE');
    store.create(initial, baton);

    const migrated = store.migrateV2ToV3(0, baton);

    expect(migrated).toMatchObject({
      storeVersion: 3,
      launcherControl: { storeRevision: 1 },
      coordinatorPayload: {
        schema: 'INSTALLATION_LIFECYCLE_COORDINATOR_V3',
        activePackageIdentity: null,
        packageHighwaters: [],
        trustHighwater: null,
      },
    });
    expect(store.readV3()).toEqual(migrated);
    expect(store.read()).toEqual(migrated);
    expect(() => store.migrateV2ToV3(1, baton)).toThrow('v2 file contract failed');
    const changed = store.compareAndSwap(1, baton, (current) => ({
      ...current,
      launcherControl: { ...current.launcherControl, storeRevision: 2, operationalHealth: 'REPAIR_REQUIRED' },
    }));
    expect(changed).toMatchObject({
      storeVersion: 3,
      launcherControl: { storeRevision: 2, operationalHealth: 'REPAIR_REQUIRED' },
      coordinatorPayload: { schema: 'INSTALLATION_LIFECYCLE_COORDINATOR_V3' },
    });
    baton.release();
  });

  it('leaves an active v2 operation byte-for-byte unchanged at the v3 migration boundary', () => {
    const root = temporaryRoot();
    const path = join(root, 'installation-lifecycle.json');
    const store = new InstallationLifecycleStore(path);
    const baton = acquireInstallationLifecycleLock(root, 'INSTALLER', nativeLockDurability);
    batons.push(baton);
    const initial = payload(root, 'ACTIVE');
    const operationId = randomUUID();
    const activeV2: InstallationLifecyclePayload = {
      ...initial,
      launcherControl: {
        ...initial.launcherControl,
        operationControl: { operationId, kindToken: 'INSTALL', status: 'RUNNING', updatedAtMs: 1 },
      },
      coordinatorPayload: {
        ...initial.coordinatorPayload,
        currentOperation: {
          operationId,
          kind: 'INSTALL',
          phasePayload: {
            schema: 'INSTALL_PHASE_V1',
            phase: 'PREPARING',
            installMode: 'FRESH',
            baseStoreRevision: 0,
            operationArtifact: null,
            sourceStateRef: null,
            targetPairRef: null,
            serviceDefinitionDigest: null,
            activationReceipt: null,
            plannedIdentities: {
              pairId: randomUUID(),
              executableGenerationId: randomUUID(),
              dataGenerationId: randomUUID(),
              activePairBindingId: 'binding',
            },
          },
        },
      },
    };
    const exact = installationLifecycleStoreCodec.encode(activeV2);
    writeFileSync(path, exact, { mode: 0o600 });

    expect(() => store.migrateV2ToV3(0, baton)).toThrow('requires no current lifecycle operation');
    expect(readFileSync(path, 'utf8')).toBe(exact);
    baton.release();
  });

  it('leaves v1 bytes exact when migration sees a revision conflict, current operation or malformed contract', () => {
    const root = temporaryRoot();
    const path = join(root, 'installation-lifecycle.json');
    const store = new InstallationLifecycleStore(path);
    const baton = acquireInstallationLifecycleLock(root, 'INSTALLER', nativeLockDurability);
    batons.push(baton);
    const initial = payload(root, 'ACTIVE');

    const revisionConflict = v1Bytes(initial);
    writeFileSync(path, revisionConflict, { mode: 0o600 });
    expect(() => store.migrateV1ToV2(4, baton)).toThrow(InstallationLifecycleStoreConflict);
    expect(readFileSync(path, 'utf8')).toBe(revisionConflict);

    const operationId = randomUUID();
    const withOperation = v1Bytes(initial, (value) => ({
      ...value,
      launcherControl: {
        ...value.launcherControl,
        applicationBarrier: { mode: 'CLOSED', revision: 1, reason: 'REPAIR', sinceMs: 2 },
        operationControl: { operationId, kindToken: 'REPAIR', status: 'RUNNING', updatedAtMs: 2 },
      },
      coordinatorPayload: {
        ...value.coordinatorPayload,
        currentOperation: {
          operationId,
          kind: 'REPAIR',
          phasePayload: {
            schema: 'REPAIR_PHASE_V1',
            phase: 'PREPARING',
            baseStoreRevision: 0,
            operationArtifact: null,
            repairScope: ['SERVICE'],
            expectedPairRef: {
              pairId: value.launcherControl.installationState.mode === 'ACTIVE' ? value.launcherControl.installationState.activePair.pairId : randomUUID(),
              pairSha256: 'a'.repeat(64),
            },
          },
        },
      },
    }));
    writeFileSync(path, withOperation, { mode: 0o600 });
    expect(() => store.migrateV1ToV2(0, baton)).toThrow('requires no current lifecycle operation');
    expect(readFileSync(path, 'utf8')).toBe(withOperation);

    const malformed = withOperation.replace('REPAIR_PHASE_V1', 'REPAIR_PHASE_V0');
    writeFileSync(path, malformed, { mode: 0o600 });
    expect(() => store.migrateV1ToV2(0, baton)).toThrow();
    expect(readFileSync(path, 'utf8')).toBe(malformed);
    baton.release();
  });
});
