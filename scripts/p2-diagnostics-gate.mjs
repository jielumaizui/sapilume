import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createP2GateRuntime } from './p2-gate-runtime.mjs';

const REPOSITORY_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const TEST_FILES = Object.freeze([
  'src/composition/doctor.test.ts',
  'src/support/diagnostic-registry.test.ts',
  'src/support/diagnostic-runner.test.ts',
  'src/support/diagnostic-sqlite-child.test.ts',
  'src/support/diagnostic-sqlite-process.test.ts',
  'src/support/diagnostics-read-model.test.ts',
  'src/composition/support-bundle.test.ts',
  'src/adapters/loopback-http/diagnostics-routes.test.ts',
  'src/architecture/p2-diagnostics-boundaries.test.ts',
]);

function fail(message) {
  throw new Error(`P2_DIAGNOSTICS_GATE_FAILED: ${message}`);
}
function main() {
  if (process.argv.length !== 3 || !['test', 'performance'].includes(process.argv[2])) fail('usage: test|performance');
  const runtime = createP2GateRuntime({
    repositoryRoot: REPOSITORY_ROOT,
    requireNativeHeaders: true,
    errorCode: 'P2_DIAGNOSTICS_GATE_FAILED',
  });
  if (!runtime.checked(join(REPOSITORY_ROOT, 'scripts', 'check-node-runtime-version.mjs'))) return false;
  if (!runtime.pnpm('build') || !runtime.pnpm('build:stable-runtime')) return false;
  return process.argv[2] === 'test'
    ? runtime.pnpm('--filter', '@sapilume/core', 'exec', 'vitest', 'run', ...TEST_FILES) &&
        runtime.pnpm(
          '--filter',
          '@sapilume/control-center',
          'exec',
          'vitest',
          'run',
          'src/features/diagnostics/SupportBundlePanel.test.tsx',
          'src/session/SessionProvider.test.tsx',
        ) &&
        runtime.checked(join(REPOSITORY_ROOT, 'scripts', 'check-p2-diagnostics-mutations.mjs'))
    : runtime.pnpm('--filter', '@sapilume/core', 'exec', 'vitest', 'run', '--config', 'vitest.performance.config.ts', 'performance/p2-diagnostics.test.ts');
}
try {
  if (!main()) process.exitCode = 1;
} catch (error) {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
}
