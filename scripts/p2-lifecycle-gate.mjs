import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { createP2GateRuntime } from './p2-gate-runtime.mjs';

const REPOSITORY_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const LIFECYCLE_TEST_FILES = Object.freeze([
  'src/composition/core-stack-lifecycle.test.ts',
  'src/composition/online-backup-restore.test.ts',
  'src/composition/installation-lifecycle-store.test.ts',
  'src/composition/installation-lifecycle-coordinator.test.ts',
  'src/composition/installation-lifecycle-baseline.test.ts',
  'src/composition/legacy-data-generation-materializer.test.ts',
  'src/main-retirement-entry.test.ts',
  'src/adapters/sqlite/database-child-process-handshake.test.ts',
  'src/composition/installation-lifecycle-repair.test.ts',
  'src/composition/lifecycle-core-start.integration.test.ts',
  'src/composition/stable-launcher-bundle.integration.test.ts',
  'src/composition/offline-restore.test.ts',
  'src/architecture/p2-platform-owner-boundaries.test.ts',
  'src/adapters/loopback-http/application-admission.test.ts',
  'src/adapters/loopback-http/application-admission-boundaries.test.ts',
  'src/composition/root-admission-recovery.test.ts',
]);

function fail(message) {
  throw new Error(`P2_LIFECYCLE_GATE_FAILED: ${message}`);
}

function main() {
  if (process.argv.length !== 3 || !['test', 'performance'].includes(process.argv[2])) {
    fail('usage: test|performance');
  }
  const { pnpm } = createP2GateRuntime({
    repositoryRoot: REPOSITORY_ROOT,
    errorCode: 'P2_LIFECYCLE_GATE_FAILED',
  });
  if (!pnpm('build') || !pnpm('build:stable-runtime')) return false;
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
