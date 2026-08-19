import { spawnSync } from 'node:child_process';
import { lstatSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { requirePublishedNodeRuntime } from './node-toolchain-runtime.mjs';

const REPOSITORY_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

const PORTABLE_TEST_FILES = Object.freeze([
  'src/architecture/p2-platform-owner-boundaries.test.ts',
  'src/support/canonical-json.test.ts',
  'src/support/request-quiescence.test.ts',
  'src/support/durable-work/durable-work-runner.test.ts',
  'src/composition/application-writer-denominator.test.ts',
  'src/adapters/sqlite/global-schema-current.test.ts',
  'src/adapters/sqlite/global-schema-portable-archive-migration.test.ts',
  'src/adapters/sqlite/portable-archive-operation-repository.test.ts',
  'src/adapters/sqlite/portable-archive-relationship-index.test.ts',
  'src/adapters/sqlite/user-control-portable-export-repository.test.ts',
  'src/adapters/sqlite/data-lifecycle-portable-export-repository.test.ts',
  'src/adapters/sqlite/source-evidence-portable-export-repository.test.ts',
  'src/adapters/sqlite/cognition-portable-export-repository.test.ts',
  'src/modules/data-lifecycle/portable-archive-facts.test.ts',
  'src/composition/portable-export-origins.test.ts',
  'src/composition/portable-owner-registry.test.ts',
  'src/composition/portable-owner-records.test.ts',
  'src/composition/portable-archive-format.test.ts',
  'src/composition/portable-archive-semantic.test.ts',
  'src/composition/portable-archive-files.test.ts',
  'src/composition/fs-target-discipline.test.ts',
  'src/composition/portable-archive-export.test.ts',
  'src/adapters/loopback-http/portable-archive-routes.test.ts',
  // C changes the native shared export owner. These existing human-readable
  // archive paths are therefore part of its regression denominator.
  'src/composition/export-composer.test.ts',
  'src/adapters/loopback-http/export-routes.test.ts',
  'src/composition/backup-archive.test.ts',
  'src/composition/backup-progress.test.ts',
  'src/composition/backup-restore.test.ts',
  'src/composition/global-backup-contract.test.ts',
  'src/adapters/sqlite/database-backup.test.ts',
  'src/composition/root-backup-restore.test.ts',
]);

const TOOLCHAIN_TEST_FILES = Object.freeze([
  'scripts/p2-portable-prewire.test.mjs',
  'scripts/run-locked-pnpm.test.mjs',
  'scripts/node-toolchain-contract.test.mjs',
  'scripts/node-toolchain-archive.test.mjs',
  'scripts/bootstrap-node-toolchain.test.mjs',
  'scripts/check-node-runtime-version.test.mjs',
]);

function fail(message) {
  throw new Error(`P2_PORTABLE_GATE_FAILED: ${message}`);
}

function regularDirectory(path, message) {
  const entry = lstatSync(path, { bigint: true });
  if (!entry.isDirectory() || entry.isSymbolicLink()) fail(message);
}

/**
 * `run-locked-pnpm` creates this exact ephemeral header root from an explicit
 * verified Node archive. Refusing to start a native-capable gate without it
 * prevents node-gyp's destructive missing-header cleanup path.
 */
function requireLockedNativeHeaders() {
  const headersRoot = process.env.npm_config_nodedir;
  if (typeof headersRoot !== 'string' || !isAbsolute(headersRoot)) {
    fail('requires run-locked-pnpm with an explicit verified Node archive');
  }
  regularDirectory(headersRoot, 'locked Node headers are not a regular directory');
  const nodeHeader = join(headersRoot, 'include', 'node', 'node.h');
  const header = lstatSync(nodeHeader, { bigint: true });
  if (!header.isFile() || header.isSymbolicLink()) fail('locked Node headers are incomplete');
}

function checked(nodeExecutable, argumentsList) {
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
  if (result.status !== 0) process.exitCode = result.status ?? 1;
  return result.status === 0;
}

function pnpm(nodeExecutable, pnpmEntrypoint, ...argumentsList) {
  return checked(nodeExecutable, [pnpmEntrypoint, ...argumentsList]);
}

function verifyRuntime(nodeExecutable) {
  return checked(nodeExecutable, [join(REPOSITORY_ROOT, 'scripts', 'check-node-runtime-version.mjs')]);
}

function runTests(nodeExecutable, pnpmEntrypoint) {
  return [
    () => pnpm(nodeExecutable, pnpmEntrypoint, '--filter', '@sapilume/agent-connector-bridge', 'build'),
    () => pnpm(nodeExecutable, pnpmEntrypoint, '--filter', '@sapilume/core', 'build'),
    () => pnpm(nodeExecutable, pnpmEntrypoint, '--filter', '@sapilume/control-center', 'build'),
    () => pnpm(nodeExecutable, pnpmEntrypoint, '--filter', '@sapilume/agent-connector-bridge', 'exec', 'vitest', 'run', 'src/safe-files.test.ts'),
    () => pnpm(nodeExecutable, pnpmEntrypoint, '--filter', '@sapilume/core', 'exec', 'vitest', 'run', ...PORTABLE_TEST_FILES),
    () => pnpm(nodeExecutable, pnpmEntrypoint, '--filter', '@sapilume/control-center', 'exec', 'vitest', 'run', 'src/features/portable-archive/PortableArchivePanel.test.tsx'),
    () => pnpm(nodeExecutable, pnpmEntrypoint, 'exec', 'playwright', 'test', 'tests/e2e/p2-portable-archive.spec.ts'),
    () => checked(nodeExecutable, [join(REPOSITORY_ROOT, 'scripts', 'check-p2-portable-mutations.mjs')]),
    () => checked(nodeExecutable, ['--test', ...TOOLCHAIN_TEST_FILES]),
  ].every((step) => step());
}

function runPerformance(nodeExecutable, pnpmEntrypoint) {
  return [
    () => pnpm(nodeExecutable, pnpmEntrypoint, '--filter', '@sapilume/core', 'build'),
    () => checked(nodeExecutable, [join(REPOSITORY_ROOT, 'scripts', 'p2-portable-prewire.mjs')]),
    () => checked(nodeExecutable, [join(REPOSITORY_ROOT, 'scripts', 'p2-portable-performance.mjs')]),
  ].every((step) => step());
}

function main() {
  if (process.argv.length !== 3 || !['test', 'performance'].includes(process.argv[2])) {
    fail('usage: test|performance');
  }
  const { nodeExecutable, toolchainRoot } = requirePublishedNodeRuntime();
  requireLockedNativeHeaders();
  const pnpmEntrypoint = join(toolchainRoot, 'pnpm', 'bin', 'pnpm.cjs');
  if (!verifyRuntime(nodeExecutable)) return;
  const passed = process.argv[2] === 'test'
    ? runTests(nodeExecutable, pnpmEntrypoint)
    : runPerformance(nodeExecutable, pnpmEntrypoint);
  if (!passed) process.exitCode = 1;
}

try {
  main();
} catch (error) {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
}
