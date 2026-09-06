import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { runAllCleanups } from '../support/resource-cleanup.js';
import { resolveInstallLayout } from './install-layout.js';
import { attestInstalledArtifacts } from './installed-artifact-attestation.js';
import { lifecyclePayloadFixture } from '../test-support/installation-lifecycle-fixture.js';
import { walkArtifactFilesV1 } from './artifact-tree.js';
import { rootIdentityV1 } from './fs-target-discipline.js';
import { stableRuntimeContract, stableRuntimeExecutablePaths } from './stable-runtime-contract.js';
import { developmentExecutableContract, developmentExecutablePaths } from './development-executable-contract.js';

const host = {
  platform: process.platform === 'win32' ? ('win32' as const) : ('darwin' as const),
  arch: process.arch === 'x64' ? ('x64' as const) : ('arm64' as const),
};
const roots: string[] = [];

afterEach(() => {
  runAllCleanups(
    'installed artifact attestation fixture cleanup failed',
    roots
      .splice(0)
      .reverse()
      .map((root) => () => rmSync(root, { recursive: true, force: true })),
  );
});

describe('installed artifact attestation', () => {
  it('reconstructs both immutable inventories and rejects later byte drift', () => {
    const root = mkdtempSync(join(tmpdir(), 'sapilume-installed-attestation-'));
    roots.push(root);
    const layout = resolveInstallLayout({ HOME: join(root, 'home') }, join(root, 'installation'));
    mkdirSync(join(layout.stableLauncherPath, '..'), { recursive: true });
    writeFileSync(layout.stableLauncherPath, 'launcher', { mode: 0o600 });
    const runtimeEntrypoint = host.platform === 'win32' ? 'node.exe' : 'bin/node';
    mkdirSync(join(layout.stableRuntimeRoot, ...(host.platform === 'win32' ? [] : ['bin'])), { recursive: true });
    writeFileSync(join(layout.stableRuntimeRoot, ...runtimeEntrypoint.split('/')), 'node', { mode: 0o700 });
    chmodSync(join(layout.stableRuntimeRoot, ...runtimeEntrypoint.split('/')), 0o700);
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
      platform: host.platform,
      arch: host.arch,
      files: walkArtifactFilesV1({
        root: layout.stableRuntimeRoot,
        invalid: Error,
        executablePaths: stableRuntimeExecutablePaths(host.platform),
      }),
    });
    const executable = developmentExecutableContract({
      platform: host.platform,
      arch: host.arch,
      files: walkArtifactFilesV1({ root: executableRoot, invalid: Error, executablePaths: developmentExecutablePaths() }),
    });
    const payload = lifecyclePayloadFixture(layout.installationRoot, 'ACTIVE', host);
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
            executableRootIdentity: rootIdentityV1(executableRoot, Error, host.platform),
            dataDirIdentity: rootIdentityV1(dataDir, Error, host.platform),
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
