import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { canonicalJsonScj1 } from '../support/canonical-json.js';
import type { InstallationLifecyclePayloadV1 } from './installation-lifecycle-contract.js';
import { lifecyclePayloadFixture } from '../test-support/installation-lifecycle-fixture.js';
import { acquireInstallationLifecycleLock } from './installation-lifecycle-lock.js';
import { nativeLockDurability } from './native-lock-durability.js';
import {
  InstallationLifecycleStore,
  InstallationLifecycleStoreConflict,
  installationLifecycleStoreCodec,
} from './installation-lifecycle-store.js';

const roots: string[] = [];

function temporaryRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'sapilume-lifecycle-store-'));
  roots.push(root);
  return root;
}

afterEach(() => {
  while (roots.length > 0) rmSync(roots.pop()!, { recursive: true, force: true });
});

const payload = lifecyclePayloadFixture;

describe('InstallationLifecycleStore', () => {
  it('publishes one exact SCJ1 envelope and performs revision CAS through the same owner', () => {
    const root = temporaryRoot();
    const path = join(root, 'installation-lifecycle.json');
    const store = new InstallationLifecycleStore(path);
    const initial = payload(root);
    const baton = acquireInstallationLifecycleLock(root, 'INSTALLER', nativeLockDurability);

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
    expect(() => store.compareAndSwap(1, baton, (current) => ({
      ...current,
      launcherControl: { ...current.launcherControl, storeRevision: 2 },
    }))).toThrow('matching held lifecycle lock baton');
  });

  it('rejects unknown fields, digest drift, noncanonical bytes and skipped revisions', () => {
    const root = temporaryRoot();
    const path = join(root, 'installation-lifecycle.json');
    const store = new InstallationLifecycleStore(path);
    const initial = payload(root);
    const baton = acquireInstallationLifecycleLock(root, 'INSTALLER', nativeLockDurability);
    store.create(initial, baton);

    expect(() => installationLifecycleStoreCodec.encode({ ...initial, extra: true } as InstallationLifecyclePayloadV1)).toThrow('contract failed');
    expect(() => store.compareAndSwap(0, baton, (current) => ({
      ...current,
      launcherControl: { ...current.launcherControl, storeRevision: 2 },
    }))).toThrow('advance store revision exactly once');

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
    expect(() => installationLifecycleStoreCodec.encode({
      ...initial,
      launcherControl: {
        ...initial.launcherControl,
        operationControl: { operationId: randomUUID(), kindToken: 'INSTALL', status: 'RUNNING', updatedAtMs: 1 },
      },
    })).toThrow('operation control and coordinator operation disagree');
  });
});
