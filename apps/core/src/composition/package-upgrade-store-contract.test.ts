import { randomBytes } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, renameSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { canonicalJsonScj1 } from '../support/canonical-json.js';
import { cleanupAndRethrow, productionResourceCleanupPolicy } from '../support/resource-cleanup.js';
import { isolatedPackageUpgradeToken, runIsolatedPackageUpgrade } from '../test-support/isolated-package-upgrade-harness.js';
import { createPackageUpgradeScenario } from '../test-support/package-upgrade-scenario.js';
import { createInstallationFixtureRoot } from '../test-support/temporary-installation-root.js';
import type { InstallationLifecyclePayloadV3 } from './installation-lifecycle-contract.js';
import { PackageUpgradeFactsV3Schema, PackageUpgradeFactsV4Schema } from './installation-lifecycle-contract.js';
import {
  PACKAGE_UPGRADE_MAX_BACKUP_RECEIPT_BYTES,
  PACKAGE_UPGRADE_MAX_CANDIDATE_RECEIPT_BYTES,
  PACKAGE_UPGRADE_MAX_CANDIDATE_RECEIPTS_BYTES,
} from './installation-lifecycle-limits.js';
import { installationLifecycleStoreV3Codec } from './installation-lifecycle-store.js';
import * as operationArtifacts from './lifecycle-operation-artifact.js';
import { removeLifecycleExecutable } from './lifecycle-owned-artifact-cleanup.js';
import { finalizePackageUpgradeRollback } from './package-upgrade-activation.js';

const roots: string[] = [];
afterEach(() => {
  productionResourceCleanupPolicy.run(
    'package store fixture cleanup failed',
    roots.map(() => () => rmSync(roots.pop()!, { recursive: true, force: true })),
  );
});

describe('package upgrade lifecycle store contract', () => {
  if (process.platform === 'win32') {
    it.each(['store', 'signed-resume', 'published-before-bind'] as const)(
      'migrates exact legacy facts without changing operation progress or allowing ordinary CAS rebinding (%s)',
      async (entry) => {
        const created = createInstallationFixtureRoot(join(tmpdir(), 'sapilume-package-facts-migration-'), roots);
        const scenario = createPackageUpgradeScenario(created);
        let databaseClosed = false;
        let targetInventory: Uint8Array | undefined;
        const publish = operationArtifacts.publishLifecycleOperationArtifact;
        const legacyPublisher = vi.spyOn(operationArtifacts, 'publishLifecycleOperationArtifact').mockImplementation((input) => {
          if (input.kind !== 'PACKAGE_UPGRADE') return publish(input);
          const factsEntry = input.entries.find(({ path }) => path === 'facts.scj1')!;
          const facts = PackageUpgradeFactsV4Schema.parse(JSON.parse(Buffer.from(factsEntry.content).toString('utf8')));
          const { targetExecutableInventoryRef, migrationSourceArtifact: _source, ...original } = facts;
          targetInventory = input.entries.find(({ path }) => path === targetExecutableInventoryRef.path)!.content;
          const legacy = PackageUpgradeFactsV3Schema.parse({ ...original, schema: 'PACKAGE_UPGRADE_FACTS_V3' });
          return publish({
            ...input,
            entries: input.entries
              .filter(({ path }) => path !== targetExecutableInventoryRef.path)
              .map((entry) =>
                entry.path === 'facts.scj1' ? { ...entry, contentSchema: legacy.schema, content: Buffer.from(canonicalJsonScj1(legacy), 'utf8') } : entry,
              ),
          });
        });
        try {
          try {
            await runIsolatedPackageUpgrade({
              ...scenario.input,
              isolationRoot: scenario.installationRoot,
              isolationToken: isolatedPackageUpgradeToken(scenario.installationRoot),
            });
          } finally {
            legacyPublisher.mockRestore();
          }
          scenario.liveDatabase.close();
          databaseClosed = true;
          const prepared = scenario.store.readV3()!;
          const preparedOperation = prepared.coordinatorPayload.currentOperation;
          if (preparedOperation?.kind !== 'PACKAGE_UPGRADE' || preparedOperation.phasePayload.operationArtifact === null || targetInventory === undefined) {
            throw new Error('legacy package fixture is incomplete');
          }
          expect(() =>
            scenario.store.migratePackageUpgradeFactsV3ToV4(prepared.launcherControl.storeRevision, scenario.baton, {
              expectedArtifact: preparedOperation.phasePayload.operationArtifact!,
              targetInventory: targetInventory!,
            }),
          ).toThrow('rollback FINALIZING');
          expect(scenario.store.readV3()).toEqual(prepared);
          const baseline = scenario.store.compareAndSwapV3(prepared.launcherControl.storeRevision, scenario.baton, (current) => ({
            ...current,
            launcherControl: {
              ...current.launcherControl,
              storeRevision: current.launcherControl.storeRevision + 1,
              launcherView: null,
              operationControl: { ...current.launcherControl.operationControl!, status: 'ROLLED_BACK' },
            },
            coordinatorPayload: {
              ...current.coordinatorPayload,
              currentOperation: {
                ...preparedOperation,
                phasePayload: { ...preparedOperation.phasePayload, phase: 'FINALIZING' },
              },
            },
          }));
          const operation = baseline.coordinatorPayload.currentOperation;
          if (operation?.kind !== 'PACKAGE_UPGRADE' || operation.phasePayload.operationArtifact === null || targetInventory === undefined) {
            throw new Error('legacy package fixture is incomplete');
          }
          const descriptor = operation.phasePayload.operationArtifact;
          const oldManifest = readFileSync(descriptor.manifestPath);
          const oldFacts = readFileSync(join(descriptor.root, 'facts.scj1'));
          const revision = baseline.launcherControl.storeRevision;
          for (const rejected of [
            { revision: revision - 1, expectedArtifact: descriptor, targetInventory },
            { revision, expectedArtifact: { ...descriptor, manifestSha256: '0'.repeat(64) }, targetInventory },
            { revision, expectedArtifact: descriptor, targetInventory: Buffer.from('foreign') },
          ]) {
            expect(() => scenario.store.migratePackageUpgradeFactsV3ToV4(rejected.revision, scenario.baton, rejected)).toThrow();
            expect(scenario.store.readV3()).toEqual(baseline);
            expect(readFileSync(descriptor.manifestPath)).toEqual(oldManifest);
            expect(readFileSync(join(descriptor.root, 'facts.scj1'))).toEqual(oldFacts);
          }
          if (entry !== 'store') {
            if (entry === 'published-before-bind') {
              const interruptedPublish = vi.spyOn(operationArtifacts, 'publishLifecycleOperationArtifact').mockImplementation((input) => {
                publish(input);
                throw new Error('INJECTED_FAILURE_AFTER_FACTS_PUBLICATION');
              });
              try {
                expect(() =>
                  scenario.store.migratePackageUpgradeFactsV3ToV4(revision, scenario.baton, {
                    expectedArtifact: descriptor,
                    targetInventory: targetInventory!,
                  }),
                ).toThrow('INJECTED_FAILURE_AFTER_FACTS_PUBLICATION');
              } finally {
                interruptedPublish.mockRestore();
              }
              expect(scenario.store.readV3()).toEqual(baseline);
              expect(
                operationArtifacts.discoverLifecycleOperationArtifact({
                  operationId: operation.operationId,
                  kind: operation.kind,
                  operationsRoot: baseline.coordinatorPayload.roots.operationsRoot,
                  platform: 'win32',
                  packageFactsMigration: true,
                }),
              ).not.toBeNull();
            }
            const legacyFacts = PackageUpgradeFactsV3Schema.parse(JSON.parse(oldFacts.toString('utf8')));
            expect(() =>
              removeLifecycleExecutable(
                legacyFacts.targetPair,
                targetInventory!,
                {
                  generationsRoot: dirname(scenario.input.dataGenerationsRoot),
                },
                {
                  nextOrdinal: 0,
                  checkpoint: () => {
                    throw new Error('INJECTED_FAILURE_AFTER_TARGET_DELETE');
                  },
                },
              ),
            ).toThrow('INJECTED_FAILURE_AFTER_TARGET_DELETE');
            if (entry === 'signed-resume') {
              const resumeInput = {
                ...scenario.input,
                isolationRoot: scenario.installationRoot,
                isolationToken: isolatedPackageUpgradeToken(scenario.installationRoot),
              };
              await expect(runIsolatedPackageUpgrade({ ...resumeInput, exactPolicyBytes: '{}' }, 'resume-rollback')).rejects.toThrow();
              expect(scenario.store.readV3()).toEqual(baseline);
              expect(readFileSync(descriptor.manifestPath)).toEqual(oldManifest);
              await expect(runIsolatedPackageUpgrade(resumeInput, 'resume-rollback')).resolves.toBeUndefined();
            } else {
              await expect(
                finalizePackageUpgradeRollback({
                  storePath: scenario.store.path,
                  generationsRoot: dirname(scenario.input.dataGenerationsRoot),
                  backupRoot: scenario.input.backupRoot,
                  baton: scenario.baton,
                  operationId: operation.operationId,
                  nowMs: Date.now(),
                }),
              ).resolves.toBeUndefined();
            }
            expect(scenario.store.readV3()).toMatchObject({
              launcherControl: { applicationBarrier: { mode: 'OPEN', reason: 'PACKAGE_UPGRADE_ROLLED_BACK' }, operationControl: null },
              coordinatorPayload: { currentOperation: null },
            });
            expect(readdirSync(baseline.coordinatorPayload.roots.operationsRoot)).toEqual([]);
            expect(existsSync(legacyFacts.targetPair.executableRoot)).toBe(false);
            expect(existsSync(legacyFacts.targetPair.dataDir)).toBe(false);
            expect(existsSync(legacyFacts.previousPair.executableRoot)).toBe(true);
            scenario.baton.release();
            return;
          }
          const migrated = scenario.store.migratePackageUpgradeFactsV3ToV4(revision, scenario.baton, {
            expectedArtifact: descriptor,
            targetInventory,
          });
          const migratedOperation = migrated.coordinatorPayload.currentOperation;
          if (migratedOperation?.kind !== 'PACKAGE_UPGRADE' || migratedOperation.phasePayload.operationArtifact === null) {
            throw new Error('migrated operation disappeared');
          }
          expect(migrated).toEqual({
            ...baseline,
            launcherControl: { ...baseline.launcherControl, storeRevision: revision + 1 },
            coordinatorPayload: {
              ...baseline.coordinatorPayload,
              currentOperation: {
                ...operation,
                phasePayload: { ...operation.phasePayload, operationArtifact: migratedOperation.phasePayload.operationArtifact },
              },
            },
          });
          const artifactInput = {
            descriptor: migratedOperation.phasePayload.operationArtifact,
            operationId: operation.operationId,
            kind: operation.kind,
            operationsRoot: baseline.coordinatorPayload.roots.operationsRoot,
          };
          const facts = PackageUpgradeFactsV4Schema.parse(operationArtifacts.readLifecycleOperationFacts(artifactInput));
          expect(facts.migrationSourceArtifact).toEqual(descriptor);
          expect(
            operationArtifacts.readLifecycleOperationEntry({
              ...artifactInput,
              entryRef: facts.targetExecutableInventoryRef,
              contentSchema: 'SAPILUME_EXECUTABLE_GENERATION_V1',
            }),
          ).toEqual(targetInventory);
          expect(readFileSync(descriptor.manifestPath)).toEqual(oldManifest);
          expect(readFileSync(join(descriptor.root, 'facts.scj1'))).toEqual(oldFacts);
          expect(() =>
            scenario.store.compareAndSwapV3(revision + 1, scenario.baton, (current) => ({
              ...current,
              launcherControl: { ...current.launcherControl, storeRevision: revision + 2 },
              coordinatorPayload: { ...current.coordinatorPayload, currentOperation: operation },
            })),
          ).toThrow('operationArtifact changed after publication');
          expect(scenario.store.readV3()).toEqual(migrated);
          for (const [index, interruptedPath] of [join(artifactInput.descriptor.root, 'facts.scj1'), artifactInput.descriptor.root].entries()) {
            const preservedPath = join(created, `interrupted-migration-${index}`);
            renameSync(interruptedPath, preservedPath);
            try {
              expect(() => operationArtifacts.removeLifecycleOperationArtifact(artifactInput)).toThrow('has not removed its original source');
              expect(readFileSync(descriptor.manifestPath)).toEqual(oldManifest);
              expect(readFileSync(join(descriptor.root, 'facts.scj1'))).toEqual(oldFacts);
            } finally {
              renameSync(preservedPath, interruptedPath);
            }
          }
          expect(() => operationArtifacts.removeLifecycleOperationArtifact(artifactInput)).not.toThrow();
          expect(existsSync(descriptor.root)).toBe(false);
          expect(existsSync(artifactInput.descriptor.root)).toBe(false);
          expect(() => operationArtifacts.removeLifecycleOperationArtifact(artifactInput)).not.toThrow();
          scenario.baton.release();
        } catch (error) {
          cleanupAndRethrow(error, 'legacy package migration fixture cleanup failed', [
            () => legacyPublisher.mockRestore(),
            () => {
              if (!databaseClosed) scenario.liveDatabase.close();
            },
            () => {
              if (scenario.baton.isHeld()) scenario.baton.release();
            },
          ]);
        }
      },
      30_000,
    );
  }

  it('rejects package rewrites, phase regression and premature package-state publication at the sole CAS owner', async () => {
    const created = createInstallationFixtureRoot(join(tmpdir(), 'sapilume-package-store-contract-'), roots);
    const scenario = createPackageUpgradeScenario(created);
    let databaseClosed = false;
    const cleanup = [
      () => {
        if (!databaseClosed) scenario.liveDatabase.close();
      },
      () => scenario.baton.release(),
    ];
    try {
      await runIsolatedPackageUpgrade({
        ...scenario.input,
        isolationRoot: scenario.installationRoot,
        isolationToken: isolatedPackageUpgradeToken(scenario.installationRoot),
      });
      scenario.liveDatabase.close();
      databaseClosed = true;
      const frozen = scenario.store.readV3();
      const operation = frozen?.coordinatorPayload.currentOperation;
      if (frozen === null || operation?.kind !== 'PACKAGE_UPGRADE') throw new Error('prepared package operation is absent');
      const baseline: InstallationLifecyclePayloadV3 = frozen;
      const packageOperation = operation;

      const reject = (label: string, update: (current: InstallationLifecyclePayloadV3) => InstallationLifecyclePayloadV3): void => {
        expect(
          () =>
            scenario.store.compareAndSwapV3(baseline.launcherControl.storeRevision, scenario.baton, (current) =>
              update({
                ...current,
                launcherControl: { ...current.launcherControl, storeRevision: current.launcherControl.storeRevision + 1 },
              }),
            ),
          label,
        ).toThrow();
        expect(scenario.store.readV3()).toEqual(baseline);
      };

      reject('immutable package identity', (current) => ({
        ...current,
        coordinatorPayload: {
          ...current.coordinatorPayload,
          currentOperation: {
            ...packageOperation,
            phasePayload: {
              ...packageOperation.phasePayload,
              packageIdentity: { ...packageOperation.phasePayload.packageIdentity, packageId: 'rewritten-package' },
            },
          },
        },
      }));
      reject('immutable candidate receipt', (current) => ({
        ...current,
        coordinatorPayload: {
          ...current.coordinatorPayload,
          currentOperation: {
            ...packageOperation,
            phasePayload: {
              ...packageOperation.phasePayload,
              candidateReceipts: {
                ...packageOperation.phasePayload.candidateReceipts,
                migrate: {
                  ...packageOperation.phasePayload.candidateReceipts.migrate!,
                  challenge: randomBytes(32).toString('base64url'),
                },
              },
            },
          },
        },
      }));
      reject('phase regression', (current) => ({
        ...current,
        coordinatorPayload: {
          ...current.coordinatorPayload,
          currentOperation: {
            ...packageOperation,
            phasePayload: { ...packageOperation.phasePayload, phase: 'QUARANTINE_READY' },
          },
        },
      }));
      reject('premature active package state', (current) => {
        const identity = packageOperation.phasePayload.packageIdentity;
        return {
          ...current,
          coordinatorPayload: {
            ...current.coordinatorPayload,
            activePackageIdentity: identity,
            packageHighwaters: [
              {
                channel: identity.channel,
                packageId: identity.packageId,
                packageDigest: identity.packageDigest,
                buildIdentity: identity.buildIdentity,
                buildSequence: identity.buildSequence,
                platform: identity.platform,
                arch: identity.arch,
              },
            ],
            trustHighwater: packageOperation.phasePayload.trustIdentity,
          },
        };
      });
      if (process.platform === 'win32') {
        const failed = scenario.store.compareAndSwapV3(baseline.launcherControl.storeRevision, scenario.baton, (current) => ({
          ...current,
          launcherControl: {
            ...current.launcherControl,
            storeRevision: current.launcherControl.storeRevision + 1,
            operationalHealth: 'REPAIR_REQUIRED',
            operationControl: { ...current.launcherControl.operationControl!, status: 'FAILED' },
          },
        }));
        expect(() =>
          scenario.store.compareAndSwapV3(failed.launcherControl.storeRevision, scenario.baton, (current) => ({
            ...current,
            launcherControl: {
              ...current.launcherControl,
              storeRevision: current.launcherControl.storeRevision + 1,
              operationalHealth: 'HEALTHY',
              operationControl: { ...current.launcherControl.operationControl!, status: 'RUNNING' },
            },
          })),
        ).toThrow('failed package operation cannot return to RUNNING');
        expect(scenario.store.readV3()).toEqual(failed);
      }
    } catch (error) {
      productionResourceCleanupPolicy.rethrow(error, 'package store fixture failed during cleanup', cleanup);
    }
    productionResourceCleanupPolicy.run('package store fixture cleanup failed', cleanup);
  }, 15_000);

  it('proves a maximum-field receipt fixture stays inside the exact 16/24/48/128 KiB budgets', async () => {
    const created = createInstallationFixtureRoot(join(tmpdir(), 'sapilume-package-store-budget-'), roots);
    const scenario = createPackageUpgradeScenario(created);
    let databaseClosed = false;
    const cleanup = [
      () => {
        if (!databaseClosed) scenario.liveDatabase.close();
      },
      () => scenario.baton.release(),
    ];
    try {
      await runIsolatedPackageUpgrade({
        ...scenario.input,
        isolationRoot: scenario.installationRoot,
        isolationToken: isolatedPackageUpgradeToken(scenario.installationRoot),
      });
      scenario.liveDatabase.close();
      databaseClosed = true;
      const frozen = scenario.store.readV3();
      const operation = frozen?.coordinatorPayload.currentOperation;
      if (
        frozen === null ||
        operation?.kind !== 'PACKAGE_UPGRADE' ||
        operation.phasePayload.backupReceipt === null ||
        operation.phasePayload.candidateReceipts.migrate === null ||
        operation.phasePayload.candidateReceipts.attest === null
      )
        throw new Error('complete prepared receipts are absent');

      expect(Buffer.byteLength(canonicalJsonScj1(operation.phasePayload.backupReceipt), 'utf8')).toBeLessThanOrEqual(PACKAGE_UPGRADE_MAX_BACKUP_RECEIPT_BYTES);

      const expand = (length: number) => {
        const value = 'x'.repeat(length);
        const receipt = (source: NonNullable<typeof operation.phasePayload.candidateReceipts.migrate>) => ({
          ...source,
          activePairBindingId: value,
          entrypointRelative: value,
          candidateAttestationEntrypointRelative: value,
          uiRootRelative: value,
          schemaFamily: value,
        });
        return {
          ...frozen,
          coordinatorPayload: {
            ...frozen.coordinatorPayload,
            currentOperation: {
              ...operation,
              phasePayload: {
                ...operation.phasePayload,
                candidateReceipts: {
                  migrate: receipt(operation.phasePayload.candidateReceipts.migrate!),
                  attest: receipt(operation.phasePayload.candidateReceipts.attest!),
                },
              },
            },
          },
        };
      };

      const nearMaximum = expand(4_096);
      const receiptBytes = Object.values(nearMaximum.coordinatorPayload.currentOperation!.phasePayload.candidateReceipts).map((receipt) =>
        Buffer.byteLength(canonicalJsonScj1(receipt), 'utf8'),
      );
      expect(Math.max(...receiptBytes)).toBeLessThanOrEqual(PACKAGE_UPGRADE_MAX_CANDIDATE_RECEIPT_BYTES);
      expect(receiptBytes.reduce((sum, bytes) => sum + bytes, 0)).toBeLessThanOrEqual(PACKAGE_UPGRADE_MAX_CANDIDATE_RECEIPTS_BYTES);
      expect(Buffer.byteLength(canonicalJsonScj1(nearMaximum.coordinatorPayload.currentOperation), 'utf8')).toBeLessThanOrEqual(128 * 1024);
      expect(() => installationLifecycleStoreV3Codec.encode(nearMaximum)).not.toThrow();
    } catch (error) {
      productionResourceCleanupPolicy.rethrow(error, 'package store fixture failed during cleanup', cleanup);
    }
    productionResourceCleanupPolicy.run('package store fixture cleanup failed', cleanup);
  }, 15_000);
});
