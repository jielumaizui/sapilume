import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import type { CoreServiceController, CoreServiceDescriptor } from '@sapilume/agent-connector-bridge/core-service';
import { afterEach, describe, expect, it } from 'vitest';
import { openDatabase } from '../adapters/sqlite/database.js';
import type { SecureCredentialStore } from '../platform/platform-adapter.js';
import { runAllCleanups } from '../support/resource-cleanup.js';
import { CONNECTOR_BOOTSTRAP_SERVICE, CONTROL_CENTER_BOOTSTRAP_SERVICE } from './control-center-credential.js';
import { resolveInstallLayout } from './install-layout.js';
import { executeInstallationReset, planInstallationReset, type InstallationResetOwners } from './installation-reset.js';
import { legacyBootstrapCredentialAccount } from './legacy-credential-account.js';
import { installationLifecycleStoreCodec } from './installation-lifecycle-store.js';
import { LifecycleExternalEffectRegistry, type LifecycleExternalEffect, type LifecycleExternalEffectNativeOwner } from './lifecycle-external-effects.js';
import { lifecyclePayloadFixture } from '../test-support/installation-lifecycle-fixture.js';

const directories: string[] = [];

function temporaryParent(): string {
  const directory = mkdtempSync(join(tmpdir(), 'sapilume-installation-reset-'));
  directories.push(directory);
  return directory;
}

afterEach(() => {
  runAllCleanups(
    'installation reset fixture cleanup failed',
    directories
      .splice(0)
      .reverse()
      .map((directory) => () => rmSync(directory, { recursive: true, force: true })),
  );
});

const effectDigest = (objectRef: string): `sha256:${string}` => `sha256:${createHash('sha256').update(objectRef, 'utf8').digest('hex')}`;

class FakeEffectOwner implements LifecycleExternalEffectNativeOwner {
  readonly kind = 'codex-plugin' as const;
  current: LifecycleExternalEffect | null;
  failNextRemove = false;
  artifactPath: string | null = null;
  appliedArtifactBytes = '';

  constructor(readonly objectRef: string) {
    this.current = this.effect();
  }

  private effect(): LifecycleExternalEffect {
    return { kind: this.kind, objectRef: this.objectRef, definitionDigest: effectDigest(this.objectRef) };
  }

  plan(): Promise<LifecycleExternalEffect> {
    return Promise.resolve(this.effect());
  }

  apply(expected: LifecycleExternalEffect): Promise<void> {
    this.current = expected;
    if (this.artifactPath !== null) {
      mkdirSync(dirname(this.artifactPath), { recursive: true });
      writeFileSync(this.artifactPath, this.appliedArtifactBytes, { mode: 0o600 });
    }
    return Promise.resolve();
  }

  query(objectRef: string): Promise<LifecycleExternalEffect | null> {
    return Promise.resolve(this.current?.objectRef === objectRef ? this.current : null);
  }

  remove(): Promise<void> {
    this.current = null;
    if (this.artifactPath !== null) rmSync(this.artifactPath, { force: true });
    if (this.failNextRemove) {
      this.failNextRemove = false;
      return Promise.reject(new Error('injected external-effect removal failure'));
    }
    return Promise.resolve();
  }

  removeRetired(): Promise<void> {
    return this.remove();
  }
}

class FakeLauncher implements CoreServiceController {
  readonly serviceKind = 'macos-launch-agent' as const;
  readonly serviceId = 'com.sapilume.core';
  readonly definitionPath: string;
  installedDefinition: string | null = null;
  loaded = true;
  failNextInstall = false;

  constructor(definitionPath: string) {
    this.definitionPath = definitionPath;
  }

  renderDefinition(descriptor: CoreServiceDescriptor): string {
    // The real Windows service definition is Task XML, whose path text keeps
    // backslashes verbatim; JSON.stringify would escape them as \\ and break
    // the production prefix/suffix slice around the historical Node path.
    // Render as plain newline-joined text so installed bytes round-trip exactly.
    return [
      ...descriptor.programArguments,
      ...Object.entries(descriptor.environment)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([key, value]) => `${key}=${value}`),
      descriptor.stdoutPath,
      descriptor.stderrPath,
    ].join('\n');
  }

  readInstalledDefinition(): string | null {
    return this.installedDefinition;
  }

  install(descriptor: CoreServiceDescriptor): Promise<void> {
    this.installedDefinition = this.renderDefinition(descriptor);
    if (this.failNextInstall) {
      this.failNextInstall = false;
      this.loaded = false;
      return Promise.reject(new Error('injected disabled launchd bootstrap failure'));
    }
    this.loaded = true;
    return Promise.resolve();
  }

  kickstart(): Promise<void> {
    this.loaded = true;
    return Promise.resolve();
  }

  unload(descriptor: CoreServiceDescriptor): Promise<void> {
    if (this.installedDefinition !== this.renderDefinition(descriptor)) throw new Error('service definition changed');
    this.loaded = false;
    return Promise.resolve();
  }

  removeDefinition(descriptor: CoreServiceDescriptor): void {
    if (this.installedDefinition === this.renderDefinition(descriptor)) this.installedDefinition = null;
  }

  async uninstall(descriptor: CoreServiceDescriptor): Promise<void> {
    await this.unload(descriptor);
    this.installedDefinition = null;
  }

  isLoaded(): Promise<boolean> {
    return Promise.resolve(this.loaded);
  }

  loadedPid(): Promise<number | null> {
    return Promise.resolve(this.loaded ? 1234 : null);
  }

  ownsRuntime(): Promise<boolean> {
    return Promise.resolve(this.loaded);
  }

  uninstallRecoveryAction(): string {
    return 'reinstall exact fake definition';
  }
}

class NoReadCredentialStore implements SecureCredentialStore {
  readonly deleted: Array<{ service: string; account: string }> = [];
  failNextDelete = false;

  read(): Promise<string | null> {
    return Promise.reject(new Error('reset must not read secret bytes'));
  }

  create(): Promise<void> {
    return Promise.reject(new Error('reset must not create credentials'));
  }

  delete(service: string, account: string): Promise<void> {
    this.deleted.push({ service, account });
    if (this.failNextDelete) {
      this.failNextDelete = false;
      return Promise.reject(new Error('injected credential deletion failure'));
    }
    return Promise.resolve();
  }
}

function createRetiredProjectFixture(parent: string): {
  readonly owners: InstallationResetOwners;
  readonly effect: FakeEffectOwner;
  readonly launcher: FakeLauncher;
  readonly installedNodePath: string;
  readonly credentials: NoReadCredentialStore;
  readonly refs: readonly { service: string; account: string }[];
} {
  const home = join(parent, 'home');
  const dataDir = join(home, 'Library', 'Application Support', 'Sapilume');
  const layout = resolveInstallLayout(
    {
      HOME: home,
      CODEX_HOME: join(home, '.codex'),
      CLAUDE_CONFIG_DIR: join(home, '.claude'),
      OPENCODE_CONFIG_DIR: join(home, '.config', 'opencode'),
      HERMES_HOME: join(home, '.hermes'),
      CLINE_HOME: join(home, '.cline'),
      OPENCLAW_STATE_DIR: join(home, '.openclaw'),
      OPENCLAW_CONFIG_PATH: join(home, '.openclaw', 'openclaw.json'),
    },
    dataDir,
  );
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const installationId = randomUUID();
  const database = openDatabase(join(dataDir, 'sapilume.db'), 1_000);
  try {
    database.exec(`
      CREATE TABLE app_installations (
        installation_id TEXT PRIMARY KEY,
        control_center_port INTEGER NOT NULL,
        created_at_ms INTEGER NOT NULL
      );
      INSERT INTO app_installations VALUES ('${installationId}', 43119, 1);
      CREATE TABLE uc_projects (project_id TEXT PRIMARY KEY);
      CREATE TABLE uc_agent_registrations (agent_registration_id TEXT PRIMARY KEY, agent_type TEXT NOT NULL);
      CREATE TABLE uc_local_agent_bindings (
        binding_id TEXT PRIMARY KEY,
        agent_registration_id TEXT NOT NULL,
        keychain_account TEXT NOT NULL,
        secret_hash TEXT NOT NULL,
        status TEXT NOT NULL
      );
      CREATE TABLE uc_cognition_model_profiles (
        profile_id TEXT PRIMARY KEY,
        model_role TEXT NOT NULL,
        credential_ref TEXT,
        credential_fingerprint TEXT
      );
    `);
  } finally {
    database.close();
  }
  const account = legacyBootstrapCredentialAccount(realpathSync.native(dataDir));
  const refs = [
    { service: CONNECTOR_BOOTSTRAP_SERVICE, account },
    { service: CONTROL_CENTER_BOOTSTRAP_SERVICE, account },
  ].sort((left, right) => Buffer.compare(Buffer.from(left.service), Buffer.from(right.service)));
  writeFileSync(join(dataDir, 'installation.identity.json'), JSON.stringify({ schemaVersion: 1, installationId, credentialAccounts: refs }), {
    mode: 0o600,
  });

  const effect = new FakeEffectOwner(join(home, '.codex', 'plugin'));
  writeFileSync(
    join(dataDir, 'external-change-inventory.json'),
    JSON.stringify({
      version: 1,
      updatedAtMs: 1,
      entries: [
        { kind: effect.kind, objectRef: effect.objectRef, action: 'installed', revertAction: 'remove' },
        { kind: 'core-launch-agent', objectRef: layout.coreServiceDefinitionPath, action: 'installed', revertAction: 'remove' },
      ],
    }),
    { mode: 0o600 },
  );
  const launcher = new FakeLauncher(layout.coreServiceDefinitionPath);
  const installedNodePath = join(parent, 'historical-runtime', 'node');
  launcher.installedDefinition = launcher.renderDefinition({
    programArguments: [installedNodePath, layout.coreMainPath, 'serve', '--data-dir', layout.dataDir],
    environment: {},
    stdoutPath: join(layout.dataDir, 'logs', 'core.stdout.log'),
    stderrPath: join(layout.dataDir, 'logs', 'core.stderr.log'),
  });
  const credentials = new NoReadCredentialStore();
  return {
    owners: {
      layout,
      defaultDataDir: dataDir,
      launcher,
      credentials,
      legacyExternalEffects: new LifecycleExternalEffectRegistry([effect]),
      managedExternalEffects: new LifecycleExternalEffectRegistry([]),
    },
    effect,
    launcher,
    installedNodePath,
    credentials,
    refs,
  };
}

describe('installation reset', () => {
  it('plans the exact default installation, native-owner cleanup denominator, and recovery path without reading secrets', async () => {
    const fixture = createRetiredProjectFixture(temporaryParent());

    const first = await planInstallationReset(fixture.owners);
    const second = await planInstallationReset(fixture.owners);

    expect(first).toEqual(second);
    expect(first.sourceFamily).toBe('retired-project-family');
    expect(first.installationId).toMatch(/^[0-9a-f-]{36}$/u);
    expect(first.files.map(({ path }) => path)).toEqual(['external-change-inventory.json', 'installation.identity.json', 'sapilume.db']);
    expect(first.credentialRefs).toEqual(fixture.refs);
    expect(first.externalEffects).toEqual([fixture.effect.current]);
    expect(first.service.present).toBe(true);
    expect(first.service.programExecutable).toBe(fixture.installedNodePath);
    expect(first.nextState).toBe('READY_FOR_FRESH_INSTALL');
    expect(first.planDigest).toMatch(/^sha256:[a-f0-9]{64}$/u);
    expect(first.recoveryDirectory).toBe(join(dirname(first.dataDir), `${basename(first.dataDir)}.reset-recovery-${first.planDigest.slice('sha256:'.length)}`));
    expect(first.stagingDirectory).toBe(join(dirname(first.dataDir), `.${basename(first.dataDir)}.reset-staging-${first.planDigest.slice('sha256:'.length)}`));
  });

  it('rejects a retired service whose bytes differ anywhere except the installation-time Node executable', async () => {
    const fixture = createRetiredProjectFixture(temporaryParent());
    fixture.launcher.installedDefinition = fixture.launcher.renderDefinition({
      programArguments: [fixture.installedNodePath, `${fixture.owners.layout.coreMainPath}.foreign`, 'serve', '--data-dir', fixture.owners.layout.dataDir],
      environment: {},
      stdoutPath: join(fixture.owners.layout.dataDir, 'logs', 'core.stdout.log'),
      stderrPath: join(fixture.owners.layout.dataDir, 'logs', 'core.stderr.log'),
    });

    await expect(planInstallationReset(fixture.owners)).rejects.toThrow('installed native service definition is foreign or changed');
  });

  it('rejects a non-Node executable even when the rest of the retired service definition is exact', async () => {
    const fixture = createRetiredProjectFixture(temporaryParent());
    fixture.launcher.installedDefinition = fixture.launcher.renderDefinition({
      programArguments: [
        join(dirname(fixture.installedNodePath), 'python'),
        fixture.owners.layout.coreMainPath,
        'serve',
        '--data-dir',
        fixture.owners.layout.dataDir,
      ],
      environment: {},
      stdoutPath: join(fixture.owners.layout.dataDir, 'logs', 'core.stdout.log'),
      stderrPath: join(fixture.owners.layout.dataDir, 'logs', 'core.stderr.log'),
    });

    await expect(planInstallationReset(fixture.owners)).rejects.toThrow('installed native service program executable is invalid');
  });

  it('archives the exact old root, removes native effects and leaves one empty root ready for the existing install owner', async () => {
    const fixture = createRetiredProjectFixture(temporaryParent());
    const plan = await planInstallationReset(fixture.owners);

    const result = await executeInstallationReset({ ...fixture.owners, planDigest: plan.planDigest });

    expect(result).toEqual({ dataDir: plan.dataDir, recoveryDirectory: plan.recoveryDirectory, state: 'READY_FOR_FRESH_INSTALL' });
    expect(existsSync(join(plan.recoveryDirectory, 'installation-root', 'sapilume.db'))).toBe(true);
    expect(readFileSync(join(plan.recoveryDirectory, 'reset-plan.json'), 'utf8')).toContain(plan.planDigest);
    expect(readdirSync(plan.dataDir)).toEqual([]);
    expect(fixture.effect.current).toBeNull();
    expect(fixture.launcher.installedDefinition).toBeNull();
    expect(fixture.launcher.loaded).toBe(false);
    expect(fixture.credentials.deleted).toEqual(fixture.refs);
  });

  it('retries cleanup from the immutable saved plan after the irreversible credential boundary', async () => {
    const fixture = createRetiredProjectFixture(temporaryParent());
    const plan = await planInstallationReset(fixture.owners);
    fixture.credentials.failNextDelete = true;

    await expect(executeInstallationReset({ ...fixture.owners, planDigest: plan.planDigest })).rejects.toMatchObject({
      code: 'INSTALLATION_RESET_CLEANUP_INCOMPLETE',
    });
    expect(readdirSync(plan.dataDir)).toEqual([]);
    expect(existsSync(join(plan.recoveryDirectory, 'installation-root', 'sapilume.db'))).toBe(true);

    await expect(executeInstallationReset({ ...fixture.owners, planDigest: plan.planDigest })).resolves.toEqual({
      dataDir: plan.dataDir,
      recoveryDirectory: plan.recoveryDirectory,
      state: 'READY_FOR_FRESH_INSTALL',
    });
    expect(fixture.credentials.deleted).toEqual([fixture.refs[0], ...fixture.refs]);
  });

  it('restores the old root, service and partially removed effects before any credential deletion', async () => {
    const fixture = createRetiredProjectFixture(temporaryParent());
    const plan = await planInstallationReset(fixture.owners);
    fixture.effect.failNextRemove = true;

    await expect(executeInstallationReset({ ...fixture.owners, planDigest: plan.planDigest })).rejects.toThrow('injected external-effect removal failure');

    expect(existsSync(join(plan.dataDir, 'sapilume.db'))).toBe(true);
    expect(existsSync(plan.recoveryDirectory)).toBe(false);
    expect(fixture.effect.current).toEqual(plan.externalEffects[0]);
    expect(fixture.launcher.installedDefinition).not.toBeNull();
    expect(fixture.launcher.loaded).toBe(true);
    expect(fixture.credentials.deleted).toEqual([]);
  });

  it('restores the exact old root and preserves causal errors when effect removal and service rollback both fail', async () => {
    const fixture = createRetiredProjectFixture(temporaryParent());
    const artifactPath = join(fixture.owners.layout.dataDir, 'codex-marketplace', 'plugin.json');
    mkdirSync(dirname(artifactPath), { recursive: true });
    writeFileSync(artifactPath, 'retired marketplace bytes', { mode: 0o644 });
    fixture.effect.artifactPath = artifactPath;
    fixture.effect.appliedArtifactBytes = 'current marketplace bytes';
    const rootIdentity = statSync(fixture.owners.layout.dataDir, { bigint: true });
    const plan = await planInstallationReset(fixture.owners);
    fixture.effect.failNextRemove = true;
    fixture.launcher.failNextInstall = true;

    let failure: unknown;
    try {
      await executeInstallationReset({ ...fixture.owners, planDigest: plan.planDigest });
    } catch (error) {
      failure = error;
    }

    expect(failure).toMatchObject({ code: 'INSTALLATION_RESET_EXECUTION_FAILED' });
    expect(String(failure)).toContain('injected external-effect removal failure');
    expect(String(failure)).toContain('injected disabled launchd bootstrap failure');
    expect(readFileSync(artifactPath, 'utf8')).toBe('retired marketplace bytes');
    expect(statSync(fixture.owners.layout.dataDir, { bigint: true })).toMatchObject({ dev: rootIdentity.dev, ino: rootIdentity.ino });
    expect(existsSync(plan.recoveryDirectory)).toBe(false);
    expect(fixture.launcher.installedDefinition).not.toBeNull();
    expect(fixture.launcher.loaded).toBe(false);
    expect(fixture.credentials.deleted).toEqual([]);
  });

  it('recognizes the current global lifecycle owner without treating retired SQLite as a fallback', async () => {
    const fixture = createRetiredProjectFixture(temporaryParent());
    rmSync(fixture.owners.layout.dataDir, { recursive: true });
    mkdirSync(fixture.owners.layout.controlRoot, { recursive: true, mode: 0o700 });
    const payload = lifecyclePayloadFixture(fixture.owners.layout.installationRoot, 'RETAINED', {
      platform: 'darwin',
      arch: process.arch === 'x64' ? 'x64' : 'arm64',
    });
    writeFileSync(fixture.owners.layout.lifecycleStorePath, installationLifecycleStoreCodec.encode(payload), { mode: 0o600 });
    fixture.launcher.installedDefinition = null;
    fixture.launcher.loaded = false;

    const plan = await planInstallationReset(fixture.owners);

    expect(plan.sourceFamily).toBe('sapilume-global-v1');
    expect(plan.installationId).toBe(payload.launcherControl.installationId);
    expect(plan.service.present).toBe(false);
    expect(plan.credentialRefs).toEqual([]);
    expect(plan.externalEffects).toEqual([]);
  });
});
