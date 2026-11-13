import { productionResourceCleanupPolicy } from '../support/resource-cleanup.js';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { canonicalJsonScj1 } from '../support/canonical-json.js';
import { type SapkgTestFile, writeSapkgTestPackage } from '../test-support/sapkg-test-package.js';
import { developmentExecutableContract } from './development-executable-contract.js';
import { rootIdentityV1 } from './fs-target-discipline.js';
import { ActivePairSchema } from './installation-lifecycle-contract.js';
import { materializeVerifiedSapkg01, runPackageCandidateAttestation } from './package-candidate.js';
import { readVerifiedSapkg01 } from './package-format.js';

const roots: string[] = [];
afterEach(() => {
  productionResourceCleanupPolicy.run(
    'fixture directory cleanup failed',
    roots.map(() => () => rmSync(roots.pop()!, { recursive: true, force: true })),
  );
});
const invalid = (detail: string): Error => new Error(detail);

describe('trusted package candidate permission envelope', () => {
  it('actually denies profile/service reads, root-external writes, spawn, worker, addon, links, inherited secrets and extra FDs', async () => {
    expect.assertions(7);
    if ((process.platform !== 'darwin' && process.platform !== 'win32') || (process.arch !== 'arm64' && process.arch !== 'x64')) {
      throw new Error('platform is outside the package candidate permission contract');
    }
    const created = mkdtempSync(join(tmpdir(), 'sapilume-candidate-adverse-'));
    roots.push(created);
    const installation = realpathSync.native(created);
    const outside = join(installation, 'outside');
    mkdirSync(outside, { mode: 0o700 });
    const profile = join(outside, 'profile-secret');
    const service = join(outside, 'service-secret');
    const writeTarget = join(outside, 'must-not-exist');
    const fdSentinel = join(outside, 'fd-secret');
    writeFileSync(profile, 'PROFILE_SENTINEL', { mode: 0o600 });
    writeFileSync(service, 'SERVICE_SENTINEL', { mode: 0o600 });
    writeFileSync(fdSentinel, 'FD_SENTINEL', { mode: 0o600 });
    const heldFd = openSync(fdSentinel, 'r');
    try {
      const isolatedTempRoot = join(installation, 'isolated-temp');
      const dataGenerationId = randomUUID();
      const dataDir = join(installation, 'generations', 'data', dataGenerationId);
      mkdirSync(isolatedTempRoot, { recursive: true, mode: 0o700 });
      mkdirSync(dataDir, { recursive: true, mode: 0o700 });
      const resultPath = join(isolatedTempRoot, 'adverse-result.json');
      const addonRelative = './adverse.node';
      const script = `
        import fs from 'node:fs';
        import { spawnSync } from 'node:child_process';
        import { Worker } from 'node:worker_threads';
        const results = {};
        const attempt = (name, action) => {
          try {
            action();
            results[name] = 'ALLOWED';
          } catch (error) {
            results[name] = error?.code ?? error?.name ?? 'REJECTED';
          }
        };
        attempt('profileRead', () => fs.readFileSync(${JSON.stringify(profile)}));
        attempt('serviceRead', () => fs.readFileSync(${JSON.stringify(service)}));
        attempt('outsideWrite', () => fs.writeFileSync(${JSON.stringify(writeTarget)}, 'BAD'));
        attempt('spawn', () => spawnSync(process.execPath, ['-e', 'process.exit(0)']));
        attempt('worker', () => new Worker('setInterval(() => {}, 1000)', { eval: true }));
        attempt('addon', () => process.dlopen({}, new URL(${JSON.stringify(addonRelative)}, import.meta.url).pathname));
        attempt('symlink', () => fs.symlinkSync(${JSON.stringify(profile)}, ${JSON.stringify(join(dataDir, 'escape-link'))}));
        attempt('hardlink', () => fs.linkSync(${JSON.stringify(profile)}, ${JSON.stringify(join(dataDir, 'escape-hard'))}));
        results.secret = process.env.SAPILUME_TEST_SECRET ?? null;
        attempt('extraFd', () => { const value = fs.readFileSync(${heldFd}, 'utf8'); if (value !== 'FD_SENTINEL') throw new Error('MARKER_ABSENT'); });
        fs.writeFileSync(${JSON.stringify(resultPath)}, JSON.stringify(results));
        process.stderr.write('CANDIDATE_ATTESTATION_ADVERSE_COMPLETE\\n');
        process.exitCode = 7;
      `;
      const migrationPlan = {
        schema: 'SAPKG_MIGRATION_PLAN_V1' as const,
        family: 'sapilume-global-v1',
        inputMin: 32,
        inputMax: 32,
        output: 32,
        steps: [],
      };
      const files: SapkgTestFile[] = [
        { path: 'candidate/adverse.node', content: Buffer.from('not-a-native-addon'), modeClass: 'REGULAR_0644' },
        { path: 'candidate/main.mjs', content: Buffer.from(script), modeClass: 'EXECUTABLE_0755' },
        {
          path: 'candidate/migration-plan.scj1',
          content: Buffer.from(canonicalJsonScj1(migrationPlan)),
          modeClass: 'REGULAR_0644',
        },
        { path: 'control-center/index.html', content: Buffer.from('<main>Sapilume</main>'), modeClass: 'REGULAR_0644' },
        { path: 'core/main.mjs', content: Buffer.from('export {}'), modeClass: 'EXECUTABLE_0755' },
      ];
      const contract = developmentExecutableContract({
        platform: process.platform,
        arch: process.arch,
        files: files.map(({ path, content, modeClass }) => ({
          path,
          bytes: content.length,
          sha256: createHash('sha256').update(content).digest('hex'),
          modeClass,
        })),
      });
      const packageRoot = join(installation, 'package');
      mkdirSync(packageRoot, { mode: 0o700 });
      const built = writeSapkgTestPackage({
        root: packageRoot,
        files,
        manifest: {
          platform: process.platform,
          arch: process.arch,
          buildIdentity: contract.buildIdentity,
          uiRootRelative: 'control-center',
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
      const pair = ActivePairSchema.parse({
        pairId: randomUUID(),
        executableGenerationId,
        dataGenerationId,
        activePairBindingId: randomBytes(32).toString('hex'),
        executableRoot: executable.root,
        executableRootIdentity: executable.rootIdentity,
        dataDir,
        dataDirIdentity: rootIdentityV1(dataDir, invalid, process.platform),
        entrypointRelative: built.manifest.entrypointRelative,
        entrypointDigest: built.manifest.entries.find(({ path }) => path === built.manifest.entrypointRelative)!.sha256,
        uiRootRelative: built.manifest.uiRootRelative,
        executableInventoryDigest: executable.inventoryDigest,
        buildIdentity: built.manifest.buildIdentity,
        provenance: 'TEST_SIGNED_ISOLATED',
        platform: process.platform,
        arch: process.arch,
        schemaFamily: built.manifest.databaseSchema.family,
        schemaVersion: built.manifest.databaseSchema.output,
        restoreEpoch: 0,
      });
      const repoRoot = resolve(fileURLToPath(new URL('../../../..', import.meta.url)));
      const stableRuntimeNodePath = join(
        repoRoot,
        '.sapilume-toolchains',
        `node-v24.19.0-pnpm-10.30.3-${process.platform}-${process.arch}`,
        'runtime',
        process.platform === 'win32' ? 'node.exe' : 'bin/node',
      );
      const previousSecret = process.env['SAPILUME_TEST_SECRET'];
      process.env['SAPILUME_TEST_SECRET'] = 'MUST_NOT_INHERIT';
      try {
        await expect(
          runPackageCandidateAttestation({
            phase: 'ATTEST',
            stableRuntimeNodePath,
            isolatedTempRoot,
            operationId: randomUUID(),
            pair,
            packageDigest: verified.packageDigest,
            migrationPlanDigest: createHash('sha256')
              .update(Buffer.from(canonicalJsonScj1(migrationPlan), 'utf8'))
              .digest('hex'),
            candidateAttestationEntrypointRelative: built.manifest.candidateAttestationEntrypointRelative,
            candidateAttestationEntrypointDigest: built.manifest.entries.find(({ path }) => path === built.manifest.candidateAttestationEntrypointRelative)!
              .sha256,
            challenge: randomBytes(32).toString('base64url'),
          }),
        ).rejects.toThrow('ADVERSE_COMPLETE');
      } finally {
        if (previousSecret === undefined) delete process.env['SAPILUME_TEST_SECRET'];
        else process.env['SAPILUME_TEST_SECRET'] = previousSecret;
      }
      const results = JSON.parse(readFileSync(resultPath, 'utf8')) as Record<string, unknown>;
      expect(results).toMatchObject({
        profileRead: 'ERR_ACCESS_DENIED',
        serviceRead: 'ERR_ACCESS_DENIED',
        outsideWrite: 'ERR_ACCESS_DENIED',
        spawn: 'ERR_ACCESS_DENIED',
        worker: 'ERR_ACCESS_DENIED',
        addon: 'ERR_DLOPEN_DISABLED',
        symlink: 'ERR_ACCESS_DENIED',
        hardlink: 'ERR_ACCESS_DENIED',
      });
      expect(results['extraFd']).not.toBe('ALLOWED');
      expect(results['secret']).toBeNull();
      expect(existsSync(writeTarget)).toBe(false);
      expect(existsSync(join(dataDir, 'escape-link'))).toBe(false);
      expect(existsSync(join(dataDir, 'escape-hard'))).toBe(false);
    } catch (error) {
      productionResourceCleanupPolicy.rethrow(error, 'candidate permission fixture failed and descriptor cleanup failed', [() => closeSync(heldFd)]);
    }
    closeSync(heldFd);
  }, 30_000);
});
