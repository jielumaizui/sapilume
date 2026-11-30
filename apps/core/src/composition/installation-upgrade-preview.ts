import { createHash } from 'node:crypto';
import { GLOBAL_SCHEMA_FAMILY, previewRuntimeMigrations } from '../adapters/sqlite/migrations.js';
import { canonicalJsonScj1 } from '../support/canonical-json.js';
import type { InstallLayout } from './install-layout.js';
import { InstallationLifecycleStore } from './installation-lifecycle-store.js';
import { readMacosPackageTrustPolicy } from './macos-package-trust.js';
import { authenticateSapkg01 } from './package-trust-policy.js';
import { assertPackageUpgradeCompatibility } from './package-upgrade-compatibility.js';

const invalid = (detail: string): Error => new Error(`INSTALLATION_UPGRADE_PREVIEW_INVALID: ${detail}`);

function authenticatedCandidate(authenticated: ReturnType<typeof authenticateSapkg01>, fromVersion: number) {
  const {
    verifiedPackage: {
      manifest: { migrationPlan },
    },
    accepted,
  } = authenticated;
  return {
    source: 'AUTHENTICATED_SAPKG01' as const,
    packageIdentity: accepted.packageIdentity,
    trustIdentity: accepted.trustHighwater,
    migration: {
      schemaFamily: migrationPlan.family,
      fromVersion,
      targetVersion: migrationPlan.output,
      checksumConvention: 'AUTHENTICATED_PACKAGE_MANIFEST' as const,
      steps: migrationPlan.steps
        .filter(({ fromSchema }) => fromSchema >= fromVersion)
        .map(({ stepId, fromSchema, toSchema, scriptSha256 }) => ({
          name: stepId,
          fromVersion: fromSchema,
          toVersion: toSchema,
          sha256: scriptSha256,
        })),
    },
  };
}

/** Read-only production lifecycle inspection; never acquires a baton or opens the database. */
export function previewInstallationUpgrade(layout: InstallLayout, migrationsDir: string, packagePath?: string) {
  const store = new InstallationLifecycleStore(layout.lifecycleStorePath);
  const current = store.read();
  if (current === null) throw invalid('managed installation is absent');
  const control = current.launcherControl;
  const state = control.installationState;
  if (state.mode !== 'ACTIVE') throw invalid('upgrade preview requires an active managed installation');
  const pair = state.activePair;
  if (current.coordinatorPayload.roots.installationRoot !== layout.installationRoot) throw invalid('installation root differs from lifecycle owner');
  if (pair.schemaFamily !== GLOBAL_SCHEMA_FAMILY) throw invalid('active pair belongs to an incompatible schema family');
  if (pair.platform === 'win32' && pair.arch !== 'x64') throw invalid('Windows upgrade requires x64');
  if (packagePath !== undefined && pair.platform !== 'darwin') throw invalid('authenticated package preview requires a macOS installation');
  const authenticated =
    packagePath === undefined
      ? null
      : authenticateSapkg01({
          packagePath,
          exactPolicyBytes: readMacosPackageTrustPolicy(),
          requiredPolicyMode: 'FORMAL_SIGNED',
          packageHighwaters: current.storeVersion === 3 ? current.coordinatorPayload.packageHighwaters : [],
          trustHighwater: current.storeVersion === 3 ? current.coordinatorPayload.trustHighwater : null,
        });
  if (authenticated !== null) assertPackageUpgradeCompatibility(authenticated.verifiedPackage.manifest, pair, control.stableLauncher.contractVersion);
  const candidate =
    authenticated === null
      ? { source: 'LOCAL_MIGRATION_FILES_UNAUTHENTICATED' as const, migrationsDir, migration: previewRuntimeMigrations(migrationsDir, pair.schemaVersion) }
      : authenticatedCandidate(authenticated, pair.schemaVersion);
  // Bind the entire parsed owner snapshot, not a second projection of its revision/state.
  const lifecycleDigest = createHash('sha256').update(canonicalJsonScj1(current, invalid)).digest('hex');
  if (canonicalJsonScj1(store.read(), invalid) !== canonicalJsonScj1(current, invalid)) throw invalid('lifecycle changed during preview');
  const blockers = [
    ...(authenticated === null ? ['FORMAL_TRUST_SOURCE_NOT_ESTABLISHED', 'AUTHENTICATED_PACKAGE_NOT_AVAILABLE'] : []),
    'FORMAL_PROVENANCE_LAUNCHER_TRANSITION_REQUIRED',
    'PRODUCTION_UPGRADE_EXECUTION_NOT_AVAILABLE',
    'DATABASE_LEDGER_NOT_INSPECTED',
  ];
  if (
    current.coordinatorPayload.currentOperation !== null ||
    control.operationControl !== null ||
    control.applicationBarrier.mode !== 'OPEN' ||
    control.operationalHealth !== 'HEALTHY'
  )
    blockers.push('INSTALLATION_NOT_IDLE_AND_HEALTHY');
  const preview = {
    schema: 'INSTALLATION_UPGRADE_PREVIEW_V1',
    status: 'BLOCKED',
    executable: false,
    installationRoot: layout.installationRoot,
    installationId: control.installationId,
    lifecycle: {
      path: layout.lifecycleStorePath,
      storeVersion: current.storeVersion,
      storeRevision: control.storeRevision,
      snapshotSha256: lifecycleDigest,
      stableLauncherContract: control.stableLauncher.contractVersion,
      stableLauncherSha256: control.stableLauncher.digest,
    },
    currentPair: pair,
    candidate,
    databaseEvidence: 'LIFECYCLE_METADATA_ONLY',
    blockers,
  } as const;
  return {
    ...preview,
    previewDigest: `sha256:${createHash('sha256').update(canonicalJsonScj1(preview, invalid)).digest('hex')}`,
  } as const;
}
