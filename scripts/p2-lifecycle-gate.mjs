import { spawnSync } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { requirePublishedNodeRuntime } from './node-toolchain-runtime.mjs';

const REPOSITORY_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const LIFECYCLE_TEST_FILES = Object.freeze([
  'src/composition/installation-lifecycle-store.test.ts',
  'src/composition/installation-lifecycle-coordinator.test.ts',
  'src/composition/installation-lifecycle-repair.test.ts',
  'src/composition/lifecycle-core-start.integration.test.ts',
  'src/composition/stable-launcher-bundle.integration.test.ts',
  'src/composition/offline-restore.test.ts',
  'src/architecture/p2-platform-owner-boundaries.test.ts',
  'src/adapters/loopback-http/application-admission.test.ts',
]);

function fail(message) {
  throw new Error(`P2_LIFECYCLE_GATE_FAILED: ${message}`);
}

function run(nodeExecutable, argumentsList) {
  const result = spawnSync(nodeExecutable, argumentsList, {
    cwd: REPOSITORY_ROOT,
    env: {
      ...process.env,
      PATH: `${dirname(nodeExecutable)}:${process.env.PATH ?? ''}`,
      npm_config_offline: 'true',
      npm_config_prefer_offline: 'true',
      npm_config_update_notifier: 'false',
      npm_config_audit: 'false',
      npm_config_fund: 'false',
      PNPM_HOME: '',
      COREPACK_HOME: '',
    },
    stdio: 'inherit',
  });
  if (result.error !== undefined) fail(result.error.message);
  return result.status === 0;
}

function main() {
  if (process.argv.length !== 3 || !['test', 'performance'].includes(process.argv[2])) {
    fail('usage: test|performance');
  }
  const { nodeExecutable, toolchainRoot } = requirePublishedNodeRuntime();
  const pnpmEntrypoint = join(toolchainRoot, 'pnpm', 'bin', 'pnpm.cjs');
  const pnpm = (...argumentsList) => run(nodeExecutable, [pnpmEntrypoint, ...argumentsList]);
  const built = pnpm('--filter', '@sapilume/core', 'build');
  if (!built) return false;
  return process.argv[2] === 'test'
    ? pnpm('--filter', '@sapilume/core', 'exec', 'vitest', 'run', ...LIFECYCLE_TEST_FILES)
    : pnpm('--filter', '@sapilume/core', 'exec', 'vitest', 'run', '--config', 'vitest.performance.config.ts', 'performance/p2-installation-lifecycle.test.ts');
}

try {
  if (!main()) process.exitCode = 1;
} catch (error) {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
}
