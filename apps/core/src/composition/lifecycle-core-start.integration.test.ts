import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { installationBootstrapCredentialAccountV2 } from '@sapilume/contracts/credential-account';
import { afterEach, describe, expect, it } from 'vitest';
import { openDatabase, type SqliteDatabase } from '../adapters/sqlite/database.js';
import { runMigrations } from '../adapters/sqlite/migrations.js';
import { FakePlatformAdapter, InMemorySecureCredentialStore } from '../platform/platform-adapter.js';
import { freePort } from '../test-support/core-start-fixture.js';
import { lifecyclePayloadFixture } from '../test-support/installation-lifecycle-fixture.js';
import { ISOLATED_AGENT_PROBES } from '../test-support/isolated-agent-probes.mjs';
import { createInstallationFixtureRoot } from '../test-support/temporary-installation-root.js';
import { CONNECTOR_BOOTSTRAP_SERVICE, CONTROL_CENTER_BOOTSTRAP_SERVICE } from './control-center-credential.js';
import { openControlCenter } from './control-center-launcher.js';
import { rootIdentityV1 } from './fs-target-discipline.js';
import type { InstallationLifecycleLockBaton } from './installation-lifecycle-lock.js';
import { acquireInstallationLifecycleLock } from './installation-lifecycle-lock.js';
import { InstallationLifecycleStore } from './installation-lifecycle-store.js';
import { nativeLockDurability } from './native-lock-durability.js';
import { defaultMigrationsDir } from './paths.js';
import { type RunningCore, startCore } from './root.js';

const roots: string[] = [];
const running: RunningCore[] = [];
const databases: SqliteDatabase[] = [];
const batons: InstallationLifecycleLockBaton[] = [];
afterEach(async () => {
  const failures: unknown[] = [];
  for (const core of running.splice(0).reverse()) {
    try {
      await core.close();
    } catch (error) {
      failures.push(error);
    }
  }
  for (const database of databases.splice(0).reverse()) {
    try {
      if (database.isOpen) database.close();
    } catch (error) {
      failures.push(error);
    }
  }
  for (const baton of batons.splice(0).reverse()) {
    try {
      if (baton.isHeld()) baton.release();
    } catch (error) {
      failures.push(error);
    }
  }
  for (const root of roots.splice(0).reverse()) {
    try {
      rmSync(root, { recursive: true, force: true });
    } catch (error) {
      failures.push(error);
    }
  }
  if (failures.length > 0) throw new AggregateError(failures, 'lifecycle Core startup fixture cleanup failed');
});

function closeTrackedDatabase(database: SqliteDatabase): void {
  database.close();
  const index = databases.indexOf(database);
  if (index >= 0) databases.splice(index, 1);
}

async function closeTrackedCore(core: RunningCore): Promise<void> {
  await core.close();
  const index = running.indexOf(core);
  if (index >= 0) running.splice(index, 1);
}

function releaseTrackedBaton(baton: InstallationLifecycleLockBaton): void {
  baton.release();
  const index = batons.indexOf(baton);
  if (index >= 0) batons.splice(index, 1);
}

describe('lifecycle-owned Core startup', () => {
  it('opens only the stored data generation and exact SQLite binding under the held control lock', async () => {
    const installationRoot = createInstallationFixtureRoot(join(tmpdir(), 'sapilume-lifecycle-core-'), roots);
    const controlRoot = join(installationRoot, 'control');
    mkdirSync(controlRoot, { recursive: true, mode: 0o700 });
    const initial = lifecyclePayloadFixture(installationRoot, 'ACTIVE');
    if (initial.launcherControl.installationState.mode !== 'ACTIVE') throw new Error('fixture is not active');
    const originalPair = initial.launcherControl.installationState.activePair;
    mkdirSync(join(originalPair.executableRoot, 'control-center'), { recursive: true, mode: 0o700 });
    mkdirSync(join(originalPair.executableRoot, 'core'), { recursive: true, mode: 0o700 });
    mkdirSync(originalPair.dataDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(originalPair.executableRoot, 'control-center', 'index.html'), '<div id="root"></div>', {
      mode: 0o600,
    });
    writeFileSync(join(originalPair.executableRoot, 'core', 'diagnostic-sqlite-child.mjs'), 'export {};\n', {
      mode: 0o600,
    });
    const pair = {
      ...originalPair,
      executableRootIdentity: rootIdentityV1(originalPair.executableRoot, Error, 'darwin'),
      dataDirIdentity: rootIdentityV1(originalPair.dataDir, Error, 'darwin'),
    };
    const port = await freePort();
    const credentialAccount = installationBootstrapCredentialAccountV2(initial.launcherControl.installationId);
    const credentialRefs = [
      { service: CONNECTOR_BOOTSTRAP_SERVICE, account: credentialAccount },
      { service: CONTROL_CENTER_BOOTSTRAP_SERVICE, account: credentialAccount },
    ].sort((left, right) => Buffer.compare(Buffer.from(left.service), Buffer.from(right.service)));
    const payload = {
      ...initial,
      launcherControl: {
        ...initial.launcherControl,
        controlCenterPort: port,
        installationState: { mode: 'ACTIVE' as const, activePair: pair, retainedDataGeneration: null },
      },
      coordinatorPayload: { ...initial.coordinatorPayload, credentialRefs },
    };
    const database = openDatabase(join(pair.dataDir, 'sapilume.db'), 5_000);
    databases.push(database);
    runMigrations(database, defaultMigrationsDir);
    database.run(
      `INSERT INTO app_installations
         (installation_id, control_center_port, created_at_ms, data_generation_id, active_pair_binding_id)
       VALUES (?, ?, ?, ?, ?)`,
      payload.launcherControl.installationId,
      port,
      1,
      pair.dataGenerationId,
      pair.activePairBindingId,
    );
    closeTrackedDatabase(database);

    const baton = acquireInstallationLifecycleLock(controlRoot, 'CORE', nativeLockDurability);
    batons.push(baton);
    const storePath = join(controlRoot, 'installation-lifecycle.json');
    const lifecycleStore = new InstallationLifecycleStore(storePath);
    lifecycleStore.create(payload, baton);
    lifecycleStore.migrateV2ToV3(0, baton);
    const credentials = new InMemorySecureCredentialStore();
    await Promise.all(credentialRefs.map(({ service, account }) => credentials.create(service, account, 'isolated-lifecycle-bootstrap-secret-0001')));
    const platform = new FakePlatformAdapter(pair.dataDir, credentials);
    const core = await startCore({
      ...ISOLATED_AGENT_PROBES,
      platform,
      autoOpen: false,
      lifecycle: {
        installationRoot,
        controlRoot,
        storePath,
        installationId: payload.launcherControl.installationId,
        controlCenterPort: port,
        pair,
        baton,
        activate: async () => true,
      },
    });
    running.push(core);
    // Liveness is probed over the sanctioned direct-loopback path (the DNS-
    // rebinding guard admits 127.0.0.1 for /health/live). The canonical
    // per-installation .localhost origin is still asserted below via
    // openControlCenter; Windows Server CI resolvers do not resolve arbitrary
    // *.localhost names, which would make this probe OS-build dependent.
    const healthUrl = new URL('/health/live', core.url);
    if (process.platform === 'win32') healthUrl.hostname = '127.0.0.1';
    expect((await fetch(healthUrl)).status).toBe(200);
    const runtimeRoot = join(controlRoot, 'runtime');
    expect(existsSync(join(runtimeRoot, 'control-center.runtime.json'))).toBe(true);
    expect(existsSync(join(pair.dataDir, 'control-center.runtime.json'))).toBe(false);
    await expect(openControlCenter({ runtimeRoot }, platform)).resolves.toMatchObject({
      canonicalUrl: core.url,
    });
    expect(baton.isHeld()).toBe(true);
    const stored = new InstallationLifecycleStore(storePath).read();
    expect(stored?.storeVersion).toBe(3);
    expect(stored?.coordinatorPayload.credentialRefs).toEqual(credentialRefs);
    await closeTrackedCore(core);
    expect(baton.isHeld()).toBe(true);
    releaseTrackedBaton(baton);
  });
});
