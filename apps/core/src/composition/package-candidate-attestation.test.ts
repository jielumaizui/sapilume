import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { openDatabase } from '../adapters/sqlite/database.js';
import { highestAvailableMigrationVersion, runMigrations } from '../adapters/sqlite/migrations.js';
import { canonicalJsonScj1 } from '../support/canonical-json.js';
import { productionResourceCleanupPolicy } from '../support/resource-cleanup.js';
import { readSapkgTestFiles, writeSapkgTestPackage } from '../test-support/sapkg-test-package.js';
import { developmentExecutableContract } from './development-executable-contract.js';
import { rootIdentityV1 } from './fs-target-discipline.js';
import { ActivePairSchema } from './installation-lifecycle-contract.js';
import { materializeVerifiedSapkg01, runPackageCandidateAttestation } from './package-candidate.js';
import { readVerifiedSapkg01 } from './package-format.js';
import { defaultMigrationsDir } from './paths.js';

const roots: string[] = [];
afterEach(() => {
  if (process.platform === 'win32') {
    productionResourceCleanupPolicy.run(
      'candidate fixture cleanup failed',
      roots
        .splice(0)
        .reverse()
        .map((root) => () => rmSync(root, { recursive: true, force: true })),
    );
    return;
  }
  while (roots.length > 0) rmSync(roots.pop()!, { recursive: true, force: true });
});

describe('verified SAPKG01 candidate', () => {
  it('publishes only authenticated package ranges through the shared artifact owner', async () => {
    const source = mkdtempSync(join(tmpdir(), 'sapilume-package-source-'));
    roots.push(source);
    const createdInstallation = mkdtempSync(join(tmpdir(), 'sapilume-package-installation-'));
    roots.push(createdInstallation);
    const installation = realpathSync.native(createdInstallation);
    const built = writeSapkgTestPackage({ root: source });
    const verified = readVerifiedSapkg01({ packagePath: built.packagePath, signerPublicKey: built.publicKey });

    const materialized = await materializeVerifiedSapkg01({
      packagePath: built.packagePath,
      verifiedPackage: verified,
      executableGenerationsRoot: join(installation, 'generations', 'executable'),
      executableGenerationId: 'candidate-generation',
    });

    expect(readFileSync(join(materialized.root, 'core', 'main.mjs'), 'utf8')).toBe('core');
    expect(readFileSync(join(materialized.root, 'candidate', 'main.mjs'), 'utf8')).toBe('candidate');
    expect(materialized).toMatchObject({
      entrypointDigest: built.manifest.entries.find(({ path }) => path === 'core/main.mjs')!.sha256,
      candidateAttestationEntrypointDigest: built.manifest.entries.find(({ path }) => path === 'candidate/main.mjs')!.sha256,
      uiIndexDigest: built.manifest.entries.find(({ path }) => path === 'ui/index.html')!.sha256,
    });
  });

  it('runs the package new-build process exactly once for MIGRATE and once for read-only ATTEST', async () => {
    if ((process.platform !== 'darwin' && process.platform !== 'win32') || (process.arch !== 'arm64' && process.arch !== 'x64')) {
      throw new Error('test platform is outside the F contract');
    }
    const source = mkdtempSync(join(tmpdir(), 'sapilume-package-source-'));
    roots.push(source);
    const createdInstallation = mkdtempSync(join(tmpdir(), 'sapilume-package-installation-'));
    roots.push(createdInstallation);
    const installation = realpathSync.native(createdInstallation);
    const repoRoot = resolve(fileURLToPath(new URL('../../../..', import.meta.url)));
    const executableSource = join(repoRoot, 'apps', 'core', 'dist', 'development-executable');
    const files = readSapkgTestFiles(executableSource);
    if (process.platform === 'darwin') expect(files.find(({ path }) => path === 'core/database-checkpoint')?.modeClass).toBe('EXECUTABLE_0755');
    const migrationPlan = JSON.parse(files.find(({ path }) => path === 'candidate/migration-plan.scj1')!.content.toString('utf8'));
    const currentSchema = highestAvailableMigrationVersion(defaultMigrationsDir);
    const databaseSchema = { family: 'sapilume-global-v1' as const, inputMin: currentSchema, inputMax: currentSchema, output: currentSchema };
    expect(migrationPlan).toMatchObject({ ...databaseSchema, steps: [] });
    const descriptors = files.map(({ path, content, modeClass }) => ({
      path,
      bytes: content.length,
      sha256: createHash('sha256').update(content).digest('hex'),
      modeClass,
    }));
    const contract = developmentExecutableContract({
      platform: process.platform,
      arch: process.arch,
      files: descriptors,
    });
    const built = writeSapkgTestPackage({
      root: source,
      files,
      manifest: {
        platform: process.platform,
        arch: process.arch,
        buildIdentity: contract.buildIdentity,
        uiRootRelative: 'control-center',
        databaseSchema,
        migrationPlan,
      },
    });
    const verified = readVerifiedSapkg01({ packagePath: built.packagePath, signerPublicKey: built.publicKey });
    const executableGenerationId = randomUUID();
    const executable = await materializeVerifiedSapkg01({
      packagePath: built.packagePath,
      verifiedPackage: verified,
      executableGenerationsRoot: join(installation, 'generations', 'executable'),
      executableGenerationId,
    });
    expect(executable.inventoryDigest).toBe(contract.executableInventoryDigest);
    const dataGenerationId = randomUUID();
    const dataDir = join(installation, 'generations', 'data', dataGenerationId);
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    const database = openDatabase(join(dataDir, 'sapilume.db'), 5_000);
    try {
      runMigrations(database, defaultMigrationsDir);
      database.run('UPDATE sl_schema_metadata SET restore_epoch = 5 WHERE metadata_id = 1');
      database.run(
        `INSERT INTO app_installations
        (installation_id, control_center_port, created_at_ms, data_generation_id, active_pair_binding_id)
        VALUES (?, ?, ?, ?, ?)`,
        randomUUID(),
        43119,
        1,
        randomUUID(),
        randomBytes(32).toString('hex'),
      );
      database.disableWriteAheadLog();
    } catch (error) {
      productionResourceCleanupPolicy.rethrow(error, 'candidate fixture setup failed and its database could not be closed', [() => database.close()]);
    }
    database.close();
    const entrypoint = verified.entries.find(({ path }) => path === built.manifest.entrypointRelative)!;
    const candidate = verified.entries.find(({ path }) => path === built.manifest.candidateAttestationEntrypointRelative)!;
    const pair = ActivePairSchema.parse({
      pairId: randomUUID(),
      executableGenerationId,
      dataGenerationId,
      activePairBindingId: randomBytes(32).toString('hex'),
      executableRoot: executable.root,
      executableRootIdentity: executable.rootIdentity,
      dataDir,
      dataDirIdentity: rootIdentityV1(dataDir, (detail) => new Error(detail), process.platform),
      entrypointRelative: built.manifest.entrypointRelative,
      entrypointDigest: entrypoint.sha256,
      uiRootRelative: built.manifest.uiRootRelative,
      executableInventoryDigest: executable.inventoryDigest,
      buildIdentity: built.manifest.buildIdentity,
      provenance: 'TEST_SIGNED_ISOLATED',
      platform: process.platform,
      arch: process.arch,
      schemaFamily: built.manifest.databaseSchema.family,
      schemaVersion: built.manifest.databaseSchema.output,
      restoreEpoch: 5,
    });
    const isolatedTempRoot = join(installation, 'candidate-temp');
    mkdirSync(isolatedTempRoot, { mode: 0o700 });
    const stableRuntimeNodePath = join(
      repoRoot,
      '.sapilume-toolchains',
      `node-v24.19.0-pnpm-10.30.3-${process.platform}-${process.arch}`,
      'runtime',
      process.platform === 'win32' ? 'node.exe' : 'bin/node',
    );
    const common = {
      stableRuntimeNodePath,
      isolatedTempRoot,
      operationId: randomUUID(),
      pair,
      packageDigest: verified.packageDigest,
      migrationPlanDigest: createHash('sha256')
        .update(Buffer.from(canonicalJsonScj1(built.manifest.migrationPlan), 'utf8'))
        .digest('hex'),
      candidateAttestationEntrypointRelative: built.manifest.candidateAttestationEntrypointRelative,
      candidateAttestationEntrypointDigest: candidate.sha256,
    };
    const migrated = await runPackageCandidateAttestation({
      ...common,
      phase: 'MIGRATE',
      challenge: randomBytes(32).toString('base64url'),
    });
    const attested = await runPackageCandidateAttestation({
      ...common,
      phase: 'ATTEST',
      challenge: randomBytes(32).toString('base64url'),
    });

    expect(migrated).toMatchObject({ phase: 'MIGRATE', migration: { fromSchema: currentSchema, toSchema: currentSchema }, uiSmoke: null });
    expect(migrated.restoreEpoch).toBe(5);
    expect(attested).toMatchObject({ phase: 'ATTEST', restoreEpoch: 5, migration: null, uiSmoke: { health: 'PASSED', ui: 'PASSED' } });
    await expect(
      runPackageCandidateAttestation({
        ...common,
        pair: { ...pair, restoreEpoch: 4 },
        phase: 'ATTEST',
        challenge: randomBytes(32).toString('base64url'),
      }),
    ).rejects.toThrow('CANDIDATE_ATTESTATION_DATABASE_SCHEMA_IDENTITY');
  }, 30_000);
});
