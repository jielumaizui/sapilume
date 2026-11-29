import { createHash, randomUUID } from 'node:crypto';
import { closeSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import type { CoreServiceController, CoreServiceDescriptor } from '@sapilume/agent-connector-bridge/core-service';
import * as resetSafeFiles from '@sapilume/agent-connector-bridge/safe-files';
import { secureNativeFiles } from '@sapilume/agent-connector-bridge/secure-native-files';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { openDatabase } from '../adapters/sqlite/database.js';
import type { SecureCredentialStore } from '../platform/platform-adapter.js';
import { canonicalJsonScj1 } from '../support/canonical-json.js';
import { runAllCleanups } from '../support/resource-cleanup.js';
import { lifecyclePayloadFixture } from '../test-support/installation-lifecycle-fixture.js';
import { CONNECTOR_BOOTSTRAP_SERVICE, CONTROL_CENTER_BOOTSTRAP_SERVICE } from './control-center-credential.js';
import { acquireCoreInstanceLock } from './core-instance-lock.js';
import { resolveInstallLayout } from './install-layout.js';
import { acquireInstallationLifecycleLock } from './installation-lifecycle-lock.js';
import { installationLifecycleStoreCodec } from './installation-lifecycle-store.js';
import { executeInstallationReset, planInstallationReset } from './installation-reset.js';
import type { InstallationResetOwners } from './installation-reset-contract.js';
import { legacyBootstrapCredentialAccount } from './legacy-credential-account.js';
import { type LifecycleExternalEffect, type LifecycleExternalEffectNativeOwner, LifecycleExternalEffectRegistry } from './lifecycle-external-effects.js';
import { nativeLockDurability } from './native-lock-durability.js';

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

  async restoreAfterReset(descriptor: CoreServiceDescriptor, wasLoaded: boolean): Promise<void> {
    const expected = this.renderDefinition(descriptor);
    if (
      (this.installedDefinition !== null && this.installedDefinition !== expected) ||
      (this.loaded && (!wasLoaded || this.installedDefinition !== expected))
    ) {
      throw new Error('service changed during rollback');
    }
    this.installedDefinition = expected;
    if (wasLoaded && !this.loaded) await this.install(descriptor);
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

  isPresent(): boolean {
    return true;
  }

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
  it('finishes already-absent credentials without invoking a native delete or publishing its intent', async () => {
    const fixture = createRetiredProjectFixture(temporaryParent());
    const plan = await planInstallationReset(fixture.owners);
    vi.spyOn(fixture.credentials, 'isPresent').mockReturnValue(false);
    const replace = resetSafeFiles.replaceUtf8RegularFileIfExact;
    const writes = vi.spyOn(resetSafeFiles, 'replaceUtf8RegularFileIfExact').mockImplementation((path, before, after) => {
      if (path === join(plan.recoveryDirectory, 'reset-progress.json')) expect(JSON.parse(after).pending?.kind).not.toBe('CREDENTIAL');
      replace(path, before, after);
    });
    try {
      await expect(executeInstallationReset({ ...fixture.owners, planDigest: plan.planDigest })).resolves.toMatchObject({ state: 'READY_FOR_FRESH_INSTALL' });
      expect(fixture.credentials.deleted).toEqual([]);
      expect(JSON.parse(readFileSync(join(plan.recoveryDirectory, 'reset-progress.json'), 'utf8'))).toMatchObject({
        complete: true,
        pending: null,
        credentialsRemoved: fixture.refs.length,
      });
    } finally {
      writes.mockRestore();
    }
  });

  it('keeps a failed credential presence lookup retryable without a mutation intent', async () => {
    const fixture = createRetiredProjectFixture(temporaryParent());
    const plan = await planInstallationReset(fixture.owners);
    const lookup = vi.spyOn(fixture.credentials, 'isPresent').mockImplementation(() => {
      throw new Error('synthetic metadata lookup failed');
    });
    await expect(executeInstallationReset({ ...fixture.owners, planDigest: plan.planDigest })).rejects.toThrow('synthetic metadata lookup failed');
    expect(fixture.credentials.deleted).toEqual([]);
    expect(JSON.parse(readFileSync(join(plan.recoveryDirectory, 'reset-progress.json'), 'utf8'))).toMatchObject({ pending: null, credentialsRemoved: 0 });
    lookup.mockReturnValue(false);
    await expect(executeInstallationReset({ ...fixture.owners, planDigest: plan.planDigest })).resolves.toMatchObject({ state: 'READY_FOR_FRESH_INSTALL' });
    expect(fixture.credentials.deleted).toEqual([]);
  });

  it('retains an unacknowledged external effect and preserves an identical replacement on reset retry', async () => {
    const fixture = createRetiredProjectFixture(temporaryParent());
    const plan = await planInstallationReset(fixture.owners);
    const apply = vi.spyOn(fixture.effect, 'apply');
    const replacement = fixture.effect.current!;
    const remove = fixture.effect.removeRetired.bind(fixture.effect);
    const mutation = vi.spyOn(fixture.effect, 'removeRetired').mockImplementationOnce(async () => {
      const progress = JSON.parse(readFileSync(join(plan.recoveryDirectory, 'reset-progress.json'), 'utf8'));
      expect(progress.planDigest).toBe(plan.planDigest);
      expect(progress.pending).toEqual({ kind: 'EFFECT', index: 0 });
      await remove();
      throw new Error('synthetic native result unknown after removal');
    });
    await expect(executeInstallationReset({ ...fixture.owners, planDigest: plan.planDigest })).rejects.toMatchObject({
      code: 'INSTALLATION_RESET_CLEANUP_INCOMPLETE',
    });
    expect(apply).not.toHaveBeenCalled();
    expect(fixture.effect.current).toBeNull();
    expect(readdirSync(plan.dataDir)).toEqual([]);
    expect(statSync(join(plan.recoveryDirectory, 'installation-root'), { bigint: true }).ino.toString()).toBe(plan.rootIdentity.ino);
    expect(fixture.credentials.deleted).toEqual([]);
    // Remove succeeded but its caller has no native outcome. The same definition
    // can now belong to another registration at the original name.
    fixture.effect.current = { ...replacement };
    await expect(executeInstallationReset({ ...fixture.owners, planDigest: plan.planDigest })).rejects.toThrow('native mutation retirement is unconfirmed');
    expect(mutation).toHaveBeenCalledTimes(1);
    expect(fixture.effect.current).toEqual(replacement);
    expect(apply).not.toHaveBeenCalled();
    expect(fixture.credentials.deleted).toEqual([]);
    expect(JSON.parse(readFileSync(join(plan.recoveryDirectory, 'reset-progress.json'), 'utf8')).pending).toEqual({ kind: 'EFFECT', index: 0 });
  });

  it('keeps forward-only recovery after an intent replacement reports failure after publication', async () => {
    const fixture = createRetiredProjectFixture(temporaryParent());
    const plan = await planInstallationReset(fixture.owners);
    const apply = vi.spyOn(fixture.effect, 'apply');
    const remove = vi.spyOn(fixture.effect, 'removeRetired');
    const replace = resetSafeFiles.replaceUtf8RegularFileIfExact;
    const write = vi.spyOn(resetSafeFiles, 'replaceUtf8RegularFileIfExact').mockImplementation((path, before, after) => {
      const result = replace(path, before, after);
      if (path === join(plan.recoveryDirectory, 'reset-progress.json') && JSON.parse(after).pending?.kind === 'EFFECT')
        throw new Error('synthetic durability failure after intent publication');
      return result;
    });
    try {
      await expect(executeInstallationReset({ ...fixture.owners, planDigest: plan.planDigest })).rejects.toMatchObject({
        code: 'INSTALLATION_RESET_CLEANUP_INCOMPLETE',
      });
      expect(apply).not.toHaveBeenCalled();
      expect(remove).not.toHaveBeenCalled();
      expect(readdirSync(plan.dataDir)).toEqual([]);
      expect(fixture.credentials.deleted).toEqual([]);
    } finally {
      write.mockRestore();
    }
    await expect(executeInstallationReset({ ...fixture.owners, planDigest: plan.planDigest })).rejects.toThrow('native mutation retirement is unconfirmed');
    expect(remove).not.toHaveBeenCalled();
  });

  it('retains both reset root locks until the native mutation process actually retires', async () => {
    const fixture = createRetiredProjectFixture(temporaryParent());
    const plan = await planInstallationReset(fixture.owners);
    let retire!: () => void;
    const settlement = new Promise<void>((resolve) => {
      retire = resolve;
    });
    vi.spyOn(fixture.effect, 'removeRetired').mockImplementationOnce(async () => {
      fixture.effect.current = null;
      throw Object.assign(new Error('synthetic native mutation remains alive'), { processSettlement: settlement });
    });
    const archive = join(plan.recoveryDirectory, 'installation-root');
    const enter = (path: string) => acquireCoreInstanceLock(path).release();
    try {
      await expect(executeInstallationReset({ ...fixture.owners, planDigest: plan.planDigest })).rejects.toMatchObject({
        code: 'INSTALLATION_RESET_CLEANUP_INCOMPLETE',
      });
      expect(() => enter(plan.dataDir)).toThrow();
      expect(() => enter(archive)).toThrow();
      expect(fixture.credentials.deleted).toEqual([]);
    } finally {
      retire();
      await settlement;
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    enter(plan.dataDir);
    enter(archive);
    await expect(executeInstallationReset({ ...fixture.owners, planDigest: plan.planDigest })).rejects.toThrow('native mutation retirement is unconfirmed');
    expect(fixture.credentials.deleted).toEqual([]);
  });

  it('refuses a completed native registration that reappears instead of deleting it on reset retry', async () => {
    const fixture = createRetiredProjectFixture(temporaryParent());
    const plan = await planInstallationReset(fixture.owners);
    const original = fixture.effect.current;
    fixture.credentials.failNextDelete = true;
    await expect(executeInstallationReset({ ...fixture.owners, planDigest: plan.planDigest })).rejects.toMatchObject({
      code: 'INSTALLATION_RESET_CLEANUP_INCOMPLETE',
    });
    fixture.effect.current = original;
    const remove = vi.spyOn(fixture.effect, 'removeRetired');
    const deleted = [...fixture.credentials.deleted];
    await expect(executeInstallationReset({ ...fixture.owners, planDigest: plan.planDigest })).rejects.toThrow(/reappeared/);
    expect(remove).not.toHaveBeenCalled();
    expect(fixture.effect.current).toEqual(original);
    expect(fixture.credentials.deleted).toEqual(deleted);
  });

  it.each(['managed', 'unmanaged'])('keeps the isolated authorized root intact while its %s child fence is occupied', async (kind) => {
    const fixture = createRetiredProjectFixture(temporaryParent());
    const owner = kind === 'managed' ? join(fixture.owners.layout.controlRoot, 'runtime') : fixture.owners.layout.dataDir;
    mkdirSync(owner, { recursive: true });
    const fd = secureNativeFiles.acquireProcessFence(join(realpathSync.native(owner), 'capability-runtime.fence'))!;
    try {
      const planned = await planInstallationReset(fixture.owners);
      await expect(executeInstallationReset({ ...fixture.owners, planDigest: planned.planDigest })).rejects.toThrow('CAPABILITY_CHILD_TERMINATION_UNCONFIRMED');
      expect(existsSync(planned.recoveryDirectory)).toBe(false);
      expect(existsSync(planned.stagingDirectory)).toBe(false);
      expect((await planInstallationReset(fixture.owners)).files).toEqual(planned.files);
      expect(fixture.effect.current).not.toBeNull();
    } finally {
      closeSync(fd);
    }
  });
  it('keeps the original root while a managed installer holds the inner lifecycle lock', async () => {
    const fixture = createRetiredProjectFixture(temporaryParent());
    const { layout } = fixture.owners;
    const baton = acquireInstallationLifecycleLock(layout.controlRoot, 'INSTALLER', nativeLockDurability);
    try {
      const plan = await planInstallationReset(fixture.owners);
      try {
        await expect(executeInstallationReset({ ...fixture.owners, planDigest: plan.planDigest })).rejects.toMatchObject({
          code: 'INSTALLATION_LIFECYCLE_IN_PROGRESS',
        });
        expect(fixture.credentials.deleted).toEqual([]);
        expect(statSync(plan.dataDir, { bigint: true }).ino.toString()).toBe(plan.rootIdentity.ino);
        expect(baton.isHeld()).toBe(true);
        expect(existsSync(plan.recoveryDirectory)).toBe(false);
      } finally {
        // A regressed writer can move this test's live lock. Restore its exact
        // directory before releasing it so a failed assertion cannot leak the fd.
        const archive = join(plan.recoveryDirectory, 'installation-root');
        if (existsSync(archive)) {
          renameSync(plan.dataDir, plan.stagingDirectory);
          renameSync(archive, plan.dataDir);
        }
      }
    } finally {
      baton.release();
    }
  });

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

  it.each(['recoveryDirectory', 'stagingDirectory'] as const)('preserves a foreign %s appearing after preflight', async (key) => {
    const fixture = createRetiredProjectFixture(temporaryParent());
    const plan = await planInstallationReset(fixture.owners);
    const original = fixture.launcher.unload.bind(fixture.launcher);
    vi.spyOn(fixture.launcher, 'unload').mockImplementationOnce(async (descriptor) => {
      await original(descriptor);
      if (!existsSync(plan[key])) mkdirSync(plan[key], { mode: 0o700 });
      writeFileSync(join(plan[key], 'sentinel'), 'foreign bytes');
    });
    await expect(executeInstallationReset({ ...fixture.owners, planDigest: plan.planDigest })).rejects.toThrow();
    expect(readFileSync(join(plan[key], 'sentinel'), 'utf8')).toBe('foreign bytes');
    expect(existsSync(join(plan.dataDir, 'sapilume.db'))).toBe(true);
    expect(fixture.credentials.deleted).toEqual([]);
    expect(fixture.launcher.loaded).toBe(true);
  });

  it.each(['populated', 'replaced'] as const)('keeps a %s fresh root and the archive on first-run effect failure', async (change) => {
    const fixture = createRetiredProjectFixture(temporaryParent());
    const plan = await planInstallationReset(fixture.owners);
    let replacement: ReturnType<typeof statSync> | undefined;
    vi.spyOn(fixture.effect, 'removeRetired').mockImplementationOnce(async () => {
      if (change === 'populated') writeFileSync(join(plan.dataDir, 'foreign'), 'new bytes');
      else {
        renameSync(plan.dataDir, plan.stagingDirectory);
        mkdirSync(plan.dataDir, { mode: 0o700 });
      }
      replacement = statSync(plan.dataDir);
      throw new Error('synthetic effect failed after publication');
    });
    await expect(executeInstallationReset({ ...fixture.owners, planDigest: plan.planDigest })).rejects.toThrow('synthetic effect failed after publication');
    expect(statSync(plan.dataDir).ino).toBe(replacement?.ino);
    if (change === 'populated') expect(readFileSync(join(plan.dataDir, 'foreign'), 'utf8')).toBe('new bytes');
    else expect(readdirSync(plan.dataDir)).toEqual([]);
    expect(statSync(join(plan.recoveryDirectory, 'installation-root'), { bigint: true }).ino.toString()).toBe(plan.rootIdentity.ino);
    expect(fixture.launcher.loaded).toBe(false);
    expect(fixture.credentials.deleted).toEqual([]);
  });

  it('stops credential deletion when a new file appears during successful service removal', async () => {
    const fixture = createRetiredProjectFixture(temporaryParent());
    const plan = await planInstallationReset(fixture.owners);
    const original = fixture.launcher.uninstall.bind(fixture.launcher);
    vi.spyOn(fixture.launcher, 'uninstall').mockImplementationOnce(async (descriptor) => {
      await original(descriptor);
      writeFileSync(join(plan.dataDir, 'foreign'), 'new bytes');
    });
    await expect(executeInstallationReset({ ...fixture.owners, planDigest: plan.planDigest })).rejects.toThrow();
    expect(readFileSync(join(plan.dataDir, 'foreign'), 'utf8')).toBe('new bytes');
    expect(fixture.credentials.deleted).toEqual([]);
    expect(existsSync(join(plan.recoveryDirectory, 'installation-root', 'sapilume.db'))).toBe(true);
  });

  it.each(['unload', 'uninstall', 'retry', 'orphaned registration'] as const)('refuses a loaded service without a PID after %s', async (phase) => {
    const fixture = createRetiredProjectFixture(temporaryParent());
    if (phase === 'orphaned registration') fixture.launcher.installedDefinition = null;
    const plan = await planInstallationReset(fixture.owners);
    if (phase === 'retry') {
      fixture.credentials.failNextDelete = true;
      await expect(executeInstallationReset({ ...fixture.owners, planDigest: plan.planDigest })).rejects.toMatchObject({
        code: 'INSTALLATION_RESET_CLEANUP_INCOMPLETE',
      });
      fixture.launcher.loaded = true;
    } else if (phase !== 'orphaned registration') {
      const original = fixture.launcher[phase].bind(fixture.launcher);
      vi.spyOn(fixture.launcher, phase).mockImplementationOnce(async (descriptor) => {
        await original(descriptor);
        fixture.launcher.loaded = true;
      });
    }
    vi.spyOn(fixture.launcher, 'loadedPid').mockResolvedValue(null);
    const before = [...fixture.credentials.deleted];
    await expect(executeInstallationReset({ ...fixture.owners, planDigest: plan.planDigest })).rejects.toThrow(/service/);
    expect(fixture.credentials.deleted).toEqual(before);
    if (phase === 'retry' || phase === 'uninstall') {
      expect(existsSync(join(plan.recoveryDirectory, 'installation-root', 'sapilume.db'))).toBe(true);
      expect(readdirSync(plan.dataDir)).toEqual([]);
    } else expect(existsSync(join(plan.dataDir, 'sapilume.db'))).toBe(true);
  });

  it('excludes a new Core at both names until first-run credential cleanup settles', async () => {
    const fixture = createRetiredProjectFixture(temporaryParent());
    const plan = await planInstallationReset(fixture.owners);
    const archive = join(plan.recoveryDirectory, 'installation-root');
    const enter = (path: string) => acquireCoreInstanceLock(path).release();
    const original = fixture.credentials.delete.bind(fixture.credentials);
    vi.spyOn(fixture.credentials, 'delete').mockImplementation(async (service, account) => {
      expect(() => enter(plan.dataDir)).toThrow();
      expect(() => enter(archive)).toThrow();
      await original(service, account);
    });
    await executeInstallationReset({ ...fixture.owners, planDigest: plan.planDigest });
    expect(fixture.credentials.deleted).toEqual(fixture.refs);
    expect(readdirSync(plan.dataDir)).toEqual([]);
    enter(plan.dataDir);
    enter(archive);
  });

  it('resumes an authorized saved inventory between one and eight MiB', { timeout: 30_000 }, async () => {
    const fixture = createRetiredProjectFixture(temporaryParent());
    const directory = join(fixture.owners.layout.dataDir, 'inventory-' + 'd'.repeat(150));
    mkdirSync(directory);
    for (let index = 0; index < 2_800; index++) writeFileSync(join(directory, 'f'.repeat(130) + index), '');
    const plan = await planInstallationReset(fixture.owners);
    fixture.credentials.failNextDelete = true;
    await expect(executeInstallationReset({ ...fixture.owners, planDigest: plan.planDigest })).rejects.toMatchObject({
      code: 'INSTALLATION_RESET_CLEANUP_INCOMPLETE',
    });
    const bytes = statSync(join(plan.recoveryDirectory, 'reset-plan.json')).size;
    expect(bytes).toBeGreaterThan(1024 * 1024);
    expect(bytes).toBeLessThan(8 * 1024 * 1024);
    await expect(executeInstallationReset({ ...fixture.owners, planDigest: plan.planDigest })).resolves.toMatchObject({ state: 'READY_FOR_FRESH_INSTALL' });
    expect(fixture.credentials.deleted).toEqual([fixture.refs[0], ...fixture.refs]);
  });

  it('rejects damaged saved-plan bytes even when lossy decoding reproduces the authorized digest', async () => {
    const fixture = createRetiredProjectFixture(temporaryParent());
    writeFileSync(join(fixture.owners.layout.dataDir, 'valid-\uFFFD'), '');
    const plan = await planInstallationReset(fixture.owners);
    fixture.credentials.failNextDelete = true;
    await expect(executeInstallationReset({ ...fixture.owners, planDigest: plan.planDigest })).rejects.toMatchObject({
      code: 'INSTALLATION_RESET_CLEANUP_INCOMPLETE',
    });
    const path = join(plan.recoveryDirectory, 'reset-plan.json');
    const bytes = readFileSync(path);
    const replacement = Buffer.from('\uFFFD');
    const offset = bytes.indexOf(replacement);
    expect(offset).toBeGreaterThan(0);
    writeFileSync(path, Buffer.concat([bytes.subarray(0, offset), Buffer.from([0xff]), bytes.subarray(offset + replacement.length)]));
    await expect(executeInstallationReset({ ...fixture.owners, planDigest: plan.planDigest })).rejects.toThrow(/UTF-8/);
    expect(fixture.credentials.deleted).toEqual([fixture.refs[0]]);
    expect(readdirSync(plan.dataDir)).toEqual([]);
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

  it.each(['retired-project-family', 'sapilume-global-v1'] as const)(
    'keeps the %s observation owner on saved-plan retry and stops before credentials when observation fails',
    async (family) => {
      const fixture = createRetiredProjectFixture(temporaryParent());
      let owners = fixture.owners;
      if (family === 'sapilume-global-v1') {
        rmSync(owners.layout.dataDir, { recursive: true });
        mkdirSync(owners.layout.controlRoot, { recursive: true, mode: 0o700 });
        const payload = lifecyclePayloadFixture(owners.layout.installationRoot, 'ACTIVE');
        writeFileSync(
          owners.layout.lifecycleStorePath,
          installationLifecycleStoreCodec.encode({
            ...payload,
            coordinatorPayload: { ...payload.coordinatorPayload, credentialRefs: [...fixture.refs], externalEffects: [fixture.effect.current!] },
          }),
          { mode: 0o600 },
        );
        fixture.launcher.installedDefinition = null;
        fixture.launcher.loaded = false;
        owners = { ...owners, managedExternalEffects: new LifecycleExternalEffectRegistry([fixture.effect]) };
      }
      const registry = family === 'retired-project-family' ? owners.legacyExternalEffects : owners.managedExternalEffects;
      const cleanup = vi.spyOn(registry, family === 'retired-project-family' ? 'removeRetired' : 'remove');
      const wrongCleanup = vi.spyOn(registry, family === 'retired-project-family' ? 'remove' : 'removeRetired');
      const plan = await planInstallationReset(owners);
      expect(plan.sourceFamily).toBe(family);
      fixture.credentials.failNextDelete = true;
      await expect(executeInstallationReset({ ...owners, planDigest: plan.planDigest })).rejects.toMatchObject({
        code: 'INSTALLATION_RESET_CLEANUP_INCOMPLETE',
      });
      const savedPlan = readFileSync(join(plan.recoveryDirectory, 'reset-plan.json'));
      const archivedRoot = join(plan.recoveryDirectory, 'installation-root');
      const archivedIdentity = statSync(archivedRoot, { bigint: true });
      const deleted = [...fixture.credentials.deleted];
      const nativeFailure = new Error('injected canonical cleanup failure on retry');
      const observation = vi.spyOn(registry, 'queryAbsent').mockRejectedValueOnce(nativeFailure);
      await expect(executeInstallationReset({ ...owners, planDigest: plan.planDigest })).rejects.toThrow(nativeFailure.message);
      expect(fixture.credentials.deleted).toEqual(deleted);
      expect(readdirSync(plan.dataDir)).toEqual([]);
      expect(statSync(archivedRoot, { bigint: true })).toMatchObject({ dev: archivedIdentity.dev, ino: archivedIdentity.ino });
      expect(readFileSync(join(plan.recoveryDirectory, 'reset-plan.json'))).toEqual(savedPlan);

      await expect(executeInstallationReset({ ...owners, planDigest: plan.planDigest })).resolves.toMatchObject({ state: 'READY_FOR_FRESH_INSTALL' });
      expect(cleanup).toHaveBeenCalledTimes(1);
      expect(observation).toHaveBeenCalled();
      expect(cleanup).toHaveBeenLastCalledWith(
        plan.externalEffects,
        {
          installationId: plan.installationId,
          ...(family === 'sapilume-global-v1' ? { nativeAssetsSourceRoot: join(archivedRoot, 'control', 'agent-assets') } : {}),
        },
        ...(family === 'sapilume-global-v1' && process.platform === 'darwin' ? [expect.any(Function)] : []),
      );
      expect(wrongCleanup).not.toHaveBeenCalled();
      expect(fixture.credentials.deleted).toEqual([...deleted, ...fixture.refs]);
      expect(fixture.effect.current).toBeNull();
      expect(readFileSync(join(plan.recoveryDirectory, 'reset-plan.json'))).toEqual(savedPlan);
    },
  );

  it.each(['managed', 'unmanaged'])('blocks saved-plan cleanup until the archived %s child has terminated', async (kind) => {
    const fixture = createRetiredProjectFixture(temporaryParent());
    const suffix = kind === 'managed' ? join('control', 'runtime') : '';
    const owner = join(fixture.owners.layout.dataDir, suffix);
    mkdirSync(owner, { recursive: true, mode: 0o700 });
    closeSync(secureNativeFiles.acquireProcessFence(join(realpathSync.native(owner), 'capability-runtime.fence'))!);
    const plan = await planInstallationReset(fixture.owners);
    fixture.credentials.failNextDelete = true;
    await expect(executeInstallationReset({ ...fixture.owners, planDigest: plan.planDigest })).rejects.toMatchObject({
      code: 'INSTALLATION_RESET_CLEANUP_INCOMPLETE',
    });
    const archivedRoot = join(plan.recoveryDirectory, 'installation-root');
    const fd = secureNativeFiles.acquireProcessFence(join(archivedRoot, suffix, 'capability-runtime.fence'))!;
    const deleted = [...fixture.credentials.deleted];
    try {
      await expect(executeInstallationReset({ ...fixture.owners, planDigest: plan.planDigest })).rejects.toThrow('CAPABILITY_CHILD_TERMINATION_UNCONFIRMED');
      expect(fixture.credentials.deleted).toEqual(deleted);
      expect(readdirSync(plan.dataDir)).toEqual([]);
      expect(existsSync(join(archivedRoot, '.sapilume-core.lock'))).toBe(false);
    } finally {
      closeSync(fd);
    }
    const originalDelete = fixture.credentials.delete.bind(fixture.credentials);
    const deletion = vi.spyOn(fixture.credentials, 'delete').mockImplementation(async (service, account) => {
      expect(() => acquireCoreInstanceLock(plan.dataDir)).toThrow();
      expect(() => acquireCoreInstanceLock(archivedRoot)).toThrow();
      await originalDelete(service, account);
    });
    try {
      await expect(executeInstallationReset({ ...fixture.owners, planDigest: plan.planDigest })).resolves.toMatchObject({ state: 'READY_FOR_FRESH_INSTALL' });
      expect(deletion).toHaveBeenCalledTimes(fixture.refs.length);
      expect(readdirSync(plan.dataDir)).toEqual([]);
      acquireCoreInstanceLock(plan.dataDir).release();
      acquireCoreInstanceLock(archivedRoot).release();
    } finally {
      deletion.mockRestore();
    }
  });

  it.each([
    ['first', 1, 'registered'],
    ['first', 2, 'definition'],
    ['retry', 1, 'definition'],
    ['retry', 2, 'registered'],
  ] as const)('detects a reappearing service on %s cleanup after credential %i (%s)', async (attempt, after, state) => {
    const fixture = createRetiredProjectFixture(temporaryParent());
    const plan = await planInstallationReset(fixture.owners);
    const run = () => executeInstallationReset({ ...fixture.owners, planDigest: plan.planDigest });
    if (attempt === 'retry') {
      fixture.credentials.failNextDelete = true;
      await expect(run()).rejects.toMatchObject({ code: 'INSTALLATION_RESET_CLEANUP_INCOMPLETE' });
    }
    const before = fixture.credentials.deleted.length;
    const remove = fixture.credentials.delete.bind(fixture.credentials);
    vi.spyOn(fixture.credentials, 'delete').mockImplementation(async (service, account) => {
      await remove(service, account);
      if (fixture.credentials.deleted.length - before === after) {
        if (state === 'registered') fixture.launcher.loaded = true;
        else fixture.launcher.installedDefinition = 'foreign definition';
      }
    });
    await expect(run()).rejects.toThrow(/service/);
    expect(fixture.credentials.deleted.slice(before)).toEqual(fixture.refs.slice(0, after));
    expect(fixture.launcher.loaded).toBe(state === 'registered');
    expect(fixture.launcher.installedDefinition).toBe(state === 'definition' ? 'foreign definition' : null);
    expect(statSync(join(plan.recoveryDirectory, 'installation-root'), { bigint: true }).ino.toString()).toBe(plan.rootIdentity.ino);
    expect(readdirSync(plan.dataDir)).toEqual([]);
  });

  it('retains the archive and never restores removed registrations after their durable intent', async () => {
    const fixture = createRetiredProjectFixture(temporaryParent());
    const plan = await planInstallationReset(fixture.owners);
    fixture.effect.failNextRemove = true;

    await expect(executeInstallationReset({ ...fixture.owners, planDigest: plan.planDigest })).rejects.toThrow('injected external-effect removal failure');

    expect(existsSync(join(plan.recoveryDirectory, 'installation-root', 'sapilume.db'))).toBe(true);
    expect(readdirSync(plan.dataDir)).toEqual([]);
    expect(fixture.effect.current).toBeNull();
    expect(fixture.launcher.installedDefinition).not.toBeNull();
    expect(fixture.launcher.loaded).toBe(false);
    expect(fixture.credentials.deleted).toEqual([]);
  });

  it.each(['effect failure', 'uninstall outcome unknown'] as const)('keeps an originally unloaded definition inactive after %s', async (phase) => {
    const fixture = createRetiredProjectFixture(temporaryParent());
    fixture.launcher.loaded = false;
    const definition = fixture.launcher.installedDefinition;
    const plan = await planInstallationReset(fixture.owners);
    if (phase === 'effect failure') fixture.effect.failNextRemove = true;
    else {
      const uninstall = fixture.launcher.uninstall.bind(fixture.launcher);
      vi.spyOn(fixture.launcher, 'uninstall').mockImplementationOnce(async (descriptor) => {
        await uninstall(descriptor);
        throw new Error('injected uninstall failure after removal');
      });
    }
    await expect(executeInstallationReset({ ...fixture.owners, planDigest: plan.planDigest })).rejects.toThrow(/injected/);
    expect(fixture.launcher.installedDefinition).toBe(phase === 'effect failure' ? definition : null);
    expect(fixture.launcher.loaded).toBe(false);
    expect(statSync(join(plan.recoveryDirectory, 'installation-root'), { bigint: true }).ino.toString()).toBe(plan.rootIdentity.ino);
    expect(fixture.credentials.deleted).toEqual([]);
  });

  it('preserves the archive and a foreign service definition appearing during native cleanup', async () => {
    const fixture = createRetiredProjectFixture(temporaryParent());
    const plan = await planInstallationReset(fixture.owners);
    vi.spyOn(fixture.effect, 'removeRetired').mockImplementationOnce(async () => {
      fixture.launcher.installedDefinition = 'foreign definition';
      throw new Error('synthetic effect cleanup conflict');
    });
    await expect(executeInstallationReset({ ...fixture.owners, planDigest: plan.planDigest })).rejects.toThrow('synthetic effect cleanup conflict');
    expect(fixture.launcher.installedDefinition).toBe('foreign definition');
    expect(statSync(join(plan.recoveryDirectory, 'installation-root'), { bigint: true }).ino.toString()).toBe(plan.rootIdentity.ino);
    expect(readdirSync(plan.dataDir)).toEqual([]);
    expect(fixture.credentials.deleted).toEqual([]);
  });

  it('preserves exact archived bytes and the primary error without service rollback after native intent', async () => {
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

    expect(failure).toMatchObject({ code: 'INSTALLATION_RESET_CLEANUP_INCOMPLETE' });
    expect(String(failure)).toContain('injected external-effect removal failure');
    expect(fixture.launcher.failNextInstall).toBe(true);
    const archivedRoot = join(plan.recoveryDirectory, 'installation-root');
    expect(readFileSync(join(archivedRoot, 'codex-marketplace', 'plugin.json'), 'utf8')).toBe('retired marketplace bytes');
    expect(statSync(archivedRoot, { bigint: true })).toMatchObject({ dev: rootIdentity.dev, ino: rootIdentity.ino });
    expect(readdirSync(plan.dataDir)).toEqual([]);
    expect(fixture.launcher.installedDefinition).not.toBeNull();
    expect(fixture.launcher.loaded).toBe(false);
    expect(fixture.credentials.deleted).toEqual([]);
  });

  it.each([
    'empty stage',
    'absent stage',
    'foreign content',
    'changed archive',
    'digest mismatch',
    'plan written',
    'plan written foreign file',
    'native before missing',
  ] as const)('handles the archived-only cut with %s without creating an unverified default root', async (variant) => {
    const fixture = createRetiredProjectFixture(temporaryParent());
    const { layout } = fixture.owners;
    rmSync(layout.dataDir, { recursive: true });
    mkdirSync(layout.controlRoot, { recursive: true, mode: 0o700 });
    const payload = lifecyclePayloadFixture(layout.installationRoot, variant === 'native before missing' ? 'ACTIVE' : 'RETAINED');
    if (variant === 'native before missing') payload.coordinatorPayload.credentialRefs.push(...fixture.refs);
    writeFileSync(layout.lifecycleStorePath, installationLifecycleStoreCodec.encode(payload), {
      mode: 0o600,
    });
    fixture.launcher.installedDefinition = null;
    fixture.launcher.loaded = false;
    const plan = await planInstallationReset(fixture.owners);
    expect(plan.externalEffects).toEqual([]);
    expect(plan.credentialRefs).toEqual(variant === 'native before missing' ? fixture.refs : []);
    mkdirSync(plan.recoveryDirectory, { mode: 0o700 });
    writeFileSync(join(plan.recoveryDirectory, 'reset-plan.json'), canonicalJsonScj1(plan), { mode: 0o600 });
    const archive = join(plan.recoveryDirectory, 'installation-root');
    if (variant !== 'absent stage') mkdirSync(plan.stagingDirectory, { mode: 0o700 });
    const planWritten = variant === 'plan written' || variant === 'plan written foreign file';
    if (!planWritten) renameSync(plan.dataDir, archive);
    if (variant === 'plan written foreign file') writeFileSync(join(plan.recoveryDirectory, 'foreign'), 'preserve');
    if (variant === 'foreign content') writeFileSync(join(plan.stagingDirectory, 'foreign'), 'preserve');
    if (variant === 'changed archive') writeFileSync(join(archive, 'new-file'), 'preserve');
    const blocked =
      variant === 'foreign content' ||
      variant === 'changed archive' ||
      variant === 'digest mismatch' ||
      variant === 'plan written foreign file' ||
      variant === 'native before missing';
    const digest = variant === 'digest mismatch' ? 'sha256:' + '0'.repeat(64) : plan.planDigest;
    const execute = () => executeInstallationReset({ ...fixture.owners, planDigest: digest });
    if (blocked) {
      await expect(execute()).rejects.toThrow();
      expect(existsSync(plan.dataDir)).toBe(planWritten);
      if (variant === 'plan written foreign file') expect(readFileSync(join(plan.recoveryDirectory, 'foreign'), 'utf8')).toBe('preserve');
      if (variant === 'foreign content') expect(readFileSync(join(plan.stagingDirectory, 'foreign'), 'utf8')).toBe('preserve');
      if (variant === 'changed archive') expect(readFileSync(join(archive, 'new-file'), 'utf8')).toBe('preserve');
    } else {
      await expect(execute()).resolves.toMatchObject({ state: 'READY_FOR_FRESH_INSTALL' });
      expect(readdirSync(plan.dataDir)).toEqual([]);
      expect(existsSync(plan.stagingDirectory)).toBe(false);
      await expect(execute()).resolves.toMatchObject({ state: 'READY_FOR_FRESH_INSTALL' });
    }
    expect(statSync(blocked && planWritten ? plan.dataDir : archive, { bigint: true }).ino.toString()).toBe(plan.rootIdentity.ino);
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
