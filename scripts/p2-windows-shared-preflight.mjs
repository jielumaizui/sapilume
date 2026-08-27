import { resolve } from 'node:path';

import { createP2GateRuntime } from './p2-gate-runtime.mjs';

const REPOSITORY_ROOT = resolve(import.meta.dirname, '..');

const BRIDGE_TESTS = [
  'src/core-client.test.ts',
  'src/safe-files-error.test.ts',
  'src/safe-files.test.ts',
  'src/windows-desktop.test.ts',
  'src/windows-core-service.test.ts',
  'src/windows-desktop.windows-ci.integration.test.ts',
];

const CORE_SMOKE_TESTS = [
  'src/adapters/sqlite/global-schema-current.test.ts',
  'src/composition/artifact-materializer.test.ts',
  'src/composition/development-executable-contract.test.ts',
  'src/composition/fs-target-discipline.test.ts',
  'src/composition/installed-artifact-attestation.test.ts',
  'src/composition/lifecycle-operation-artifact.test.ts',
  'src/composition/portable-archive-format.test.ts',
  'src/composition/portable-archive-files.test.ts',
  'src/composition/installation-lifecycle-store.test.ts',
  'src/composition/package-format.test.ts',
  'src/composition/package-upgrade-activation-adverse.test.ts',
  'src/composition/package-upgrade-launcher-swap.test.ts',
  'src/composition/package-upgrade-store-contract.test.ts',
  'src/composition/doctor.test.ts',
  'src/composition/windows-process-identity.test.ts',
  'src/support/diagnostic-registry.test.ts',
];

// The stable launcher copies and executes the full locked runtime. Keep its
// original per-test timeout, but do not contend with the other Core files.
const CORE_SERIAL_TESTS = ['src/composition/stable-launcher-bundle.integration.test.ts'];

const PLATFORM_CLI_TESTS = ['scripts/process-platform-contract.test.mjs', 'scripts/run-locked-pnpm.test.mjs', 'scripts/install-p2-windows-agent.test.mjs'];

function fail(message) {
  throw new Error(`P2_WINDOWS_SHARED_PREFLIGHT_FAILED: ${message}`);
}

if (process.platform !== 'win32' || process.env.SAPILUME_ALLOW_WINDOWS_CI !== '1') {
  fail('requires an explicitly isolated Windows CI runner');
}
if (process.argv.length !== 2) fail('does not accept arguments');

const runtime = createP2GateRuntime({
  errorCode: 'P2_WINDOWS_SHARED_PREFLIGHT_FAILED',
  repositoryRoot: REPOSITORY_ROOT,
  requireNativeHeaders: true,
});
const commands = [
  ['build'],
  ['typecheck'],
  ['check:source-quality'],
  ['build:stable-runtime'],
  ['test:development-executable'],
  ['--filter', '@sapilume/agent-connector-bridge', 'exec', 'vitest', 'run', ...BRIDGE_TESTS],
  ['--filter', '@sapilume/core', 'exec', 'vitest', 'run', ...CORE_SMOKE_TESTS],
  ['--filter', '@sapilume/core', 'exec', 'vitest', 'run', ...CORE_SERIAL_TESTS],
];

for (const args of commands) {
  if (!runtime.pnpm(...args)) fail(`command failed: pnpm ${args.join(' ')}`);
}
if (!runtime.checked('--test', '--test-concurrency=1', ...PLATFORM_CLI_TESTS)) fail('platform CLI shim tests failed');
process.stdout.write(`${JSON.stringify({ schema: 'P2_WINDOWS_SHARED_PREFLIGHT_RESULT_V1', architecture: process.arch, status: 'PASS' })}\n`);
