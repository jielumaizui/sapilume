export function checkPlatformDenominatorContract(context) {
  const { fail, read, requireText } = context;
  const sharedPreflightScript = read('scripts/p2-windows-shared-preflight.mjs');
  requireText(
    sharedPreflightScript,
    "runtime.checked('--test', '--test-concurrency=1', ...PLATFORM_CLI_TESTS)",
    'shared Windows preflight runs process-spawning CLI tests concurrently',
  );
  for (const command of [
    "['build']",
    "['typecheck']",
    "['check:source-quality']",
    "['build:stable-runtime']",
    "['test:development-executable']",
    "'src/safe-files.test.ts'",
    "'src/safe-files-error.test.ts'",
    "'src/core-client.test.ts'",
    "'src/windows-desktop.test.ts'",
    "'src/windows-core-service.test.ts'",
    "'src/windows-desktop.windows-ci.integration.test.ts'",
    "'src/adapters/agent-connector/cli-process-runner.test.ts'",
    "'src/adapters/agent-connector/windows-process-tree.test.ts'",
    "'src/adapters/sqlite/database-backup.test.ts'",
    "'src/adapters/sqlite/database-backup-process.test.ts'",
    "'src/adapters/sqlite/database-child-process-entry-lifecycle.test.ts'",
    "'src/adapters/sqlite/database-child-process-supervisor.test.ts'",
    "'src/adapters/sqlite/database-checkpoint-process.test.ts'",
    "'src/adapters/sqlite/database-checkpoint-process-failure.test.ts'",
    "'src/adapters/sqlite/database-checkpoint-publication.test.ts'",
    "'src/adapters/sqlite/database-integrity.test.ts'",
    "'src/adapters/sqlite/global-schema-current.test.ts'",
    "'src/adapters/sqlite/windows-sqlite-backup-target.test.ts'",
    "'src/adapters/sqlite/windows-sqlite-database-initialization.test.ts'",
    "'src/adapters/sqlite/windows-sqlite-physical-files.test.ts'",
    "'src/composition/artifact-materializer.test.ts'",
    "'src/composition/artifact-security-platform-policy.test.ts'",
    "'src/composition/windows-artifact-copy-security.test.ts'",
    "'src/composition/windows-backup-snapshot-security.test.ts'",
    "'src/composition/backup-restore.test.ts'",
    "'src/composition/backup-restore-baseline-golden.test.ts'",
    "'src/composition/database-platform-policy.test.ts'",
    "'src/composition/development-executable-contract.test.ts'",
    "'src/composition/fs-target-discipline.test.ts'",
    "'src/composition/installed-artifact-attestation.test.ts'",
    "'src/composition/lifecycle-operation-artifact.test.ts'",
    "'src/composition/core-stack-lifecycle.test.ts'",
    "'src/composition/offline-restore.test.ts'",
    "'src/composition/online-backup-restore.test.ts'",
    "'src/composition/root-backup-restore.test.ts'",
    "'src/composition/runtime-platform-policy.test.ts'",
    "'src/composition/windows-core-runtime-composition.test.ts'",
    "'src/composition/windows-core-runtime-retirement.test.ts'",
    "'src/composition/windows-database-switch.test.ts'",
    "'src/composition/portable-archive-format.test.ts'",
    "'src/composition/portable-archive-files.test.ts'",
    "'src/composition/installation-lifecycle-store.test.ts'",
    "'src/composition/package-format.test.ts'",
    "'src/composition/package-upgrade-activation-adverse.test.ts'",
    "'src/composition/package-upgrade-launcher-swap.test.ts'",
    "'src/composition/package-upgrade-store-contract.test.ts'",
    "'src/composition/doctor.test.ts'",
    "'src/composition/windows-process-identity.test.ts'",
    "'src/support/diagnostic-registry.test.ts'",
    "'scripts/process-platform-contract.test.mjs'",
    "'scripts/run-locked-pnpm.test.mjs'",
    "'scripts/install-p2-windows-agent.test.mjs'",
    "'scripts/p2-windows-ci-contract.test.mjs'",
    "'scripts/p2-windows-agent-installation-evidence.test.mjs'",
    "'scripts/p2-windows-ci-receipt.test.mjs'",
    "'scripts/p2-windows-cell-process-finalizer.test.mjs'",
    "'scripts/p2-windows-cell-process-owner.windows.test.mjs'",
    "'src/windows-office-sandbox.windows-ci.integration.test.ts'",
  ]) {
    requireText(sharedPreflightScript, command, `shared Windows preflight omits ${command}`);
  }
  const lifecycleGateScript = read('scripts/p2-lifecycle-gate.mjs');
  for (const ownerSuite of ["'src/composition/core-stack-lifecycle.test.ts'", "'src/composition/online-backup-restore.test.ts'"]) {
    requireText(lifecycleGateScript, ownerSuite, `lifecycle gate omits ${ownerSuite}`);
  }
  const windowsSuiteScript = read('scripts/p2-windows-ci-suite.mjs');
  const windowsSuiteContract = read('scripts/p2-windows-ci-contract.mjs');
  requireText(windowsSuiteScript, 'assertWindowsCiSuiteCommands(suite, commands, fail);', 'x64 suites can pass with an empty command denominator');
  requireText(windowsSuiteContract, 'contains a command with no test owner', 'x64 suite commands can omit their test owner');
  requireText(windowsSuiteContract, 'passWithNoTests|allowNoTests', 'x64 suite commands can opt into a zero-test green');
  requireText(windowsSuiteScript, "for (const args of [['build'], ...commands])", 'x64 suites do not materialize their isolated build outputs');
  if (
    `${windowsSuiteScript}\n${windowsSuiteContract}`.includes("['typecheck']") ||
    `${windowsSuiteScript}\n${windowsSuiteContract}`.includes('check:p2-windows-shared-preflight')
  ) {
    fail('x64 suites repeat shared typecheck or bounded preflight tests');
  }

  const packageJson = JSON.parse(read('package.json'));
  const scripts = packageJson.scripts;
  if (scripts['check:p2-windows-shared-preflight'] !== 'node scripts/p2-windows-shared-preflight.mjs') {
    fail('shared Windows preflight script owner is absent');
  }
  if (scripts['test:performance:p2-platform-reliability'] !== 'node scripts/p2-platform-reliability-gate.mjs performance') {
    fail('platform performance owner is absent');
  }
  if (scripts['check:p2-platform-reliability'] !== 'node scripts/p2-platform-reliability-gate.mjs test') {
    fail('platform reliability owner is absent');
  }
  if (scripts['check:p2-06-local'] !== 'node scripts/p2-06-local-gate.mjs') fail('H total gate owner is absent');
  const rootPerformance = scripts['test:performance'];
  requireText(rootPerformance, 'pnpm test:performance:p2-platform-reliability', 'root performance omits H aggregate');
  for (const child of ['portable', 'lifecycle', 'restore', 'package', 'diagnostics']) {
    if (rootPerformance.includes(`test:performance:p2-${child}`)) fail(`root performance duplicates ${child}`);
  }
  const performanceOwner = read('scripts/p2-platform-reliability-gate.mjs');
  for (const child of ['portable', 'lifecycle', 'restore', 'package', 'diagnostics']) {
    requireText(performanceOwner, `p2-${child}-gate.mjs`, `platform performance omits ${child}`);
  }
  requireText(
    performanceOwner,
    "runtime.checked('--test', '--test-concurrency=1', ...PLATFORM_TESTS)",
    'platform reliability gate runs process-spawning CLI tests concurrently',
  );
  const portableGate = read('scripts/p2-portable-gate.mjs');
  requireText(portableGate, "checked('--test', '--test-concurrency=1', ...TOOLCHAIN_TEST_FILES)", 'portable gate runs process-spawning CLI tests concurrently');
  requireText(portableGate, "'src/composition/portable-archive-recovery.test.ts'", 'portable gate omits durable export recovery');
  const totalGate = read('scripts/p2-06-local-gate.mjs');
  let priorCommandOffset = -1;
  for (const command of [
    "['install', '--offline', '--frozen-lockfile']",
    "['build']",
    "['typecheck']",
    "['test']",
    "['test:coverage']",
    "['test:e2e']",
    "['test:performance']",
    "['test:p2-portable']",
    "['test:p2-lifecycle']",
    "['test:p2-restore']",
    "['test:p2-package']",
    "['test:p2-diagnostics']",
    "['check:p2-standing']",
    "['check:p1-global-invariants']",
    "['check:p2-platform-reliability']",
  ]) {
    const offset = totalGate.indexOf(command);
    if (offset <= priorCommandOffset) fail(`H total gate omits or reorders ${command}`);
    priorCommandOffset = offset;
  }
}
