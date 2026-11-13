import { dirname, join } from 'node:path';
import { readUtf8RegularFileNoFollow } from '@sapilume/agent-connector-bridge/safe-files';
import { canonicalJsonScj1, parseCanonicalJsonScj1 } from '../support/canonical-json.js';
import { type MaterializedArtifactRoot, materializeArtifactRoot } from './artifact-materializer.js';
import { canonicalArtifactSecurityPlatformPolicy } from './artifact-security-platform-policy.js';
import { runBoundedChildProcess } from './bounded-child-process.js';
import type { RootIdentityV1 } from './fs-target-discipline.js';
import { type ActivePair, CandidateAttestationV1Schema } from './installation-lifecycle-contract.js';
import type { VerifiedSapkg01 } from './package-format.js';

export interface MaterializedSapkg01 extends MaterializedArtifactRoot {
  readonly entrypointDigest: string;
  readonly candidateAttestationEntrypointDigest: string;
  readonly uiIndexDigest: string;
}

export class PackageCandidateInvalid extends Error {
  readonly code = 'PACKAGE_CANDIDATE_INVALID';
  constructor(detail: string) {
    super(`Sapilume package candidate is invalid: ${detail}`);
    this.name = 'PackageCandidateInvalid';
  }
}

const candidateInvalid = (detail: string): PackageCandidateInvalid => new PackageCandidateInvalid(detail);

/** SAPKG01 adapter into the sole immutable artifact publication owner. */
export async function materializeVerifiedSapkg01(input: {
  readonly packagePath: string;
  readonly verifiedPackage: VerifiedSapkg01;
  readonly executableGenerationsRoot: string;
  readonly executableGenerationId: string;
  readonly stagingLeaf?: string | undefined;
}): Promise<MaterializedSapkg01> {
  const manifest = input.verifiedPackage.manifest;
  const byPath = new Map(input.verifiedPackage.entries.map((entry) => [entry.path, entry]));
  const entrypoint = byPath.get(manifest.entrypointRelative);
  const candidate = byPath.get(manifest.candidateAttestationEntrypointRelative);
  const uiIndex = byPath.get(`${manifest.uiRootRelative}/index.html`);
  const migrationPlanProjection = byPath.get('candidate/migration-plan.scj1');
  if (entrypoint === undefined || candidate === undefined || uiIndex === undefined || migrationPlanProjection?.modeClass !== 'REGULAR_0644') {
    throw new Error('SAPKG_MATERIALIZATION_INVALID: authenticated entrypoints, UI index or migration plan projection are absent');
  }
  const materialized = await materializeArtifactRoot({
    parentRoot: input.executableGenerationsRoot,
    destinationLeaf: input.executableGenerationId,
    stagingLeaf: input.stagingLeaf,
    files: input.verifiedPackage.entries.map((entry) => ({
      sourcePath: input.packagePath,
      sourceOffset: entry.contentOffset,
      sourceContainerBytes: input.verifiedPackage.packageBytes,
      path: entry.path,
      bytes: entry.bytes,
      sha256: entry.sha256,
      modeClass: entry.modeClass,
    })),
    inventorySchema: 'SAPILUME_EXECUTABLE_GENERATION_V1',
    inventoryFields: {
      buildIdentity: manifest.buildIdentity,
      platform: manifest.platform,
      arch: manifest.arch,
      entrypointRelative: manifest.entrypointRelative,
      uiRootRelative: manifest.uiRootRelative,
    },
    copySecurity: canonicalArtifactSecurityPlatformPolicy.artifactCopy,
    platform: manifest.platform,
    maximumTotalBytes: 4 * 1024 ** 3,
    validateStaging: (root) => {
      const projection = readUtf8RegularFileNoFollow(join(root, 'candidate', 'migration-plan.scj1'), 1024 * 1024).content;
      if (projection !== canonicalJsonScj1(manifest.migrationPlan)) {
        throw new Error('SAPKG_MATERIALIZATION_INVALID: migration plan projection differs from the authenticated manifest');
      }
    },
  });
  return Object.freeze({
    ...materialized,
    entrypointDigest: entrypoint.sha256,
    candidateAttestationEntrypointDigest: candidate.sha256,
    uiIndexDigest: uiIndex.sha256,
  });
}

function framedReceipt(stdout: Buffer): unknown {
  if (stdout.length < 4 || stdout.length > 24 * 1024 + 4) throw candidateInvalid('receipt frame length is invalid');
  const length = stdout.readUInt32BE(0);
  if (length !== stdout.length - 4 || length > 24 * 1024) throw candidateInvalid('receipt has multiple frames or trailing bytes');
  return parseCanonicalJsonScj1(stdout.subarray(4).toString('utf8'), candidateInvalid, { maximumBytes: 24 * 1024 });
}

function identityArgument(value: RootIdentityV1): string {
  return Buffer.from(canonicalJsonScj1(value, candidateInvalid), 'utf8').toString('base64url');
}

export async function runPackageCandidateAttestation(input: {
  readonly phase: 'MIGRATE' | 'ATTEST';
  readonly stableRuntimeNodePath: string;
  readonly isolatedTempRoot: string;
  readonly operationId: string;
  readonly pair: ActivePair;
  readonly packageDigest: string;
  readonly migrationPlanDigest: string;
  readonly candidateAttestationEntrypointRelative: string;
  readonly candidateAttestationEntrypointDigest: string;
  readonly challenge: string;
}): Promise<ReturnType<typeof CandidateAttestationV1Schema.parse>> {
  const pair = input.pair;
  const namesAndValues: ReadonlyArray<readonly [string, string]> = [
    ['phase', input.phase],
    ['candidate-data-root', pair.dataDir],
    ['operation-id', input.operationId],
    ['pair-id', pair.pairId],
    ['executable-generation-id', pair.executableGenerationId],
    ['data-generation-id', pair.dataGenerationId],
    ['active-pair-binding-id', pair.activePairBindingId],
    ['executable-root-identity', identityArgument(pair.executableRootIdentity)],
    ['data-dir-identity', identityArgument(pair.dataDirIdentity)],
    ['package-digest', input.packageDigest],
    ['build-identity', pair.buildIdentity],
    ['migration-plan-digest', input.migrationPlanDigest],
    ['platform', pair.platform],
    ['arch', pair.arch],
    ['entrypoint-relative', pair.entrypointRelative],
    ['entrypoint-digest', pair.entrypointDigest],
    ['candidate-attestation-entrypoint-relative', input.candidateAttestationEntrypointRelative],
    ['candidate-attestation-entrypoint-digest', input.candidateAttestationEntrypointDigest],
    ['ui-root-relative', pair.uiRootRelative],
    ['executable-inventory-digest', pair.executableInventoryDigest],
    ['stable-launcher-contract-version', '1'],
    ['schema-family', pair.schemaFamily],
    ['schema-version', String(pair.schemaVersion)],
    ['restore-epoch', String(pair.restoreEpoch)],
    ['challenge', input.challenge],
  ];
  const arguments_ = [
    '--permission',
    '--disable-warning=ExperimentalWarning',
    `--allow-fs-read=${pair.executableRoot}`,
    `--allow-fs-read=${pair.dataDir}`,
    `--allow-fs-read=${input.isolatedTempRoot}`,
    `--allow-fs-write=${input.phase === 'MIGRATE' ? pair.dataDir : input.isolatedTempRoot}`,
    ...(input.phase === 'MIGRATE' ? [`--allow-fs-write=${input.isolatedTempRoot}`] : []),
    join(pair.executableRoot, ...input.candidateAttestationEntrypointRelative.split('/')),
    ...namesAndValues.flatMap(([name, value]) => [`--${name}`, value]),
  ];
  const result = await runBoundedChildProcess({
    command: input.stableRuntimeNodePath,
    arguments: arguments_,
    cwd: pair.executableRoot,
    environment: {
      HOME: input.isolatedTempRoot,
      USERPROFILE: input.isolatedTempRoot,
      TMP: input.isolatedTempRoot,
      TEMP: input.isolatedTempRoot,
      PATH: dirname(input.stableRuntimeNodePath),
      LANG: 'C',
      LC_ALL: 'C',
      TZ: 'UTC',
      NODE_PATH: '',
      NODE_OPTIONS: '',
    },
    stdin: null,
    deadlineMs: input.phase === 'MIGRATE' ? 1_800_000 : 300_000,
    stdoutLimitBytes: 24 * 1024,
    stderrLimitBytes: 64 * 1024,
    terminationConfirmationMs: 2_000,
  });
  if (result.status !== 'COMPLETED' || result.exitCode !== 0 || result.signal !== null || result.stderr.length !== 0) {
    const reasonLine =
      result.status === 'COMPLETED'
        ? result.stderr
            .toString('utf8')
            .split(/\r?\n/u)
            .find((line) => /^CANDIDATE_ATTESTATION_[A-Z0-9_]+$/u.test(line))
        : undefined;
    const reason = reasonLine ?? result.status;
    throw candidateInvalid(`candidate process failed with ${reason}`);
  }
  const receipt = CandidateAttestationV1Schema.parse(framedReceipt(result.stdout));
  const expected = {
    phase: input.phase,
    operationId: input.operationId,
    pairId: pair.pairId,
    executableGenerationId: pair.executableGenerationId,
    dataGenerationId: pair.dataGenerationId,
    activePairBindingId: pair.activePairBindingId,
    executableRootIdentity: pair.executableRootIdentity,
    dataDirIdentity: pair.dataDirIdentity,
    packageDigest: input.packageDigest,
    buildIdentity: pair.buildIdentity,
    migrationPlanDigest: input.migrationPlanDigest,
    platform: pair.platform,
    arch: pair.arch,
    entrypointRelative: pair.entrypointRelative,
    entrypointDigest: pair.entrypointDigest,
    candidateAttestationEntrypointRelative: input.candidateAttestationEntrypointRelative,
    candidateAttestationEntrypointDigest: input.candidateAttestationEntrypointDigest,
    uiRootRelative: pair.uiRootRelative,
    executableInventoryDigest: pair.executableInventoryDigest,
    stableLauncherContractVersion: 1,
    schemaFamily: pair.schemaFamily,
    schemaVersion: pair.schemaVersion,
    restoreEpoch: pair.restoreEpoch,
    challenge: input.challenge,
  };
  for (const [field, value] of Object.entries(expected)) {
    if (canonicalJsonScj1(receipt[field as keyof typeof receipt], candidateInvalid) !== canonicalJsonScj1(value, candidateInvalid)) {
      throw candidateInvalid(`receipt field ${field} differs`);
    }
  }
  if (input.phase === 'MIGRATE' && receipt.migration?.appliedMigrationDigest !== input.migrationPlanDigest) {
    throw candidateInvalid('migration receipt differs from the authenticated plan');
  }
  if (input.phase === 'ATTEST' && (receipt.uiSmoke?.health !== 'PASSED' || receipt.uiSmoke.ui !== 'PASSED')) {
    throw candidateInvalid('candidate UI smoke did not pass');
  }
  return receipt;
}
