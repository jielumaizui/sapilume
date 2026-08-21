import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { resolveInstallLayout } from './install-layout.js';
import { attestInstalledArtifacts } from './installed-artifact-attestation.js';
import { lifecyclePayloadFixture } from '../test-support/installation-lifecycle-fixture.js';
import { walkArtifactFilesV1 } from './artifact-tree.js';
import { rootIdentityV1 } from './fs-target-discipline.js';
import { stableRuntimeContract } from './stable-runtime-contract.js';
import { developmentExecutableContract } from './development-executable-contract.js';

describe('installed artifact attestation', () => {
  it('reconstructs both immutable inventories and rejects later byte drift', () => {
    const root = mkdtempSync(join(tmpdir(), 'sapilume-installed-attestation-'));
    const layout = resolveInstallLayout({ HOME: join(root, 'home') }, join(root, 'installation'));
    mkdirSync(join(layout.stableLauncherPath, '..'), { recursive: true });
    writeFileSync(layout.stableLauncherPath, 'launcher', { mode: 0o600 });
    mkdirSync(join(layout.stableRuntimeRoot, 'bin'), { recursive: true });
    writeFileSync(join(layout.stableRuntimeRoot, 'bin', 'node'), 'node', { mode: 0o700 });
    chmodSync(join(layout.stableRuntimeRoot, 'bin', 'node'), 0o700);
    writeFileSync(join(layout.stableRuntimeRoot, 'LICENSE'), 'license', { mode: 0o600 });
    const executableGenerationId = randomUUID();
    const dataGenerationId = randomUUID();
    const executableRoot = join(layout.generationsRoot, 'executable', executableGenerationId);
    const dataDir = join(layout.generationsRoot, 'data', dataGenerationId);
    mkdirSync(join(executableRoot, 'core'), { recursive: true });
    mkdirSync(join(executableRoot, 'control-center'), { recursive: true });
    mkdirSync(dataDir, { recursive: true });
    writeFileSync(join(executableRoot, 'core', 'main.mjs'), 'core', { mode: 0o700 });
    chmodSync(join(executableRoot, 'core', 'main.mjs'), 0o700);
    writeFileSync(join(executableRoot, 'control-center', 'index.html'), 'ui', { mode: 0o600 });
    const runtime = stableRuntimeContract({
      nodeVersion: '24.19.0',
      platform: 'darwin',
      arch: 'arm64',
      files: walkArtifactFilesV1({
        root: layout.stableRuntimeRoot,
        invalid: Error,
        executablePaths: new Set(['bin/node']),
      }),
    });
    const executable = developmentExecutableContract({
      platform: 'darwin',
      arch: 'arm64',
      files: walkArtifactFilesV1({ root: executableRoot, invalid: Error, executablePaths: new Set(['core/main.mjs']) }),
    });
    const payload = lifecyclePayloadFixture(layout.installationRoot, 'ACTIVE');
    if (payload.launcherControl.installationState.mode !== 'ACTIVE') throw new Error('fixture is not active');
    const pair = payload.launcherControl.installationState.activePair;
    const valid = {
      ...payload,
      launcherControl: {
        ...payload.launcherControl,
        stableLauncher: {
          ...payload.launcherControl.stableLauncher,
          path: layout.stableLauncherPath,
          digest: createHash('sha256').update('launcher').digest('hex'),
        },
        stableRuntime: {
          ...payload.launcherControl.stableRuntime,
          root: layout.stableRuntimeRoot,
          inventoryDigest: runtime.inventoryDigest,
        },
        installationState: {
          mode: 'ACTIVE' as const,
          retainedDataGeneration: null,
          activePair: {
            ...pair,
            executableGenerationId,
            dataGenerationId,
            executableRoot,
            dataDir,
            executableRootIdentity: rootIdentityV1(executableRoot, Error, 'darwin'),
            dataDirIdentity: rootIdentityV1(dataDir, Error, 'darwin'),
            entrypointDigest: createHash('sha256').update('core').digest('hex'),
            executableInventoryDigest: executable.executableInventoryDigest,
            buildIdentity: executable.buildIdentity,
          },
        },
      },
    };
    expect(() => attestInstalledArtifacts(layout, valid)).not.toThrow();
    writeFileSync(join(executableRoot, 'control-center', 'index.html'), 'changed', { mode: 0o600 });
    expect(() => attestInstalledArtifacts(layout, valid)).toThrow(/inventory/u);
  });
});
