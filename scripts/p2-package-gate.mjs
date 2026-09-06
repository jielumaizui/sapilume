import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createP2GateRuntime } from './p2-gate-runtime.mjs';
import { checkWindowsPlatformTestDenominator } from './p2-windows-platform-test-denominator.mjs';

const REPOSITORY_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const PACKAGE_TEST_FILES = Object.freeze([
  'src/composition/package-format.test.ts',
  'src/composition/package-trust-policy.test.ts',
  'src/composition/package-candidate-attestation.test.ts',
  'src/composition/package-candidate-permission-adverse.test.ts',
  'src/test-support/isolated-package-upgrade-harness.test.ts',
  'src/composition/package-upgrade.test.ts',
  'src/composition/package-upgrade-store-contract.test.ts',
  'src/composition/package-upgrade-activation-adverse.test.ts',
  'src/composition/package-upgrade-crash.test.ts',
  'src/composition/bounded-child-process.test.ts',
  'src/composition/stable-core-bootstrap.test.ts',
  'src/composition/e-build-v3-rollback.integration.test.ts',
  'src/composition/installation-lifecycle-store.test.ts',
  'src/composition/lifecycle-activation.test.ts',
  'src/composition/stable-launcher-store.test.ts',
  'src/composition/stable-launcher-bundle.integration.test.ts',
  'src/architecture/import-cycles.test.ts',
  'src/architecture/p2-package-upgrade-boundaries.test.ts',
]);

function fail(message) {
  throw new Error(`P2_PACKAGE_GATE_FAILED: ${message}`);
}

function main() {
  if (process.argv.length !== 3 || !['test', 'performance'].includes(process.argv[2])) fail('usage: test|performance');
  if (process.argv[2] === 'test') {
    const denominator = checkWindowsPlatformTestDenominator(REPOSITORY_ROOT, 'PACKAGE', fail);
    process.stdout.write(`${JSON.stringify(denominator)}\n`);
  }
  const runtime = createP2GateRuntime({
    repositoryRoot: REPOSITORY_ROOT,
    requireNativeHeaders: true,
    errorCode: 'P2_PACKAGE_GATE_FAILED',
  });
  if (!runtime.checked(join(REPOSITORY_ROOT, 'scripts', 'check-node-runtime-version.mjs'))) return false;
  if (!runtime.pnpm('build') || !runtime.pnpm('build:stable-runtime')) return false;
  return process.argv[2] === 'test'
    ? runtime.pnpm('--filter', '@sapilume/core', 'exec', 'vitest', 'run', ...PACKAGE_TEST_FILES) &&
        runtime.checked(join(REPOSITORY_ROOT, 'scripts', 'check-p2-package-mutations.mjs'))
    : runtime.pnpm('--filter', '@sapilume/core', 'exec', 'vitest', 'run', '--config', 'vitest.performance.config.ts', 'performance/p2-package-upgrade.test.ts');
}

try {
  if (!main()) process.exitCode = 1;
} catch (error) {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
}
