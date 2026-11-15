import { createHash, randomUUID } from 'node:crypto';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as canonicalJson from '../support/canonical-json.js';
import { canonicalJsonScj1 } from '../support/canonical-json.js';
import { runAllCleanups } from '../support/resource-cleanup.js';
import { lifecyclePayloadFixture } from '../test-support/installation-lifecycle-fixture.js';
import { createInstallationFixtureRoot } from '../test-support/temporary-installation-root.js';
import {
  type InstallationLifecyclePayload,
  type InstallationLifecyclePayloadV1,
  InstallationLifecyclePayloadV1Schema,
  InstallationLifecyclePayloadV3Schema,
} from './installation-lifecycle-contract.js';
import { acquireInstallationLifecycleLock } from './installation-lifecycle-lock.js';
import {
  InstallationLifecycleStore,
  InstallationLifecycleStoreConflict,
  installationLifecycleStoreCodec,
  installationLifecycleStoreV3Codec,
} from './installation-lifecycle-store.js';
import { nativeLockDurability } from './native-lock-durability.js';

const roots: string[] = [];
const batons: ReturnType<typeof acquireInstallationLifecycleLock>[] = [];

function temporaryRoot(): string {
  const root = createInstallationFixtureRoot(join(tmpdir(), 'sapilume-lifecycle-store-'), roots);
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
  it('retains full canonical v2 and v3 envelope bytes with multibyte and escaped payload text', () => {
    const initial = payload('/isolated/中文😀');
    const v2 = {
      ...initial,
      launcherControl: {
        ...initial.launcherControl,
        applicationBarrier: { ...initial.launcherControl.applicationBarrier, reason: '中文😀\n"\\' },
      },
    };
    const v3 = InstallationLifecyclePayloadV3Schema.parse({
      ...v2,
      storeVersion: 3,
      coordinatorPayload: {
        ...v2.coordinatorPayload,
        schema: 'INSTALLATION_LIFECYCLE_COORDINATOR_V3',
        activePackageIdentity: null,
        packageHighwaters: [],
        trustHighwater: null,
      },
    });
    const fullEnvelope = (value: unknown): string =>
      canonicalJsonScj1({
        schema: 'INSTALLATION_LIFECYCLE_FILE_V1',
        schemaVersion: 1,
        payload: value,
        payloadSha256: createHash('sha256').update(canonicalJsonScj1(value), 'utf8').digest('hex'),
      });
    expect(installationLifecycleStoreCodec.encode(v2)).toBe(fullEnvelope(v2));
    expect(installationLifecycleStoreCodec.decode(fullEnvelope(v2))).toEqual(v2);
    expect(installationLifecycleStoreV3Codec.encode(v3)).toBe(fullEnvelope(v3));
    expect(installationLifecycleStoreV3Codec.decode(fullEnvelope(v3))).toEqual(v3);
    expect(() => installationLifecycleStoreCodec.decode(fullEnvelope({ ...v2, extra: true }))).toThrow('contract failed');
    expect(() => installationLifecycleStoreV3Codec.decode(fullEnvelope({ ...v3, extra: true }))).toThrow('contract failed');
  });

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

describe('current lifecycle read decoding', () => {
  it.each([2, 3] as const)('parses each freshly read v%s envelope once while retaining digest and revision checks', (version) => {
    const root = temporaryRoot();
    const path = join(root, 'installation-lifecycle.json');
    const initial = payload(root);
    const value =
      version === 2
        ? initial
        : InstallationLifecyclePayloadV3Schema.parse({
            ...initial,
            storeVersion: 3,
            coordinatorPayload: {
              ...initial.coordinatorPayload,
              schema: 'INSTALLATION_LIFECYCLE_COORDINATOR_V3',
              activePackageIdentity: null,
              packageHighwaters: [],
              trustHighwater: null,
            },
          });
    const encode = (next: typeof value): string =>
      next.storeVersion === 2 ? installationLifecycleStoreCodec.encode(next) : installationLifecycleStoreV3Codec.encode(next);
    writeFileSync(path, encode(value), { mode: 0o600 });
    const parse = vi.spyOn(canonicalJson, 'parseCanonicalJsonScj1');
    const store = new InstallationLifecycleStore(path);
    try {
      expect(store.read()).toEqual(value);
      expect(parse).toHaveBeenCalledTimes(1);
      parse.mockClear();
      const changed = { ...value, launcherControl: { ...value.launcherControl, storeRevision: 9 } };
      writeFileSync(path, encode(changed));
      expect(store.read()).toEqual(changed);
      expect(parse).toHaveBeenCalledTimes(1);
      parse.mockClear();
      const corrupt = JSON.parse(encode(changed));
      corrupt.payloadSha256 = '0'.repeat(64);
      writeFileSync(path, canonicalJsonScj1(corrupt));
      expect(() => store.read()).toThrow('payload digest does not match');
      expect(parse).toHaveBeenCalledTimes(1);
    } finally {
      parse.mockRestore();
    }
  });
});
