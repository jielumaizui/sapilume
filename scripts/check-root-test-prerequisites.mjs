import { spawnSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { requirePublishedNodeRuntime } from './node-toolchain-runtime.mjs';
import { isSupportedNodeVersion } from '../apps/core/src/composition/node-runtime-policy.ts';
import { packageManagerCommand } from './package-manager-command.mjs';
import { requireLockedNativeHeaders } from './p2-gate-runtime.mjs';

const MIN_CODEX_VERSION = [0, 142, 0];

export function supportedCodexVersion(output) {
  const match = /^codex(?:-cli)?\s+(\d+)\.(\d+)\.(\d+)\b/u.exec(output.trim());
  if (match === null) return false;
  const version = match.slice(1).map(Number);
  for (let index = 0; index < version.length; index += 1) {
    if (version[index] !== MIN_CODEX_VERSION[index]) return version[index] > MIN_CODEX_VERSION[index];
  }
  return true;
}

export function checkRootTestPrerequisites(mode, environment = process.env) {
  if (!['test', 'performance'].includes(mode)) throw new Error('usage: test|performance');
  try {
    if (!isSupportedNodeVersion(process.versions.node)) throw new Error('unsupported Node');
    packageManagerCommand([], environment.npm_execpath);
  } catch {
    return 'use stable Node ^24.15.0 || >=26.0.0 and an installed pnpm JavaScript or native executable; see docs/development.md';
  }
  if (mode === 'performance') {
    try {
      const { toolchainRoot } = requirePublishedNodeRuntime();
      if (realpathSync.native(environment.npm_execpath) !== realpathSync.native(join(toolchainRoot, 'pnpm', 'bin', 'pnpm.cjs')))
        throw new Error('formal pnpm mismatch');
      requireLockedNativeHeaders('ROOT_TEST_PREREQUISITE_BLOCKED');
      if (typeof environment.SAPILUME_VERIFIED_NODE_ARCHIVE !== 'string') throw new Error('verified Node archive is missing');
    } catch {
      return 'run the root performance gate through run-locked-pnpm with explicit verified Node runtime and headers archives; see README cold-clone gates';
    }
  } else {
    if (environment.SAPILUME_NO_AUTO_OPEN === '1') return 'unset SAPILUME_NO_AUTO_OPEN for the root unit test gate';
    const codex = spawnSync('codex', ['--version'], { encoding: 'utf8', timeout: 10_000, env: environment, windowsHide: true });
    if (codex.error !== undefined || codex.status !== 0 || !supportedCodexVersion(codex.stdout)) {
      return 'provide Codex CLI >=0.142.0 on PATH for the native installer tests';
    }
  }
  return null;
}

if (process.argv[1] !== undefined && realpathSync.native(process.argv[1]) === realpathSync.native(fileURLToPath(import.meta.url))) {
  try {
    const issue = checkRootTestPrerequisites(process.argv[2]);
    if (issue !== null) {
      process.stderr.write(`ROOT_TEST_PREREQUISITE_BLOCKED: ${issue}\n`);
      process.exitCode = 1;
    }
  } catch (error) {
    process.stderr.write(`ROOT_TEST_PREREQUISITE_BLOCKED: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}
