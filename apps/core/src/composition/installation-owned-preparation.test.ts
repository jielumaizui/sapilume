import { spawnSync } from 'node:child_process';
import { closeSync, existsSync, fstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { secureNativeFiles } from '@sapilume/agent-connector-bridge/secure-native-files';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { canonicalJsonScj1 } from '../support/canonical-json.js';
import { ArmedInstallCredentialStore } from '../test-support/installation-lifecycle-coordinator-fixtures.js';
import { lifecycleTestMaterializer } from '../test-support/lifecycle-install-materializer-fixture.js';
import { CompletingLifecycleService, drainLifecycleServiceAttestations } from '../test-support/lifecycle-native-fixtures.js';
import { ArtifactMaterializationRetirementPending, artifactMaterializationRetirements } from './artifact-materialization-retirement.js';
import { installContainerPath, resolveInstallLayout } from './install-layout.js';
import { parseCurrentInstallationLifecyclePayload } from './installation-lifecycle-contract.js';
import { InstallationLifecycleCoordinator } from './installation-lifecycle-coordinator.js';
import { acquireInstallationLifecycleLock } from './installation-lifecycle-lock.js';
import { InstallationLifecycleStore } from './installation-lifecycle-store.js';
import { INSTALL_CONTAINER_KEYS } from './installation-owned-preparation-contract.js';
import { LifecycleExternalEffectRegistry } from './lifecycle-external-effects.js';
import * as installArtifact from './lifecycle-install-artifact.js';
import { readLifecycleActionPlan, readLifecycleOperationFacts } from './lifecycle-operation-artifact.js';
import { nativeLockDurability } from './native-lock-durability.js';
import { corePackageDir } from './paths.js';

// N-API exports are nonconfigurable. This test-only port preserves every real native
// function while allowing a fault exactly before or after the actual syscall owner.
vi.mock('@sapilume/agent-connector-bridge/secure-native-files', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@sapilume/agent-connector-bridge/secure-native-files')>();
  const port = Object.create(null) as typeof actual.secureNativeFiles;
  for (const name of Object.getOwnPropertyNames(actual.secureNativeFiles)) {
    Object.defineProperty(port, name, { ...Object.getOwnPropertyDescriptor(actual.secureNativeFiles, name), configurable: true, writable: true });
  }
  return { ...actual, secureNativeFiles: port };
});

const roots: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  await drainLifecycleServiceAttestations();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixture(canonicalRoot = false) {
  const allocated = mkdtempSync(join(tmpdir(), 'sapilume-install-owned-'));
  roots.push(allocated);
  const container = canonicalRoot ? realpathSync.native(allocated) : allocated;
  const root = join(container, 'installation');
  const layout = resolveInstallLayout({ HOME: join(container, 'home') }, root);
  const materializer = lifecycleTestMaterializer(layout);
  const credentials = new ArmedInstallCredentialStore();
  const service = new CompletingLifecycleService(root, layout.lifecycleStorePath);
  const coordinator = new InstallationLifecycleCoordinator(layout, {
    launcher: service,
    credentials,
    materializer,
    externalEffects: new LifecycleExternalEffectRegistry([]),
    controlCenterPort: 43119,
    terminalTimeoutMs: 1_000,
    terminalPollIntervalMs: 1,
  });
  return { root, layout, materializer, credentials, service, coordinator, store: new InstallationLifecycleStore(layout.lifecycleStorePath) };
}

async function interruptedFixture() {
  const context = fixture();
  context.credentials.armFailure(0);
  await expect(context.coordinator.install()).rejects.toThrow('simulated reinstall credential 0 crash');
  expect(context.store.read()?.coordinatorPayload.currentOperation?.phasePayload.phase).toBe('QUARANTINE_READY');
  return context;
}

function installOperation(store: InstallationLifecycleStore) {
  const operation = store.read()?.coordinatorPayload.currentOperation;
  if (operation?.kind !== 'INSTALL') throw new Error('test INSTALL operation is absent');
  return operation;
}

describe('INSTALL owned preparation through the real coordinator', () => {
  it('keeps PREPARING and the real lock while preparation waits, with no early credentials or service', async () => {
    const context = fixture();
    const original = context.materializer.prepare.bind(context.materializer);
    let finish!: () => void;
    const waiting = new Promise<void>((resolve) => {
      finish = resolve;
    });
    vi.spyOn(context.materializer, 'prepare').mockImplementation(async (input) => {
      await waiting;
      return original(input);
    });
    const create = vi.spyOn(context.credentials, 'create');
    const activate = vi.spyOn(context.service, 'install');
    const install = context.coordinator.install();
    try {
      expect(installOperation(context.store).phasePayload.phase).toBe('PREPARING');
      expect(create).not.toHaveBeenCalled();
      expect(activate).not.toHaveBeenCalled();
      expect(() => acquireInstallationLifecycleLock(context.layout.controlRoot, 'INSTALLER', nativeLockDurability)).toThrow();
    } finally {
      finish();
      await install;
    }
    expect(context.store.read()?.launcherControl.applicationBarrier.mode).toBe('OPEN');
    expect(activate).toHaveBeenCalledTimes(1);
  });

  it('retains the real installer lock after an unconfirmed reader and resumes the same durable operation after close', async () => {
    const context = fixture();
    let close!: () => void;
    const reader = new ArtifactMaterializationRetirementPending(
      new Promise<void>((resolve) => {
        close = resolve;
      }),
      new Error('probe timeout'),
    );
    vi.spyOn(context.materializer, 'prepare').mockRejectedValueOnce(reader);
    const create = vi.spyOn(context.credentials, 'create');
    const activate = vi.spyOn(context.service, 'install');
    let failure: unknown;
    try {
      await context.coordinator.install();
    } catch (error) {
      failure = error;
    }
    const operationId = installOperation(context.store).operationId;
    const pending = artifactMaterializationRetirements(failure);
    expect(pending.retirements).toHaveLength(1);
    try {
      expect(installOperation(context.store).phasePayload.phase).toBe('PREPARING');
      expect(create).not.toHaveBeenCalled();
      expect(activate).not.toHaveBeenCalled();
      expect(() => acquireInstallationLifecycleLock(context.layout.controlRoot, 'INSTALLER', nativeLockDurability)).toThrow();
    } finally {
      close();
      await Promise.all(pending.retirements.map((item) => item.retirement));
    }
    expect(installOperation(context.store).operationId).toBe(operationId);
    await context.coordinator.resumeInterruptedInstall();
    expect(context.store.read()?.launcherControl.applicationBarrier.mode).toBe('OPEN');
    expect(context.store.read()?.coordinatorPayload.currentOperation).toBeNull();
    expect(activate).toHaveBeenCalledTimes(1);
  });

  it('rolls back all owned children and installs again in the same root without pre-cleaning', async () => {
    const { coordinator, store, root, layout } = await interruptedFixture();
    expect(installOperation(store).phasePayload.ownedPreparation).toBeUndefined();
    await coordinator.rollbackInterruptedInstall();
    expect(store.read()).toBeNull();
    expect(readdirSync(root)).toEqual(['control']);
    expect(readdirSync(layout.controlRoot)).toEqual(['installation-lifecycle.lock.arbitration']);
    await coordinator.install();
    expect(store.read()?.launcherControl.applicationBarrier.mode).toBe('OPEN');
    expect(store.read()?.coordinatorPayload.currentOperation).toBeNull();
  });

  it.each(INSTALL_CONTAINER_KEYS.filter((key) => key !== 'LOGS_PARENT' || process.platform === 'darwin'))(
    'resumes rollback after the owned %s directory was actually removed',
    async (key) => {
      const { coordinator, store, layout } = await interruptedFixture();
      const path = installContainerPath(layout, key);
      const remove = secureNativeFiles.removeOwnerOnlyDirectory;
      let interrupted = false;
      const crash = vi.spyOn(secureNativeFiles, 'removeOwnerOnlyDirectory').mockImplementation((...args) => {
        const result = remove(...args);
        if (!interrupted && args[0] === path) {
          interrupted = true;
          throw new Error('after owned container removal');
        }
        return result;
      });
      await expect(coordinator.rollbackInterruptedInstall()).rejects.toThrow('after owned container removal');
      expect(interrupted).toBe(true);
      expect(existsSync(path)).toBe(false);
      expect(store.read()).not.toBeNull();
      crash.mockRestore();
      await coordinator.rollbackInterruptedInstall();
      expect(store.read()).toBeNull();
      await coordinator.install();
      expect(store.read()?.launcherControl.applicationBarrier.mode).toBe('OPEN');
    },
  );

  it('retains a terminal Store while an unknown installation entry blocks reuse', async () => {
    const { coordinator, root, store } = await interruptedFixture();
    mkdirSync(join(root, 'foreign'), { mode: 0o700 });
    await expect(coordinator.rollbackInterruptedInstall()).rejects.toThrow('unowned installation entry');
    expect(existsSync(join(root, 'foreign'))).toBe(true);
    expect(store.read()?.launcherControl.operationControl?.status).toBe('ROLLED_BACK');
  });

  it.each(['before', 'after'] as const)('resumes the actual generation container create %s its native mutation', async (edge) => {
    const { coordinator, layout, store } = fixture();
    const create = secureNativeFiles.createOwnerOnlyDirectory;
    const crash = vi.spyOn(secureNativeFiles, 'createOwnerOnlyDirectory').mockImplementation((...args) => {
      if (args[0] === dirname(layout.generationsRoot) && args[3] === basename(layout.generationsRoot)) {
        if (edge === 'after') create(...args);
        throw new Error('container create interrupted');
      }
      return create(...args);
    });
    await expect(coordinator.install()).rejects.toThrow('container create interrupted');
    const initial = installOperation(store);
    expect(initial.phasePayload.ownedPreparation?.containers).toEqual([expect.objectContaining({ key: 'GENERATIONS', createdIdentity: null })]);
    crash.mockRestore();
    await coordinator.resumeInterruptedInstall();
    expect(store.read()?.coordinatorPayload.terminalReceipts.at(-1)?.operationId).toBe(initial.operationId);
    expect(store.read()?.launcherControl.applicationBarrier.mode).toBe('OPEN');
  });

  it('does not persist a replacement directory after observing the native created inode', async () => {
    const { coordinator, layout, store, materializer } = fixture();
    const create = secureNativeFiles.createOwnerOnlyDirectory;
    const describeDirectory = secureNativeFiles.describeDirectory;
    let created = false;
    vi.spyOn(secureNativeFiles, 'createOwnerOnlyDirectory').mockImplementation((...args) => {
      const result = create(...args);
      if (result.path === layout.generationsRoot) created = true;
      return result;
    });
    vi.spyOn(secureNativeFiles, 'describeDirectory').mockImplementation((...args) => {
      const result = describeDirectory(...args);
      if (created && args[0] === layout.generationsRoot) {
        created = false;
        renameSync(layout.generationsRoot, `${layout.generationsRoot}.retained`);
        mkdirSync(layout.generationsRoot, { mode: 0o700 });
      }
      return result;
    });
    const materialize = vi.spyOn(materializer, 'prepare');
    await expect(coordinator.install()).rejects.toThrow('created identity changed before persistence');
    expect(installOperation(store).phasePayload.ownedPreparation?.containers[0]?.createdIdentity).toBeNull();
    expect(materialize).not.toHaveBeenCalled();
    expect(existsSync(`${layout.generationsRoot}.retained`)).toBe(true);
    expect(readdirSync(layout.generationsRoot)).toEqual([]);
  });

  it.skipIf(process.platform !== 'darwin').each(['STDOUT', 'STDERR'] as const)(
    'holds the %s log fd through identity CAS and preserves an unacknowledged empty file',
    async (stream) => {
      const { coordinator, store, layout } = fixture();
      const create = secureNativeFiles.createOwnerOnlyRegularFile;
      let fd: number | null = null;
      const path = stream === 'STDOUT' ? layout.stdoutPath : layout.stderrPath;
      vi.spyOn(secureNativeFiles, 'createOwnerOnlyRegularFile').mockImplementation((...args) => {
        const result = create(...args);
        if (join(args[0], args[3]) === path) fd = result;
        return result;
      });
      const cas = InstallationLifecycleStore.prototype.compareAndSwap;
      const crash = vi.spyOn(InstallationLifecycleStore.prototype, 'compareAndSwap').mockImplementation(function (
        this: InstallationLifecycleStore,
        revision,
        baton,
        mutate,
      ) {
        return cas.call(this, revision, baton, (current) => {
          const next = parseCurrentInstallationLifecyclePayload(mutate(current));
          const operation = next.coordinatorPayload.currentOperation;
          const log = operation?.kind === 'INSTALL' ? operation.phasePayload.ownedPreparation?.initialLogs.find((value) => value.stream === stream) : undefined;
          if (log?.createdIdentity !== null && log?.createdIdentity !== undefined) {
            expect(fd).not.toBeNull();
            expect(fstatSync(fd!).ino.toString()).toBe(log.createdIdentity.inodeDecimal);
            throw new Error('log identity CAS interrupted');
          }
          return next;
        });
      });
      await expect(coordinator.install()).rejects.toThrow('log identity CAS interrupted');
      expect(() => fstatSync(fd!)).toThrow();
      expect(readFileSync(path)).toHaveLength(0);
      expect(installOperation(store).phasePayload.ownedPreparation?.initialLogs.find((value) => value.stream === stream)?.createdIdentity).toBeNull();
      crash.mockRestore();
      await expect(coordinator.resumeInterruptedInstall()).rejects.toThrow('without a persisted creation identity');
      expect(readFileSync(path)).toHaveLength(0);
    },
  );

  it.skipIf(process.platform !== 'darwin')('removes only initial log A after rotation and retains unknown current B', async () => {
    const { coordinator, layout, store } = await interruptedFixture();
    renameSync(layout.stdoutPath, `${layout.stdoutPath}.prev`);
    const parent = secureNativeFiles.describeDirectory(dirname(layout.stdoutPath), true);
    const fd = secureNativeFiles.createOwnerOnlyRegularFile(parent.path, parent.dev, parent.ino, basename(layout.stdoutPath));
    closeSync(fd);
    await expect(coordinator.rollbackInterruptedInstall()).rejects.toThrow('later log content remains');
    expect(existsSync(`${layout.stdoutPath}.prev`)).toBe(false);
    expect(existsSync(layout.stdoutPath)).toBe(true);
    expect(store.read()).not.toBeNull();
    await expect(coordinator.rollbackInterruptedInstall()).rejects.toThrow('later log content remains');
  });

  it.each(['EXECUTABLE_PARENT', 'DATA_PARENT', 'RUNTIME_PARENT', 'LAUNCHER_PARENT'] as const)(
    'refuses a replaced %s in the actual fixture materializer without rebuilding it',
    async (key) => {
      const { coordinator, materializer, layout } = fixture();
      const prepare = materializer.prepare;
      vi.spyOn(materializer, 'prepare').mockImplementation((input) => {
        const path = installContainerPath(layout, key);
        renameSync(path, `${path}.retained`);
        mkdirSync(path, { mode: 0o700 });
        return prepare(input);
      });
      await expect(coordinator.install()).rejects.toThrow(/root identity|prepared parent/u);
      expect(readdirSync(installContainerPath(layout, key))).toEqual([]);
      expect(existsSync(`${installContainerPath(layout, key)}.retained`)).toBe(true);
    },
  );

  it.skipIf(process.platform !== 'darwin').each(['exact', 'stdout-pipe', 'stderr-pipe', 'path-replaced'] as const)(
    'checks actual inherited first TARGET descriptors before entering Core (%s)',
    async (surface) => {
      const { coordinator, layout, service, store } = fixture(true);
      vi.spyOn(service, 'install').mockRejectedValue(new Error('service handoff interrupted'));
      await expect(coordinator.install()).rejects.toThrow('service handoff interrupted');
      expect(installOperation(store).phasePayload.phase).toBe('RESTART_VERIFYING');
      const output = join(dirname(layout.installationRoot), 'child-result.json');
      const marker = join(dirname(layout.installationRoot), 'core-entered');
      const url = (path: string) => pathToFileURL(join(corePackageDir, 'dist', path)).href;
      const program = `
        import { mock } from 'node:test';
        import { randomUUID } from 'node:crypto';
        import { writeFileSync } from 'node:fs';
        const layout = ${JSON.stringify(layout)};
        const rootUrl = ${JSON.stringify(url('composition/root.js'))};
        const platformUrl = ${JSON.stringify(url('platform/default-platform.js'))};
        const actualRoot = await import(rootUrl);
        const actualPlatform = await import(platformUrl);
        const { resolveInstallLayout } = await import(${JSON.stringify(url('composition/install-layout.js'))});
        mock.module(rootUrl, { namedExports: { ...actualRoot, startCore: async ({ managedInstallLayout }) => {
          if (managedInstallLayout?.controlRoot !== layout.controlRoot || managedInstallLayout.codexHome !== layout.codexHome)
            throw new Error('MANAGED_CORE_LAYOUT_MISSING');
          writeFileSync(${JSON.stringify(marker)}, 'entered'); throw new Error('GATE_PASSED');
        } } });
        mock.module(platformUrl, { namedExports: { ...actualPlatform, createDefaultPlatformAdapter: () => ({
          kind: 'macos', resolveInstallLayout, createCoreLauncher: () => ({}),
          installationCredentials: () => { throw new Error('FORBIDDEN_CREDENTIAL_ACCESS'); }
        }) } });
        const { acquireInstallationLifecycleLock } = await import(${JSON.stringify(url('composition/installation-lifecycle-lock.js'))});
        const { nativeLockDurability } = await import(${JSON.stringify(url('composition/native-lock-durability.js'))});
        const { InstallationLifecycleStore } = await import(${JSON.stringify(url('composition/installation-lifecycle-store.js'))});
        const { applyStableLauncherTransition } = await import(${JSON.stringify(url('composition/stable-launcher-store.js'))});
        const { startStableCore } = await import(${JSON.stringify(url('main.js'))});
        const baton = acquireInstallationLifecycleLock(layout.controlRoot, 'CORE', nativeLockDurability);
        let result;
        try {
          const store = new InstallationLifecycleStore(layout.lifecycleStorePath);
          const current = store.read();
          const next = store.compareAndSwap(current.launcherControl.storeRevision, baton, (value) => ({
            ...value, launcherControl: applyStableLauncherTransition({
              control: value.launcherControl, transition: 'WRITE_TARGET_INTENT', nowMs: Date.now(), attemptId: randomUUID()
            })
          }));
          const control = next.launcherControl;
          await startStableCore({ pair: control.installationState.activePair, applicationBarrier: control.applicationBarrier,
            operationToken: control.operationControl.operationId, launchAttemptToken: control.launcherView.launchAttempt.attemptId }, baton);
          result = 'UNEXPECTED_RETURN';
        } catch (error) { result = error.message; }
        finally { baton.release(); }
        writeFileSync(${JSON.stringify(output)}, JSON.stringify({ result }));
      `;
      const stdout = openSync(layout.stdoutPath, 'a');
      const stderr = openSync(layout.stderrPath, 'a');
      try {
        if (surface === 'path-replaced') {
          renameSync(layout.stdoutPath, `${layout.stdoutPath}.prev`);
          const parent = secureNativeFiles.describeDirectory(dirname(layout.stdoutPath), true);
          closeSync(secureNativeFiles.createOwnerOnlyRegularFile(parent.path, parent.dev, parent.ino, basename(layout.stdoutPath)));
        }
        const child = spawnSync(process.execPath, ['--experimental-test-module-mocks', '--input-type=module', '-e', program], {
          env: { ...process.env, HOME: layout.homeDir },
          cwd: layout.homeDir,
          stdio: ['ignore', surface === 'stdout-pipe' ? 'pipe' : stdout, surface === 'stderr-pipe' ? 'pipe' : stderr],
          timeout: 10_000,
        });
        expect(child.error).toBeUndefined();
        expect(child.status).toBe(0);
        expect(JSON.parse(readFileSync(output, 'utf8'))).toEqual({ result: surface === 'exact' ? 'GATE_PASSED' : 'INSTALL_INITIAL_LOG_DESCRIPTOR_MISMATCH' });
        expect(existsSync(marker)).toBe(surface === 'exact');
      } finally {
        closeSync(stdout);
        closeSync(stderr);
      }
    },
  );

  it('rejects malformed fixed ownership actions through the real INSTALL decoder', async () => {
    const { store, layout } = await interruptedFixture();
    const operation = installOperation(store);
    const descriptor = operation.phasePayload.operationArtifact;
    if (descriptor === null) throw new Error('fixture artifact absent');
    const context = {
      descriptor,
      operationId: operation.operationId,
      kind: 'INSTALL' as const,
      operationsRoot: store.read()!.coordinatorPayload.roots.operationsRoot,
    };
    const facts = readLifecycleOperationFacts(context);
    const actions = readLifecycleActionPlan({ ...context, planRef: facts['cleanupPlanRef'] });
    const action = actions.find(({ ownerKind }) => ownerKind === 'INSTALL_CONTAINER')!;
    const state = JSON.parse(Buffer.from(action.after!).toString('utf8')) as Record<string, unknown>;
    const after = (value: unknown) => Buffer.from(canonicalJsonScj1(value, Error));
    const platform = process.platform === 'win32' ? 'win32' : 'darwin';
    for (const changed of [
      { ...action, actionKind: 'DELETE' },
      { ...action, before: Buffer.from('foreign') },
      { ...action, after: null },
      { ...action, objectRef: join(layout.installationRoot, 'foreign') },
      { ...action, after: after({ ...state, key: 'UNKNOWN' }) },
      { ...action, after: after({ ...state, extra: true }) },
      { ...action, ownerKind: 'INSTALL_LOG' },
    ]) {
      expect(() => installArtifact.decodeInstallOwnedActions([changed], layout, platform)).toThrow();
    }
    expect(() => installArtifact.decodeInstallOwnedActions([action, action], layout, platform)).toThrow();
    expect(() => installArtifact.decodeInstallOwnedActions(actions, layout, platform === 'darwin' ? 'win32' : 'darwin')).toThrow();
    expect(installArtifact.decodeInstallOwnedActions(actions, layout, platform).containers.length).toBeGreaterThan(0);
  });

  it('reuses the historical published artifact without new preparation or cleanup rights', async () => {
    const { coordinator, layout, store, credentials } = fixture();
    const publish = installArtifact.publishInstallOperationArtifact;
    vi.spyOn(installArtifact, 'publishInstallOperationArtifact').mockImplementation((input) => publish({ ...input, ownedPreparation: undefined }));
    const cas = InstallationLifecycleStore.prototype.compareAndSwap;
    const crash = vi.spyOn(InstallationLifecycleStore.prototype, 'compareAndSwap').mockImplementation(function (
      this: InstallationLifecycleStore,
      revision,
      baton,
      mutate,
    ) {
      return cas.call(this, revision, baton, (current) => {
        const next = parseCurrentInstallationLifecyclePayload(mutate(current));
        if (next.coordinatorPayload.currentOperation?.phasePayload.phase === 'QUARANTINE_READY') throw new Error('published before Store binding');
        return next;
      });
    });
    await expect(coordinator.install()).rejects.toThrow('published before Store binding');
    crash.mockRestore();
    vi.mocked(installArtifact.publishInstallOperationArtifact).mockRestore();
    const operation = installOperation(store);
    const manifest = join(layout.controlRoot, 'operations', operation.operationId, 'manifest.scj1');
    const originalManifest = readFileSync(manifest);
    const baton = acquireInstallationLifecycleLock(layout.controlRoot, 'INSTALLER', nativeLockDurability);
    try {
      const current = store.read()!;
      store.compareAndSwap(current.launcherControl.storeRevision, baton, (value) => {
        const source = value.coordinatorPayload.currentOperation;
        if (source?.kind !== 'INSTALL') throw new Error('fixture operation changed');
        const { ownedPreparation: _owned, ...phasePayload } = source.phasePayload;
        return {
          ...value,
          launcherControl: { ...value.launcherControl, storeRevision: value.launcherControl.storeRevision + 1 },
          coordinatorPayload: { ...value.coordinatorPayload, currentOperation: { ...source, phasePayload } },
        };
      });
      if (process.platform === 'darwin') rmSync(installContainerPath(layout, 'LOGS_PARENT'), { recursive: true });
    } finally {
      baton.release();
    }
    credentials.armFailure(0);
    await expect(coordinator.resumeInterruptedInstall()).rejects.toThrow('simulated reinstall credential 0 crash');
    expect(installOperation(store).phasePayload.ownedPreparation).toBeUndefined();
    expect(readFileSync(manifest)).toEqual(originalManifest);
    expect(existsSync(installContainerPath(layout, 'LOGS_PARENT'))).toBe(false);
  });
});
