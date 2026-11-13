import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { executeDeleteDataCommand, executeInstallCommand, executeRepairCommand, parseCliArguments, planDeleteDataCommand } from '../main.js';
import { FakePlatformAdapter, InMemorySecureCredentialStore, type InstallLifecyclePlatformAdapter } from '../platform/platform-adapter.js';
import { runAllCleanups } from '../support/resource-cleanup.js';
import { canonicalJsonScj1 } from '../support/canonical-json.js';
import { lifecycleTestMaterializer } from '../test-support/lifecycle-install-materializer-fixture.js';
import { CompletingLifecycleService, drainLifecycleServiceAttestations, TestLifecycleEffectOwner } from '../test-support/lifecycle-native-fixtures.js';
import { resolveInstallLayout, resolveWindowsInstallLayout, type InstallLayout } from './install-layout.js';
import { InstallationLifecycleCoordinator } from './installation-lifecycle-coordinator.js';
import { InstallationLifecycleStore, installationLifecycleStoreCodec } from './installation-lifecycle-store.js';
import { ProductionInstallationLifecycle } from './production-installation-lifecycle.js';
import { LifecycleExternalEffectRegistry } from './lifecycle-external-effects.js';
import { readStableLauncherStore } from './stable-launcher-store.js';

const roots: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  const failures: unknown[] = [];
  try {
    await drainLifecycleServiceAttestations();
  } catch (error) {
    failures.push(error);
  }
  try {
    runAllCleanups(
      'retained provenance fixture cleanup failed',
      roots.splice(0).map((root) => () => rmSync(root, { recursive: true, force: true })),
    );
  } catch (error) {
    failures.push(error);
  }
  if (failures.length === 1) throw failures[0];
  if (failures.length > 1) throw new AggregateError(failures, 'retained provenance attestation and directory cleanup failed');
});

describe('retained provenance through real lifecycle owners and CLI layout', () => {
  for (const provenance of ['DEVELOPMENT_LOCAL', 'TEST_SIGNED_ISOLATED'] as const) {
    it.each(['install', 'repair', 'delete'] as const)(`${provenance} reaches %s after actual retained uninstall`, async (command) => {
      const container = mkdtempSync(join(tmpdir(), 'sapilume-retained-provenance-'));
      roots.push(container);
      const root = join(container, 'installation');
      const home = join(container, 'home');
      const resolveLayout = (): InstallLayout =>
        process.platform === 'win32'
          ? resolveWindowsInstallLayout({ USERPROFILE: home, LOCALAPPDATA: join(home, 'AppData', 'Local') }, root)
          : resolveInstallLayout({ HOME: home }, root);
      const layout = resolveLayout();
      const service = new CompletingLifecycleService(root, layout.lifecycleStorePath);
      const credentials = new InMemorySecureCredentialStore();
      const materializer = lifecycleTestMaterializer(layout);
      const coordinator = new InstallationLifecycleCoordinator(layout, {
        launcher: service,
        credentials,
        materializer: {
          ...materializer,
          async prepare(input) {
            const prepared = await materializer.prepare(input);
            return { ...prepared, pair: { ...prepared.pair, provenance } };
          },
        },
        externalEffects: new LifecycleExternalEffectRegistry([new TestLifecycleEffectOwner()]),
        controlCenterPort: 43119,
        terminalTimeoutMs: 1_000,
        terminalPollIntervalMs: 1,
      });
      await coordinator.install();
      const store = new InstallationLifecycleStore(layout.lifecycleStorePath);
      const active = store.read()!;
      if (active.launcherControl.installationState.mode !== 'ACTIVE') throw new Error('fixture is not active');
      const pair = active.launcherControl.installationState.activePair;
      expect(pair.provenance).toBe(provenance);
      await coordinator.uninstallRetainingData();
      const retained = store.read()!;
      if (retained.storeVersion !== 2) throw new Error('fixture Store version changed');
      const state = retained.launcherControl.installationState;
      if (state.mode !== 'UNINSTALLED_DATA_RETAINED') throw new Error('producer did not retain data');
      expect(state.retainedDataGeneration).toEqual({
        dataGenerationId: pair.dataGenerationId,
        activePairBindingId: pair.activePairBindingId,
        dataDir: pair.dataDir,
        dataDirIdentity: pair.dataDirIdentity,
        lastBuildIdentity: pair.buildIdentity,
        provenance,
        platform: pair.platform,
        arch: pair.arch,
        schemaFamily: pair.schemaFamily,
        schemaVersion: pair.schemaVersion,
        restoreEpoch: pair.restoreEpoch,
      });
      const exactBytes = readFileSync(layout.lifecycleStorePath, 'utf8');
      expect(installationLifecycleStoreCodec.encode(retained)).toBe(exactBytes);
      const narrow = readStableLauncherStore(exactBytes);
      expect(narrow.launcherControl).toEqual(retained.launcherControl);
      expect(narrow.coordinatorPayloadScj1).toBe(canonicalJsonScj1(retained.coordinatorPayload));
      expect(resolveLayout()).toEqual(layout);
      expect(readFileSync(layout.lifecycleStorePath, 'utf8')).toBe(exactBytes);

      let layoutCalls = 0;
      class IsolatedPlatform extends FakePlatformAdapter implements InstallLifecyclePlatformAdapter {
        resolveInstallLayout(_env?: NodeJS.ProcessEnv, override?: string): InstallLayout {
          expect(override).toBe(root);
          layoutCalls += 1;
          return resolveLayout();
        }
        installationCredentials() {
          return credentials;
        }
        createCoreLauncher() {
          return service;
        }
      }
      const platform = new IsolatedPlatform(root, credentials);
      if (command === 'delete') {
        const databaseBefore = readFileSync(join(pair.dataDir, 'sapilume.db'));
        for (const identity of [
          { ...pair.dataDirIdentity, canonicalPathSha256: '0'.repeat(64) },
          { ...pair.dataDirIdentity, inodeDecimal: (BigInt(pair.dataDirIdentity.inodeDecimal) + 1n).toString() },
        ]) {
          const corrupt = installationLifecycleStoreCodec.encode({
            ...retained,
            launcherControl: {
              ...retained.launcherControl,
              installationState: { ...state, retainedDataGeneration: { ...state.retainedDataGeneration, dataDirIdentity: identity } },
            },
          });
          writeFileSync(layout.lifecycleStorePath, corrupt);
          expect(() => planDeleteDataCommand({ noOpen: true, dataDir: root }, platform)).toThrow(/root identity/u);
          expect(readFileSync(layout.lifecycleStorePath, 'utf8')).toBe(corrupt);
          expect(readFileSync(join(pair.dataDir, 'sapilume.db')).equals(databaseBefore)).toBe(true);
        }
        writeFileSync(layout.lifecycleStorePath, exactBytes);
        const plan = planDeleteDataCommand(parseCliArguments(['uninstall', '--delete-data', '--plan', '--data-dir', root]).flags, platform);
        expect(plan.dataDir).toBe(pair.dataDir);
        expect(plan.files.some(({ path }) => path === 'sapilume.db')).toBe(true);
        expect(() => executeDeleteDataCommand({ noOpen: true, dataDir: root, planDigest: '0'.repeat(64) }, platform)).toThrow('authorization digest is stale');
        expect(store.read()!.launcherControl.installationState).toEqual(state);
        executeDeleteDataCommand(
          parseCliArguments(['uninstall', '--delete-data', '--execute', '--plan-digest', plan.authorizationDigest, '--data-dir', root]).flags,
          platform,
        );
        expect(layoutCalls).toBe(5);
        expect(store.read()!.launcherControl.installationState.mode).toBe('UNINSTALLED_DATA_DELETED');
        expect(existsSync(pair.dataDir)).toBe(false);
      } else {
        // Replace only the factory's native dependencies; CLI layout, production state dispatch
        // and the original coordinator execute against the actual retained Store and database.
        const original = Object.getOwnPropertyDescriptor(ProductionInstallationLifecycle.prototype, 'coordinator');
        if (original === undefined) throw new Error('production coordinator factory is absent');
        const delegated = vi.fn(() => coordinator);
        Object.defineProperty(ProductionInstallationLifecycle.prototype, 'coordinator', { ...original, value: delegated });
        const flags = parseCliArguments([command, '--data-dir', root]).flags;
        try {
          await (command === 'install' ? executeInstallCommand(flags, platform) : executeRepairCommand(flags, platform));
        } finally {
          Object.defineProperty(ProductionInstallationLifecycle.prototype, 'coordinator', original);
        }
        expect(delegated).toHaveBeenCalledTimes(1);
        expect(layoutCalls).toBe(1);
        const next = store.read()!;
        if (next.launcherControl.installationState.mode !== 'ACTIVE') throw new Error('reinstall did not activate');
        expect(next.launcherControl.installationState.activePair).toMatchObject({
          provenance,
          dataGenerationId: pair.dataGenerationId,
          activePairBindingId: pair.activePairBindingId,
          dataDir: pair.dataDir,
          dataDirIdentity: pair.dataDirIdentity,
          restoreEpoch: pair.restoreEpoch,
        });
        expect(next.coordinatorPayload.currentOperation).toBeNull();
        expect(next.launcherControl.applicationBarrier.mode).toBe('OPEN');
      }
    });
  }
});
