import { assertP2WindowsPerformancePlan } from '../p2-performance-command-plan.mjs';
import { WINDOWS_CI_SUITE_COMMANDS } from '../p2-windows-ci-contract.mjs';
import { checkWindowsPlatformTestDenominator } from '../p2-windows-platform-test-denominator.mjs';

export function checkPlatformDenominatorContract(context) {
  const { fail, read, requireText, root } = context;
  checkWindowsPlatformTestDenominator(root, 'PACKAGE', fail);
  checkWindowsPlatformTestDenominator(root, 'SHARED_PREFLIGHT', fail);
  const sharedPreflightScript = read('scripts/p2-windows-shared-preflight.mjs');
  requireText(
    sharedPreflightScript,
    "runtime.checked('--test', '--test-concurrency=1', ...PLATFORM_CLI_TESTS)",
    'shared Windows preflight runs process-spawning CLI tests concurrently',
  );
  const mutationRunner = read('scripts/check-p2-platform-reliability-mutations.mjs');
  const mutationSourceDirectories = "const SOURCE_DIRECTORIES = Object.freeze(['.github', 'apps', 'db', 'integrations', 'packages', 'scripts', 'tests']);";
  const mutationSourceRootFiles = [
    'const SOURCE_ROOT_FILES = Object.freeze([',
    "  '.clang-format',",
    "  '.gitattributes',",
    "  '.node-version',",
    "  'biome.json',",
    "  'package.json',",
    "  'playwright.config.ts',",
    "  'playwright.performance.config.ts',",
    "  'pnpm-lock.yaml',",
    "  'pnpm-workspace.yaml',",
    "  'tsconfig.base.json',",
    "  'tsconfig.e2e.json',",
    "  'vitest.workspace-source-aliases.ts',",
    ']);',
  ].join('\n');
  requireText(mutationRunner, mutationSourceDirectories, 'platform mutation scratch omits a source directory');
  requireText(mutationRunner, mutationSourceRootFiles, 'platform mutation scratch omits a root source file');
  requireText(mutationRunner, 'for (const directory of SOURCE_DIRECTORIES)', 'platform mutation scratch bypasses its source-directory owner');
  requireText(mutationRunner, 'for (const file of SOURCE_ROOT_FILES)', 'platform mutation scratch bypasses its root-file owner');
  for (const command of [
    "['build']",
    "['typecheck']",
    "['check:source-quality']",
    "['build:stable-runtime']",
    "['test:development-executable']",
    "'src/safe-files.test.ts'",
    "'src/safe-files-error.test.ts'",
    "'src/core-client.test.ts'",
    "'src/core-client-continuity.test.ts'",
    "'src/core-client-lifecycle.test.ts'",
    "'src/core-client-capability-budget.test.ts'",
    "'src/core-client.windows-credential.test.ts'",
    "'src/loopback-connection.test.ts'",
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
    "'src/test-support/cognition-fixture.test.ts'",
    "'scripts/process-platform-contract.test.mjs'",
    "'scripts/run-locked-pnpm.test.mjs'",
    "'scripts/install-p2-windows-agent.test.mjs'",
    "'scripts/p2-windows-ci-contract.test.mjs'",
    "'scripts/p2-windows-platform-test-denominator.test.mjs'",
    "'scripts/p2-windows-agent-installation-evidence.test.mjs'",
    "'scripts/p2-windows-ci-receipt.test.mjs'",
    "'scripts/p2-windows-cell-process-finalizer.test.mjs'",
    "'scripts/p2-windows-cell-process-owner.windows.test.mjs'",
    "'scripts/p2-gate-runtime.windows.test.mjs'",
    "'scripts/p2-complete-gate-plan.test.mjs'",
    "'scripts/p2-performance-command-plan.test.mjs'",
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
  requireText(
    windowsSuiteContract,
    'export const WINDOWS_CORE_COVERAGE_COMMAND_TIMEOUT_MS = 35 * 60_000;',
    'resource-bounded Core coverage contracts to the generic command deadline',
  );
  requireText(windowsSuiteScript, 'runtime.pnpmResult(args, { timeoutMs })', 'x64 suites bypass the Core coverage command deadline owner');
  if (
    Object.values(WINDOWS_CI_SUITE_COMMANDS)
      .flat()
      .some((command) => command.includes('typecheck') || command.includes('check:p2-windows-shared-preflight'))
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
  if (scripts['check:p2-standing'] !== 'node scripts/check-p2-standing-consistency.mjs --run-tests') {
    fail('standing consistency owner is absent');
  }
  if (scripts['check:p2-06-local'] !== 'node scripts/p2-06-local-gate.mjs') fail('H total gate owner is absent');
  const rootPerformance = scripts['test:performance'];
  assertP2WindowsPerformancePlan(scripts, fail);
  requireText(rootPerformance, 'pnpm test:performance:p2-platform-reliability', 'root performance omits H aggregate');
  for (const child of ['portable', 'lifecycle', 'restore', 'package', 'diagnostics']) {
    if (rootPerformance.includes(`test:performance:p2-${child}`)) fail(`root performance duplicates ${child}`);
  }
  const performanceOwner = read('scripts/p2-platform-reliability-gate.mjs');
  const performancePlanOwner = read('scripts/p2-performance-command-plan.mjs');
  for (const child of ['portable', 'lifecycle', 'restore', 'package', 'diagnostics']) {
    requireText(performancePlanOwner, `p2-${child}-gate.mjs`, `platform performance omits ${child}`);
  }
  requireText(performanceOwner, 'P2_PLATFORM_PERFORMANCE_GATE_PLAN', 'platform performance bypasses its derived child deadlines');
  requireText(performanceOwner, "process.platform !== 'win32'", 'platform performance changes the POSIX parent deadline');
  requireText(performanceOwner, 'timeoutMs: gate.deadlineMilliseconds', 'platform performance child deadline is not derived from its subtree');
  requireText(performanceOwner, "'scripts/p2-performance-command-plan.test.mjs'", 'platform reliability omits the performance-plan oracle');
  requireText(performanceOwner, "'scripts/p2-complete-gate-plan.test.mjs'", 'platform reliability omits the complete-gate-plan oracle');
  requireText(
    performanceOwner,
    "runtime.checked('--test', '--test-concurrency=1', ...PLATFORM_TESTS)",
    'platform reliability gate runs process-spawning CLI tests concurrently',
  );
  requireText(read('apps/core/vitest.config.ts'), 'maxWorkers: 2,', 'Core regular tests do not share the formal worker contention bound');
  for (const gatePath of ['scripts/p2-portable-gate.mjs', 'scripts/p2-restore-gate.mjs']) {
    const gate = read(gatePath);
    for (const testPath of ['src/composition/portable-archive-semantic.test.ts', 'src/composition/portable-archive-metadata-only.test.ts']) {
      requireText(gate, `'${testPath}'`, `${gatePath} omits ${testPath}`);
    }
  }
  const portableGate = read('scripts/p2-portable-gate.mjs');
  requireText(portableGate, "checked('--test', '--test-concurrency=1', ...TOOLCHAIN_TEST_FILES)", 'portable gate runs process-spawning CLI tests concurrently');
  requireText(portableGate, "'src/composition/portable-archive-recovery.test.ts'", 'portable gate omits durable export recovery');
  requireText(
    read('apps/core/src/composition/backup-archive.test.ts'),
    "const BACKUP_ARCHIVE_MULTIPHASE_TEST_OPTIONS = process.platform === 'win32' ? { timeout: 3 * 5_000 } : {};",
    'Windows backup archive multiphase test loses its phase-derived watchdog',
  );
  requireText(
    read('apps/core/src/composition/portable-archive-semantic.test.ts'),
    "const CROSS_PLATFORM_SEMANTIC_MULTIPHASE_TEST_OPTIONS = process.platform === 'win32' ? { timeout: 7 * 5_000 } : {};",
    'Windows cross-platform semantic multiphase test loses its phase-derived watchdog',
  );
  const totalGate = read('scripts/p2-06-local-gate.mjs');
  requireText(totalGate, 'runCompleteGatePlan(plan,', 'H total gate does not preserve the complete PASS/RED/BLOCKED denominator');
  if (totalGate.includes('TOTAL_GATE_COMMANDS.every')) fail('H total gate still stops at the first RED');
  requireText(totalGate, 'continuable: receipt.blocker === null', 'H total gate does not propagate an unsafe final performance leaf to later stages');
  if (totalGate.includes('continuable: receipt.notExecuted.length === 0')) {
    fail('H total gate infers performance safety from blocked descendants instead of the canonical blocker');
  }
  const completeGatePlan = read('scripts/p2-complete-gate-plan.mjs');
  requireText(completeGatePlan, 'for (const entry of plan) {', 'complete gate plan no longer traverses the full executable denominator');
  requireText(completeGatePlan, "status: passed ? 'PASS' : 'RED'", 'complete gate plan no longer records each direct verdict');
  requireText(completeGatePlan, "status: 'BLOCKED'", 'complete gate plan no longer records blocked descendants');
  requireText(totalGate, 'runSerialGatePlan(P2_WINDOWS_PERFORMANCE_LEAF_PLAN', 'H total gate bypasses the Windows performance DAG');
  requireText(
    totalGate,
    "  if (command[0] === 'test:performance') return runWindowsPerformancePlan(runtime);",
    'H total gate still applies the default command deadline to the serial performance DAG',
  );
  requireText(
    totalGate,
    'const P1_GLOBAL_INVARIANTS_DEADLINE_MS = (35 + 360 + 7 * 15 + 15) * 60_000;',
    'H total gate contracts the P1 global invariant aggregate below its current serial workload budget',
  );
  requireText(
    totalGate,
    "if (command[0] === 'check:p1-global-invariants')",
    'H total gate does not select the P1 global invariant sequence on every supported local platform',
  );
  if (totalGate.includes("process.platform === 'win32' && command[0] === 'check:p1-global-invariants'")) {
    fail('H total gate applies the proven P1 global invariant deadline only on Windows');
  }
  requireText(
    totalGate,
    'runtime.pnpmResult(command, { timeoutMs: P1_GLOBAL_INVARIANTS_DEADLINE_MS })',
    'H total gate does not apply the P1 global invariant sequence deadline',
  );
  requireText(
    read('scripts/check-p2-adverse-behavior.mjs'),
    "const maxWorkers = process.platform === 'win32' ? '2' : '4';",
    'P1 adverse behavior restores Windows process-test oversubscription',
  );
  const backupLargePerformance = read('apps/core/performance/p1-global-backup-large.test.ts');
  requireText(backupLargePerformance, '{ timeout: 30 * 60_000 }', 'backup-large legal leaf deadline drifted from the aggregate plan');
  requireText(
    backupLargePerformance,
    "const TWO_GIB_SAMPLES = process.platform === 'win32' ? 20 : 5;",
    'backup-large Windows percentile denominator drifted below 20 samples',
  );
  requireText(backupLargePerformance, 'run <= TWO_GIB_SAMPLES', 'backup-large measured loop bypasses its percentile denominator');
  const sourcePerformance = read('apps/core/performance/p1-global-source.test.ts');
  requireText(sourcePerformance, '{ timeout: 30 * 60_000 }', 'source legal leaf deadline drifted from the aggregate plan');
  requireText(sourcePerformance, '{ timeout: 20 * 60_000 }', 'source cascade legal leaf deadline drifted from the aggregate plan');
  requireText(read('apps/core/performance/p1-global-hive.test.ts'), '{ timeout: 10 * 60_000 }', 'Hive legal leaf deadline drifted from the aggregate plan');
  requireText(read('playwright.performance.config.ts'), 'timeout: 15 * 60_000', 'Playwright legal leaf deadline drifted from the aggregate plan');
  const processMessage = read('tests/e2e/process-message.ts');
  requireText(
    processMessage,
    'forbiddenTypes: readonly string[] = [],\n  deadlineMilliseconds = PROCESS_MESSAGE_DEADLINE_MS,\n): Promise<ProcessMessage>',
    'E2E process message wait has no canonical deadline',
  );
  requireText(processMessage, "child.once('disconnect', onDisconnect)", 'E2E process message wait ignores IPC disconnect');
  requireText(processMessage, 'await runCleanupStep(cleanup, index, stepDeadlineMilliseconds)', 'E2E cleanup can block before reaching the force owner');
  requireText(processMessage, 'export async function runE2EWithCleanup(', 'E2E fixture cannot preserve primary and cleanup failures together');
  for (const path of [
    'tests/e2e/control-center-fixture.ts',
    'tests/e2e/f1-cognition-loop.spec.ts',
    'tests/e2e/f1-data-use.spec.ts',
    'tests/e2e/f1-model-profile.spec.ts',
    'tests/e2e/f2-conversation-history.spec.ts',
    'tests/e2e/f2-directory-sync.spec.ts',
    'tests/e2e/f2-exports.spec.ts',
  ]) {
    const fixture = read(path);
    requireText(fixture, 'await shutdownCoreProcess(child);', `E2E fixture bypasses bounded Core shutdown: ${path}`);
    if (fixture.includes("const stopped = waitForProcessMessage(child, 'core-stopped')")) fail(`E2E fixture retains an unbounded Core shutdown copy: ${path}`);
  }
  const controlCenterFixture = read('tests/e2e/control-center-fixture.ts');
  const fixtureCleanup = controlCenterFixture.slice(controlCenterFixture.lastIndexOf("await runE2EWithCleanup('Control Center fixture'"));
  let priorCleanupOffset = -1;
  for (const owner of ['stopCoreInstance', 'shutdownCredentialBroker(broker)', 'processOwner.close()', 'rmSync(installationRoot']) {
    const offset = fixtureCleanup.indexOf(owner);
    if (offset <= priorCleanupOffset) fail(`Control Center cleanup omits or reorders ${owner}`);
    priorCleanupOffset = offset;
  }
  const commandWorker = read('tests/e2e/command-worker.mjs');
  requireText(commandWorker, 'if (!notifyParent) setImmediate(() => process.exit(exitCode));', 'closing E2E worker ignores force-owner termination');
  requireText(
    commandWorker,
    "import { seedCognitionFixtures } from '../../apps/core/src/test-support/cognition-fixture.mjs';",
    'E2E export worker bypasses the canonical Cognition fixture owner',
  );
  requireText(commandWorker, '  seedCognitionFixtures({\n    database: stack.db,', 'E2E export worker bypasses the canonical batched seeder');
  if (commandWorker.includes('INSERT INTO cg_triggers')) fail('E2E export worker restores a handwritten Cognition seeder');
  for (const [path, text, detail] of [
    ['tests/e2e/owned-browser-profile.ts', '() => rmSync(profile, { recursive: true, force: true })', 'owned E2E browser profile loses exact removal'],
    [
      'tests/e2e/f1-model-profile.spec.ts',
      '    const port = await listenOnLoopback(this.server);\n',
      'model contract listener bypasses the error-aware loopback owner',
    ],
    [
      'apps/core/src/adapters/sqlite/global-model-credential.test.ts',
      '  databases.push(database);\n',
      'SQLite fixture drops acquired database cleanup registration',
    ],
    [
      'apps/core/src/composition/portable-archive-format.test.ts',
      'const VECTOR_CHILD_DEADLINE_MS = 10_000;\n',
      'portable vector child loses its bounded settlement deadline',
    ],
    [
      'apps/core/src/test-support/portable-archive-export-test-support.ts',
      '      writers.push(writer);\n',
      'portable export fixture drops writer registration',
    ],
    [
      'apps/core/src/composition/portable-archive-deferred-snapshot-cleanup.test.ts',
      '  pendingSettlements.push({ resolve, settlement });\n',
      'deferred snapshot fixture drops settlement registration',
    ],
  ]) {
    requireText(read(path), text, detail);
  }
  requireText(
    read('tests/e2e/process-lifecycle.spec.ts'),
    "test('a stuck cooperative Core stop reaches the force owner, releases its port and held file, and preserves the timeout'",
    'E2E force-owner cleanup oracle is outside the denominator',
  );
  const cognitionFixture = read('apps/core/src/test-support/cognition-fixture.mjs');
  requireText(cognitionFixture, '  database.transaction(() => {', 'Cognition fixture batch loses its one outer transaction');
  requireText(cognitionFixture, 'repository.insertCognitionWithFirstRevision({', 'Cognition fixture bypasses the production commit repository');
  requireText(
    read('apps/core/src/test-support/cognition-fixture.test.ts'),
    "it('seeds the whole batch in exactly one transaction with canonical cognition facts'",
    'canonical Cognition fixture transaction/facts oracle is outside the denominator',
  );
  const routeExports = read('apps/core/src/adapters/loopback-http/export-routes.test.ts');
  requireText(
    routeExports,
    "it('cancels an in-flight export and publishes nothing', async () => {\n    const { core, readHeaders, commandHeaders, destinationRoot, seedCognitions }",
    'route export cancellation bypasses the shared batch fixture owner',
  );
  requireText(routeExports, 'Array.from({ length: 3_000 }', 'route export cancellation shrinks the 3000-cognition corpus');
  const e2eExports = read('tests/e2e/f2-exports.spec.ts');
  requireText(e2eExports, "test('cancelling an in-flight export publishes nothing'", 'E2E export cancellation oracle is outside the denominator');
  requireText(e2eExports, 'test.setTimeout(180_000);', 'E2E export cancellation changes its fixed 180-second contract');
  requireText(
    e2eExports,
    'await seedExport({ cognitions: 3_000, withEvidence: false, statementSize: 160 });',
    'E2E export cancellation shrinks the 3000-cognition corpus',
  );
  let priorCommandOffset = -1;
  for (const command of [
    "['install', '--offline', '--frozen-lockfile']",
    "['build']",
    "['typecheck']",
    "['test']",
    "['test:e2e']",
    "['test:coverage']",
    "['test:performance']",
    "['test:p2-portable']",
    "['test:p2-lifecycle']",
    "['test:p2-restore']",
    "['test:p2-package']",
    "['test:p2-diagnostics']",
    "['check:p2-standing', '--blueprint-root', blueprintRoot]",
    "['check:p1-global-invariants']",
    "['check:p2-platform-reliability']",
  ]) {
    const offset = totalGate.indexOf(command);
    if (offset <= priorCommandOffset) fail(`H total gate omits or reorders ${command}`);
    priorCommandOffset = offset;
  }
}
