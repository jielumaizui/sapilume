import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { highestAvailableMigrationVersion, previewRuntimeMigrations } from '../adapters/sqlite/migrations.js';
import { parseCliArguments, planUpgradeCommand } from '../main.js';
import { MacosPlatformAdapter } from '../platform/macos-platform.js';
import { lifecyclePayloadFixture } from '../test-support/installation-lifecycle-fixture.js';
import { resolveInstallLayout } from './install-layout.js';
import { InstallationLifecycleStore, installationLifecycleStoreCodec } from './installation-lifecycle-store.js';
import { previewInstallationUpgrade } from './installation-upgrade-preview.js';
import { corePackageDir, defaultMigrationsDir } from './paths.js';

const roots: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'sapilume-upgrade-preview-'));
  roots.push(root);
  const layout = resolveInstallLayout({ HOME: root }, join(root, 'installation'));
  const base = lifecyclePayloadFixture(layout.installationRoot, 'ACTIVE');
  const payload = {
    ...base,
    launcherControl: { ...base.launcherControl, stableRuntime: { ...base.launcherControl.stableRuntime, root: layout.stableRuntimeRoot } },
  };
  const save = (value = payload) => {
    mkdirSync(layout.controlRoot, { recursive: true });
    writeFileSync(layout.lifecycleStorePath, installationLifecycleStoreCodec.encode(value), { mode: 0o600 });
  };
  save();
  return { root, layout, payload, save };
}

describe('read-only upgrade preview', () => {
  it('lists the candidate migration range without changing the v2 store or creating a database, lock or backup', () => {
    const { root, layout, payload, save } = fixture();
    if (payload.launcherControl.installationState.mode !== 'ACTIVE') throw new Error('fixture');
    save({
      ...payload,
      launcherControl: {
        ...payload.launcherControl,
        installationState: {
          ...payload.launcherControl.installationState,
          activePair: { ...payload.launcherControl.installationState.activePair, schemaVersion: 31 },
        },
      },
    });
    const before = readFileSync(layout.lifecycleStorePath);
    const files = readdirSync(root, { recursive: true });
    const result = previewInstallationUpgrade(layout, defaultMigrationsDir);
    expect(result).toMatchObject({ status: 'BLOCKED', executable: false, databaseEvidence: 'LIFECYCLE_METADATA_ONLY', lifecycle: { storeVersion: 2 } });
    const targetVersion = highestAvailableMigrationVersion(defaultMigrationsDir);
    expect(result.candidate.migration).toMatchObject({ fromVersion: 31, targetVersion, checksumConvention: 'RUNTIME_LEDGER_NORMALIZED_UTF8_LF' });
    expect(result.candidate.migration.steps).toHaveLength(targetVersion - 31);
    expect(result.candidate.migration.steps[0]).toMatchObject({ fromVersion: 31, toVersion: 32 });
    expect(result.candidate.migration.steps.at(-1)).toMatchObject({ fromVersion: targetVersion - 1, toVersion: targetVersion });
    expect(result.blockers).toContain('FORMAL_TRUST_SOURCE_NOT_ESTABLISHED');
    expect(result.blockers).toContain('DATABASE_LEDGER_NOT_INSPECTED');
    expect(previewInstallationUpgrade(layout, defaultMigrationsDir)).toEqual(result);
    expect(readFileSync(layout.lifecycleStorePath)).toEqual(before);
    expect(readdirSync(root, { recursive: true })).toEqual(files);
  });

  it('keeps the production command on the lifecycle owner without invoking credentials or service mutations', () => {
    const { layout } = fixture();
    const platform = new MacosPlatformAdapter();
    const credentials = vi.spyOn(platform, 'installationCredentials').mockImplementation(() => {
      throw new Error('credentials touched');
    });
    expect(planUpgradeCommand({ noOpen: false, dataDir: layout.installationRoot }, platform).executable).toBe(false);
    expect(credentials).not.toHaveBeenCalled();
  });

  it('rejects a changed lifecycle snapshot instead of publishing a mixed preview', () => {
    const { layout, payload } = fixture();
    vi.spyOn(InstallationLifecycleStore.prototype, 'read').mockReturnValueOnce(payload).mockReturnValueOnce(null);
    expect(() => previewInstallationUpgrade(layout, defaultMigrationsDir)).toThrow('changed during preview');
  });

  it('retains non-idle installation blockers', () => {
    const { layout, payload, save } = fixture();
    save({
      ...payload,
      launcherControl: { ...payload.launcherControl, applicationBarrier: { ...payload.launcherControl.applicationBarrier, mode: 'CLOSED' } },
    });
    expect(previewInstallationUpgrade(layout, defaultMigrationsDir).blockers).toContain('INSTALLATION_NOT_IDLE_AND_HEALTHY');
  });

  it.each([
    { platform: 'darwin', arch: 'arm64' },
    { platform: 'darwin', arch: 'x64' },
    { platform: 'win32', arch: 'x64' },
  ] as const)('previews $platform/$arch lifecycle metadata without invoking native services', (host) => {
    const { layout } = fixture();
    const payload = lifecyclePayloadFixture(layout.installationRoot, 'ACTIVE', host);
    vi.spyOn(InstallationLifecycleStore.prototype, 'read').mockReturnValue(payload);
    expect(previewInstallationUpgrade(layout, defaultMigrationsDir).currentPair).toMatchObject(host);
  });

  it('does not create an absent installation', () => {
    const { root, layout } = fixture();
    rmSync(layout.installationRoot, { recursive: true });
    expect(() => previewInstallationUpgrade(layout, defaultMigrationsDir)).toThrow('installation is absent');
    expect(readdirSync(root)).toEqual([]);
  });

  it('rejects cross-root metadata', () => {
    const { layout } = fixture();
    expect(() => previewInstallationUpgrade({ ...layout, installationRoot: join(layout.installationRoot, 'foreign') }, defaultMigrationsDir)).toThrow(
      'root differs',
    );
  });

  it('binds preview digest to candidate migration bytes using the runtime ledger checksum owner', () => {
    const { root, layout, payload, save } = fixture();
    if (payload.launcherControl.installationState.mode !== 'ACTIVE') throw new Error('fixture');
    save({
      ...payload,
      launcherControl: {
        ...payload.launcherControl,
        installationState: {
          ...payload.launcherControl.installationState,
          activePair: { ...payload.launcherControl.installationState.activePair, schemaVersion: 0 },
        },
      },
    });
    const migrations = join(root, 'migrations');
    mkdirSync(migrations);
    writeFileSync(join(migrations, '0001_synthetic.sql'), '-- synthetic\nSELECT 1;\n');
    const before = previewInstallationUpgrade(layout, migrations);
    writeFileSync(join(migrations, '0001_synthetic.sql'), '-- synthetic\r\nSELECT 1;\r\n');
    expect(previewInstallationUpgrade(layout, migrations)).toEqual(before);
    writeFileSync(join(migrations, '0001_synthetic.sql'), '-- synthetic\nSELECT 2;\n');
    expect(previewInstallationUpgrade(layout, migrations).previewDigest).not.toBe(before.previewDigest);
    writeFileSync(join(migrations, '0003_gap.sql'), 'SELECT 3;');
    expect(() => previewRuntimeMigrations(migrations, 0)).toThrow('continuous');
  });

  it('does not call a source-schema downgrade a forward migration', () => {
    const currentVersion = highestAvailableMigrationVersion(defaultMigrationsDir);
    expect(() => previewRuntimeMigrations(defaultMigrationsDir, currentVersion + 1)).toThrow('cannot downgrade');
    expect(() => previewRuntimeMigrations(defaultMigrationsDir, -1)).toThrow('invalid source');
    expect(previewRuntimeMigrations(defaultMigrationsDir, currentVersion).steps).toEqual([]);
  });

  it('makes plan explicit and rejects execution and user-provided trust overrides', () => {
    expect(parseCliArguments(['upgrade', '--plan', '--data-dir', '/synthetic/install'])).toEqual({
      command: 'upgrade',
      flags: { noOpen: false, upgradeMode: 'plan', dataDir: '/synthetic/install' },
    });
    expect(() => parseCliArguments(['upgrade'])).toThrow('requires --plan');
    expect(() => parseCliArguments(['upgrade', '--execute'])).toThrow('execution is unavailable');
    expect(() => parseCliArguments(['upgrade', '--plan', '--plan'])).toThrow('only valid once');
    expect(() => parseCliArguments(['upgrade', '--plan', '--policy', '/synthetic/test-key'])).toThrow('unknown argument');
    expect(() => parseCliArguments(['upgrade', '--plan', '--plan-digest', 'sha256:any'])).toThrow('only valid');
  });

  it('runs the built CLI against a synthetic installation and rejects execution without changing files', () => {
    const { root, layout } = fixture();
    const before = readFileSync(layout.lifecycleStorePath);
    const files = readdirSync(root, { recursive: true });
    const invoke = (mode: string) =>
      spawnSync(process.execPath, [join(corePackageDir, 'dist', 'main.js'), 'upgrade', mode, '--data-dir', layout.installationRoot], {
        encoding: 'utf8',
        timeout: 10_000,
      });
    const plan = invoke('--plan');
    expect(plan.error).toBeUndefined();
    expect(plan.status).toBe(2);
    expect(JSON.parse(plan.stdout)).toMatchObject({ status: 'BLOCKED', executable: false, installationRoot: layout.installationRoot });
    const execute = invoke('--execute');
    expect(execute.error).toBeUndefined();
    expect(execute.status).toBe(1);
    expect(execute.stderr).toContain('execution is unavailable');
    expect(readFileSync(layout.lifecycleStorePath)).toEqual(before);
    expect(readdirSync(root, { recursive: true })).toEqual(files);
  });
});
