import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { createP2GateRuntime } from './p2-gate-runtime.mjs';

const REPOSITORY_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const RESTORE_TEST_FILES = Object.freeze([
  'src/architecture/p2-platform-owner-boundaries.test.ts',
  'src/adapters/sqlite/global-schema-portable-restore-migration.test.ts',
  'src/adapters/sqlite/portable-restore-operation-repository.test.ts',
  'src/adapters/sqlite/cognition-portable-export-repository.test.ts',
  'src/adapters/sqlite/judgment-standard-portable-order.test.ts',
  'src/adapters/sqlite/portable-archive-relationship-index.test.ts',
  'src/modules/action/action-portable.test.ts',
  'src/adapters/sqlite/source-evidence-portable-export-repository.test.ts',
  'src/composition/portable-archive-file-identity.test.ts',
  'src/composition/portable-archive-semantic.test.ts',
  'src/composition/portable-archive-metadata-only.test.ts',
  'src/composition/portable-restore-empty-target.test.ts',
  'src/composition/portable-staging-restore.test.ts',
  'src/composition/portable-archive-restore.test.ts',
  'src/composition/portable-restore-activation.test.ts',
  'src/composition/lifecycle-activation.test.ts',
  'src/composition/installation-lifecycle-store.test.ts',
  'src/composition/data-generation-materializer.test.ts',
  'src/composition/fs-target-discipline.test.ts',
  'src/composition/web-session-bootstrap.test.ts',
  'src/adapters/loopback-http/portable-archive-routes.test.ts',
]);

function fail(message) {
  throw new Error(`P2_RESTORE_GATE_FAILED: ${message}`);
}

function runTests(runtime) {
  const { checked, pnpm } = runtime;
  return [
    () => pnpm('build'),
    () => pnpm('build:stable-runtime'),
    () => checked('--test', 'scripts/check-p2-restore-schema-classification.test.mjs'),
    () => checked('scripts/check-p2-restore-schema-classification.mjs'),
    () => pnpm('--filter', '@sapilume/core', 'exec', 'vitest', 'run', ...RESTORE_TEST_FILES),
    () =>
      pnpm(
        '--filter',
        '@sapilume/control-center',
        'exec',
        'vitest',
        'run',
        'src/features/portable-archive/PortableArchivePanel.test.tsx',
        'src/features/portable-archive/PortableArchivePanel.restore.test.tsx',
      ),
    () => pnpm('exec', 'playwright', 'test', 'tests/e2e/p2-portable-restore.spec.ts', '--workers=1'),
    () => checked(join(REPOSITORY_ROOT, 'scripts', 'check-p2-restore-mutations.mjs')),
  ].every((step) => step());
}

function runPerformance(runtime) {
  const { pnpm } = runtime;
  return (
    pnpm('build') &&
    pnpm('--filter', '@sapilume/core', 'exec', 'vitest', 'run', '--config', 'vitest.performance.config.ts', 'performance/p2-portable-restore.test.ts')
  );
}

function main() {
  if (process.argv.length !== 3 || !['test', 'performance'].includes(process.argv[2])) {
    fail('usage: test|performance');
  }
  const runtime = createP2GateRuntime({
    repositoryRoot: REPOSITORY_ROOT,
    requireNativeHeaders: true,
    errorCode: 'P2_RESTORE_GATE_FAILED',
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
