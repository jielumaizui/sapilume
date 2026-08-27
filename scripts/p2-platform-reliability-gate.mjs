import { join, resolve } from 'node:path';

import { createP2GateRuntime } from './p2-gate-runtime.mjs';

const ROOT = resolve(import.meta.dirname, '..');
const PERFORMANCE_GATES = ['p2-portable-gate.mjs', 'p2-lifecycle-gate.mjs', 'p2-restore-gate.mjs', 'p2-package-gate.mjs', 'p2-diagnostics-gate.mjs'].map(
  (name) => join(ROOT, 'scripts', name),
);
const PLATFORM_TESTS = [
  'scripts/process-platform-contract.test.mjs',
  'scripts/print-node-toolchain-download-contract.test.mjs',
  'scripts/node-toolchain-contract.test.mjs',
  'scripts/node-toolchain-archive.test.mjs',
  'scripts/bootstrap-node-toolchain.test.mjs',
  'scripts/run-locked-pnpm.test.mjs',
  'scripts/install-p2-windows-agent.test.mjs',
  'scripts/p2-windows-ci-contract.test.mjs',
  'scripts/p2-windows-agent-installation-evidence.test.mjs',
  'scripts/p2-windows-ci-receipt.test.mjs',
  'scripts/p2-windows-cell-process-finalizer.test.mjs',
  'scripts/p2-windows-cell-process-owner.windows.test.mjs',
  'scripts/check-node-runtime-version.test.mjs',
];

function fail(message) {
  throw new Error(`P2_PLATFORM_RELIABILITY_GATE_FAILED: ${message}`);
}

try {
  if (process.argv.length !== 3 || !['test', 'performance'].includes(process.argv[2])) fail('usage: test|performance');
  const runtime = createP2GateRuntime({
    repositoryRoot: ROOT,
    requireNativeHeaders: true,
    errorCode: 'P2_PLATFORM_RELIABILITY_GATE_FAILED',
  });
  if (!runtime.checked(join(ROOT, 'scripts', 'check-node-runtime-version.mjs'))) process.exitCode = 1;
  else if (process.argv[2] === 'performance') {
    if (!PERFORMANCE_GATES.every((gate) => runtime.checked(gate, 'performance'))) process.exitCode = 1;
  } else if (
    !runtime.checked('--test', '--test-concurrency=1', ...PLATFORM_TESTS) ||
    !runtime.checked(join(ROOT, 'scripts', 'check-p2-platform-reliability.mjs')) ||
    !runtime.checked(join(ROOT, 'scripts', 'check-p2-platform-reliability-mutations.mjs'))
  ) {
    process.exitCode = 1;
  }
} catch (error) {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
}
