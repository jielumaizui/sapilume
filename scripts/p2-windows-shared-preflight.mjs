import { resolve } from 'node:path';

import { createP2GateRuntime } from './p2-gate-runtime.mjs';
import { checkWindowsPlatformTestDenominator } from './p2-windows-platform-test-denominator.mjs';

const REPOSITORY_ROOT = resolve(import.meta.dirname, '..');

const BRIDGE_TESTS = [
  'src/core-client.test.ts',
  'src/core-client-continuity.test.ts',
  'src/core-client-lifecycle.test.ts',
  'src/core-client-capability-budget.test.ts',
  'src/core-client.windows-credential.test.ts',
  'src/loopback-connection.test.ts',
  'src/safe-files-error.test.ts',
  'src/safe-files.test.ts',
  'src/windows-desktop.test.ts',
  'src/windows-core-service.test.ts',
  'src/windows-desktop.windows-ci.integration.test.ts',
  'src/windows-office-sandbox.windows-ci.integration.test.ts',
];

const CORE_SMOKE_TESTS = [
  'src/adapters/agent-connector/cli-process-runner.test.ts',
  'src/adapters/agent-connector/windows-process-tree.test.ts',
  'src/adapters/sqlite/database-backup.test.ts',
  'src/adapters/sqlite/database-backup-process.test.ts',
  'src/adapters/sqlite/database-child-process-entry-lifecycle.test.ts',
  'src/adapters/sqlite/database-child-process-supervisor.test.ts',
  'src/adapters/sqlite/database-checkpoint-process.test.ts',
  'src/adapters/sqlite/database-checkpoint-process-failure.test.ts',
  'src/adapters/sqlite/database-checkpoint-publication.test.ts',
  'src/adapters/sqlite/database-integrity.test.ts',
  'src/adapters/sqlite/global-schema-current.test.ts',
  'src/adapters/sqlite/windows-sqlite-backup-target.test.ts',
  'src/adapters/sqlite/windows-sqlite-database-initialization.test.ts',
  'src/adapters/sqlite/windows-sqlite-physical-files.test.ts',
  'src/composition/artifact-materializer.test.ts',
  'src/composition/artifact-security-platform-policy.test.ts',
  'src/composition/windows-artifact-copy-security.test.ts',
  'src/composition/windows-backup-snapshot-security.test.ts',
  'src/composition/backup-restore.test.ts',
  'src/composition/backup-restore-baseline-golden.test.ts',
  'src/composition/database-platform-policy.test.ts',
  'src/composition/development-executable-contract.test.ts',
  'src/composition/fs-target-discipline.test.ts',
  'src/composition/installed-artifact-attestation.test.ts',
  'src/composition/lifecycle-operation-artifact.test.ts',
  'src/composition/core-stack-lifecycle.test.ts',
  'src/composition/offline-restore.test.ts',
  'src/composition/online-backup-restore.test.ts',
  'src/composition/root-backup-restore.test.ts',
  'src/composition/runtime-platform-policy.test.ts',
  'src/composition/windows-core-runtime-composition.test.ts',
  'src/composition/windows-core-runtime-retirement.test.ts',
  'src/composition/windows-database-switch.test.ts',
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
  'src/test-support/cognition-fixture.test.ts',
];

// The stable launcher copies and executes the full locked runtime. Keep its
// original per-test timeout, but do not contend with the other Core files.
const CORE_SERIAL_TESTS = ['src/composition/stable-launcher-bundle.integration.test.ts'];

const P5_CONTROL_CENTER_TESTS = [
  'src/pages/CognitionHivePage.test.tsx',
  'src/pages/CognitionWorkshopPage.test.tsx',
  'src/pages/SourcesPage.test.tsx',
  'src/features/agents/RunInspectorContent.test.tsx',
  'src/i18n.test.ts',
];

const PLATFORM_CLI_TESTS = [
  'scripts/process-platform-contract.test.mjs',
  'scripts/run-locked-pnpm.test.mjs',
  'scripts/install-p2-windows-agent.test.mjs',
  'scripts/p2-windows-agent-inventory.test.mjs',
  'scripts/p2-windows-ci-contract.test.mjs',
  'scripts/p2-windows-platform-test-denominator.test.mjs',
  'scripts/p2-windows-agent-installation-evidence.test.mjs',
  'scripts/p2-windows-ci-receipt.test.mjs',
  'scripts/p2-windows-cell-process-finalizer.test.mjs',
  'scripts/p2-windows-cell-process-owner.windows.test.mjs',
  'scripts/p2-gate-runtime.windows.test.mjs',
  'scripts/p2-complete-gate-plan.test.mjs',
  'scripts/p2-performance-command-plan.test.mjs',
];

function fail(message) {
  throw new Error(`P2_WINDOWS_SHARED_PREFLIGHT_FAILED: ${message}`);
}

if (process.platform !== 'win32' || process.env.SAPILUME_ALLOW_WINDOWS_CI !== '1') {
  fail('requires an explicitly isolated Windows CI runner');
}
if (process.argv.length !== 2) fail('does not accept arguments');

const denominator = checkWindowsPlatformTestDenominator(REPOSITORY_ROOT, 'SHARED_PREFLIGHT', fail);
process.stdout.write(`${JSON.stringify(denominator)}\n`);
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
  ['--filter', '@sapilume/control-center', 'exec', 'vitest', 'run', ...P5_CONTROL_CENTER_TESTS],
];

for (const args of commands) {
  if (!runtime.pnpm(...args)) fail(`command failed: pnpm ${args.join(' ')}`);
}
if (!runtime.checked('--test', '--test-concurrency=1', ...PLATFORM_CLI_TESTS)) fail('platform CLI shim tests failed');
process.stdout.write(`${JSON.stringify({ schema: 'P2_WINDOWS_SHARED_PREFLIGHT_RESULT_V1', architecture: process.arch, status: 'PASS' })}\n`);
