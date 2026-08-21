import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { canonicalJsonScj1 } from '../support/canonical-json.js';
import { createPackageUpgradeScenario } from '../test-support/package-upgrade-scenario.js';
import { isolatedPackageUpgradeToken, runIsolatedPackageUpgrade } from '../test-support/isolated-package-upgrade-harness.js';
import {
  PACKAGE_UPGRADE_MAX_BACKUP_RECEIPT_BYTES,
  PACKAGE_UPGRADE_MAX_CANDIDATE_RECEIPT_BYTES,
  PACKAGE_UPGRADE_MAX_CANDIDATE_RECEIPTS_BYTES,
} from './installation-lifecycle-limits.js';
import { installationLifecycleStoreV3Codec } from './installation-lifecycle-store.js';
import type { InstallationLifecyclePayloadV3 } from './installation-lifecycle-contract.js';

const roots: string[] = [];
afterEach(() => {
  while (roots.length > 0) rmSync(roots.pop()!, { recursive: true, force: true });
});

describe('package upgrade lifecycle store contract', () => {
  it('rejects package rewrites, phase regression and premature package-state publication at the sole CAS owner', async () => {
    const created = mkdtempSync(join(tmpdir(), 'sapilume-package-store-contract-'));
    roots.push(created);
    const scenario = createPackageUpgradeScenario(created);
    await runIsolatedPackageUpgrade({
      ...scenario.input,
      isolationRoot: scenario.installationRoot,
      isolationToken: isolatedPackageUpgradeToken(scenario.installationRoot),
    });
    scenario.liveDatabase.close();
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
    scenario.baton.release();
  }, 15_000);

  it('proves a maximum-field receipt fixture stays inside the exact 16/24/48/128 KiB budgets', async () => {
    const created = mkdtempSync(join(tmpdir(), 'sapilume-package-store-budget-'));
    roots.push(created);
    const scenario = createPackageUpgradeScenario(created);
    await runIsolatedPackageUpgrade({
      ...scenario.input,
      isolationRoot: scenario.installationRoot,
      isolationToken: isolatedPackageUpgradeToken(scenario.installationRoot),
    });
    scenario.liveDatabase.close();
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
    scenario.baton.release();
  }, 15_000);
});
