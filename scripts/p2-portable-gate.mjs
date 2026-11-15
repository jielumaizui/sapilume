import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { createP2GateRuntime } from './p2-gate-runtime.mjs';

const REPOSITORY_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

const PORTABLE_TEST_FILES = Object.freeze([
  'src/architecture/p2-platform-owner-boundaries.test.ts',
  'src/support/canonical-json.test.ts',
  'src/support/request-quiescence.test.ts',
  'src/support/backup-status-admission.test.ts',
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
  'src/adapters/sqlite/judgment-standard-portable-order.test.ts',
  'src/modules/action/action-portable.test.ts',
  'src/modules/data-lifecycle/portable-archive-facts.test.ts',
  'src/composition/portable-export-origins.test.ts',
  'src/composition/portable-owner-registry.test.ts',
  'src/composition/portable-owner-records.test.ts',
  'src/composition/portable-archive-format.test.ts',
  'src/composition/portable-archive-platform-policy.test.ts',
  'src/composition/portable-archive-semantic.test.ts',
  'src/composition/portable-archive-metadata-only.test.ts',
  'src/composition/portable-archive-files.test.ts',
  'src/composition/fs-target-discipline.test.ts',
  'src/composition/portable-archive-export.test.ts',
  'src/composition/portable-archive-recovery.test.ts',
  'src/adapters/loopback-http/portable-archive-routes.test.ts',
  // C changes the native shared export owner. These existing human-readable
  // archive paths are therefore part of its regression denominator.
  'src/composition/export-composer.test.ts',
  'src/adapters/loopback-http/export-routes.test.ts',
  'src/composition/backup-archive.test.ts',
  'src/composition/backup-progress.test.ts',
  'src/composition/backup-restore.test.ts',
  'src/composition/global-backup-contract.test.ts',
  'src/adapters/sqlite/database-backup-process.test.ts',
  'src/adapters/sqlite/database-backup.test.ts',
  'src/composition/root-backup-restore.test.ts',
]);

const TOOLCHAIN_TEST_FILES = Object.freeze([
  'scripts/p2-portable-performance.test.mjs',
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

function runTests(runtime) {
  const { checked, pnpm } = runtime;
  return [
    () => pnpm('build'),
    () => pnpm('build:stable-runtime'),
    () => pnpm('--filter', '@sapilume/agent-connector-bridge', 'exec', 'vitest', 'run', 'src/safe-files.test.ts'),
    () => pnpm('--filter', '@sapilume/core', 'exec', 'vitest', 'run', ...PORTABLE_TEST_FILES),
    () => pnpm('--filter', '@sapilume/control-center', 'exec', 'vitest', 'run', 'src/features/portable-archive/PortableArchivePanel.test.tsx'),
    () => pnpm('exec', 'playwright', 'test', 'tests/e2e/p2-portable-archive.spec.ts'),
    () => checked(join(REPOSITORY_ROOT, 'scripts', 'check-p2-portable-mutations.mjs')),
    () => checked('--test', '--test-concurrency=1', ...TOOLCHAIN_TEST_FILES),
  ].every((step) => step());
}

function runPerformance(runtime) {
  const { checked, pnpm } = runtime;
  return [
    () => pnpm('build'),
    () => checked(join(REPOSITORY_ROOT, 'scripts', 'p2-portable-prewire.mjs')),
    () => checked(join(REPOSITORY_ROOT, 'scripts', 'p2-portable-performance.mjs')),
  ].every((step) => step());
}

function main() {
  if (process.argv.length !== 3 || !['test', 'performance'].includes(process.argv[2])) {
    fail('usage: test|performance');
  }
  const runtime = createP2GateRuntime({
    repositoryRoot: REPOSITORY_ROOT,
    requireNativeHeaders: true,
    errorCode: 'P2_PORTABLE_GATE_FAILED',
  });
  if (!runtime.checked(join(REPOSITORY_ROOT, 'scripts', 'check-node-runtime-version.mjs'))) {
    process.exitCode = 1;
    return;
  }
  const passed = process.argv[2] === 'test' ? runTests(runtime) : runPerformance(runtime);
  if (!passed) process.exitCode = 1;
}

try {
  main();
} catch (error) {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
}
