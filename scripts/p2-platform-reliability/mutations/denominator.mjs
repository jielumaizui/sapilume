export const DENOMINATOR_PLATFORM_MUTATIONS = Object.freeze([
  {
    order: 44,
    mutation: ['macOS-real contract test omitted', 'package.json', ' scripts/macos-real-scope.test.mjs', ''],
  },
  {
    order: 143,
    mutation: [
      'canonical lifecycle owner denominator omitted',
      'scripts/p2-lifecycle-gate.mjs',
      "  'src/composition/core-stack-lifecycle.test.ts',\n  'src/composition/online-backup-restore.test.ts',\n",
      '',
    ],
  },
  {
    order: 144,
    mutation: ['portable export recovery denominator omitted', 'scripts/p2-portable-gate.mjs', "  'src/composition/portable-archive-recovery.test.ts',\n", ''],
  },
  {
    order: 107,
    mutation: ['platform performance omitted', 'package.json', ' && pnpm test:performance:p2-platform-reliability', ''],
  },
  {
    order: 108,
    mutation: [
      'portable performance child omitted',
      'scripts/p2-performance-command-plan.mjs',
      "gateFile: 'p2-portable-gate.mjs'",
      "gateFile: 'p2-omitted-gate.mjs'",
    ],
  },
  {
    order: 109,
    mutation: [
      'lifecycle performance child omitted',
      'scripts/p2-performance-command-plan.mjs',
      "gateFile: 'p2-lifecycle-gate.mjs'",
      "gateFile: 'p2-omitted-gate.mjs'",
    ],
  },
  {
    order: 110,
    mutation: [
      'restore performance child omitted',
      'scripts/p2-performance-command-plan.mjs',
      "gateFile: 'p2-restore-gate.mjs'",
      "gateFile: 'p2-omitted-gate.mjs'",
    ],
  },
  {
    order: 111,
    mutation: [
      'package performance child omitted',
      'scripts/p2-performance-command-plan.mjs',
      "gateFile: 'p2-package-gate.mjs'",
      "gateFile: 'p2-omitted-gate.mjs'",
    ],
  },
  {
    order: 112,
    mutation: [
      'diagnostics performance child omitted',
      'scripts/p2-performance-command-plan.mjs',
      "gateFile: 'p2-diagnostics-gate.mjs'",
      "gateFile: 'p2-omitted-gate.mjs'",
    ],
  },
  {
    order: 113,
    mutation: [
      'platform CLI tests regain file concurrency',
      'scripts/p2-platform-reliability-gate.mjs',
      "runtime.checked('--test', '--test-concurrency=1', ...PLATFORM_TESTS)",
      "runtime.checked('--test', ...PLATFORM_TESTS)",
    ],
  },
  {
    order: 114,
    mutation: [
      'portable toolchain tests regain file concurrency',
      'scripts/p2-portable-gate.mjs',
      "checked('--test', '--test-concurrency=1', ...TOOLCHAIN_TEST_FILES)",
      "checked('--test', ...TOOLCHAIN_TEST_FILES)",
    ],
  },
  {
    order: 115,
    mutation: ['platform closure omitted', 'scripts/p2-06-local-gate.mjs', "['check:p2-platform-reliability'],", ''],
  },
  {
    order: 154,
    mutation: [
      'package candidate permission envelope becomes Windows-skipped',
      'apps/core/src/composition/package-candidate-permission-adverse.test.ts',
      "  it('actually denies profile/service reads, root-external writes, spawn, worker, addon, links, inherited secrets and extra FDs', async () => {\n",
      "  it.skipIf(process.platform === 'win32')(" +
        "'actually denies profile/service reads, root-external writes, spawn, worker, addon, links, inherited secrets and extra FDs', async () => {\n",
    ],
  },
  {
    order: 155,
    mutation: [
      'package candidate permission assertion denominator omitted',
      'apps/core/src/composition/package-candidate-permission-adverse.test.ts',
      '    expect.assertions(7);\n',
      '',
    ],
  },
  {
    order: 156,
    mutation: [
      'previous-build rollback restores a zero-assertion Windows return',
      'apps/core/src/composition/e-build-v3-rollback.integration.test.ts',
      '    expect.assertions(8);\n',
      "    if (process.platform === 'win32') return;\n    expect.assertions(8);\n",
    ],
  },
  {
    order: 157,
    mutation: [
      'previous-build rollback assertion denominator omitted',
      'apps/core/src/composition/e-build-v3-rollback.integration.test.ts',
      '    expect.assertions(8);\n',
      '',
    ],
  },
  {
    order: 158,
    mutation: [
      'POSIX publication permission case loses its Windows NOT_APPLICABLE declaration',
      'apps/core/src/composition/fs-target-discipline.test.ts',
      "  it.skipIf(process.platform === 'win32')('refuses an externally writable publication directory before it can reserve a target leaf', () => {\n",
      "  it('refuses an externally writable publication directory before it can reserve a target leaf', () => {\n",
    ],
  },
  {
    order: 159,
    mutation: ['Windows DACL replacement omitted from shared preflight', 'scripts/p2-windows-shared-preflight.mjs', "  'src/safe-files.test.ts',\n", ''],
  },
  {
    order: 160,
    mutation: [
      'Windows DACL replacement assertion denominator omitted',
      'packages/agent-connector-bridge/src/safe-files.test.ts',
      '    expect.assertions(6);\n',
      '',
    ],
  },
  {
    order: 161,
    mutation: [
      'shared preflight bypasses the Windows platform-test verifier',
      'scripts/p2-windows-shared-preflight.mjs',
      "const denominator = checkWindowsPlatformTestDenominator(REPOSITORY_ROOT, 'SHARED_PREFLIGHT', fail);\n",
      '',
    ],
  },
  {
    order: 162,
    mutation: [
      'package gate bypasses the Windows platform-test verifier',
      'scripts/p2-package-gate.mjs',
      "    const denominator = checkWindowsPlatformTestDenominator(REPOSITORY_ROOT, 'PACKAGE', fail);\n",
      '',
    ],
  },
  {
    order: 167,
    mutation: [
      'standing gate drops its explicit blueprint root',
      'scripts/p2-06-local-gate.mjs',
      "  ['check:p2-standing', '--blueprint-root', blueprintRoot],\n",
      "  ['check:p2-standing'],\n",
    ],
  },
  {
    order: 169,
    mutation: [
      'Windows gate process-tree test omitted from shared preflight',
      'scripts/p2-windows-shared-preflight.mjs',
      "  'scripts/p2-gate-runtime.windows.test.mjs',\n",
      '',
    ],
  },
  {
    order: 170,
    mutation: [
      'H total gate restricts the serial performance DAG to Windows',
      'scripts/p2-06-local-gate.mjs',
      "command[0] === 'test:performance'",
      "process.platform === 'win32' && command[0] === 'test:performance'",
    ],
  },
  {
    order: 171,
    mutation: [
      'backup-large aggregate deadline contracts below its legal leaf',
      'scripts/p2-performance-command-plan.mjs',
      "Object.freeze({ script: 'test:performance:p1-global:backup-large', deadlineMilliseconds: rawCommandDeadline(30 * MINUTE) })",
      "Object.freeze({ script: 'test:performance:p1-global:backup-large', deadlineMilliseconds: rawCommandDeadline(15 * MINUTE) })",
    ],
  },
  {
    order: 172,
    mutation: [
      'Windows performance-plan oracle omitted from shared preflight',
      'scripts/p2-windows-shared-preflight.mjs',
      "  'scripts/p2-performance-command-plan.test.mjs',\n",
      '',
    ],
  },
  {
    order: 173,
    mutation: [
      'portable performance parent contracts below its serial subtree',
      'scripts/p2-performance-command-plan.mjs',
      "Object.freeze({ gateFile: 'p2-portable-gate.mjs', deadlineMilliseconds: ownedSequenceDeadline(...Array(4).fill(DEFAULT_COMMAND_DEADLINE_MS)) })",
      "Object.freeze({ gateFile: 'p2-portable-gate.mjs', deadlineMilliseconds: ownedSequenceDeadline(...Array(1).fill(DEFAULT_COMMAND_DEADLINE_MS)) })",
    ],
  },
  {
    order: 208,
    mutation: [
      'P1 global invariant aggregate contracts to one serial child deadline',
      'scripts/p2-06-local-gate.mjs',
      'const P1_GLOBAL_INVARIANTS_DEADLINE_MS = (35 + 360 + 7 * 15 + 15) * 60_000;',
      'const P1_GLOBAL_INVARIANTS_DEADLINE_MS = 15 * 60_000;',
    ],
  },
  {
    order: 209,
    mutation: [
      'P1 adverse behavior restores Windows process-test oversubscription',
      'scripts/check-p2-adverse-behavior.mjs',
      "const maxWorkers = process.platform === 'win32' ? '2' : '4';",
      "const maxWorkers = '4';",
    ],
  },
  {
    order: 210,
    mutation: [
      'H total gate restores first-result short-circuit traversal',
      'scripts/p2-complete-gate-plan.mjs',
      'for (const entry of plan) {',
      'for (const entry of plan.slice(0, 1)) {',
    ],
  },
  {
    order: 211,
    mutation: [
      'H total gate loses an unsafe blocker on the final performance leaf',
      'scripts/p2-06-local-gate.mjs',
      'continuable: receipt.blocker === null',
      'continuable: receipt.notExecuted.length === 0',
    ],
  },
  {
    order: 212,
    mutation: [
      'P1 global invariant aggregate restores the default deadline outside Windows',
      'scripts/p2-06-local-gate.mjs',
      "if (command[0] === 'check:p1-global-invariants')",
      "if (process.platform === 'win32' && command[0] === 'check:p1-global-invariants')",
    ],
  },
  {
    order: 174,
    mutation: [
      'E2E process message wait loses its deadline',
      'tests/e2e/process-message.ts',
      '  deadlineMilliseconds = PROCESS_MESSAGE_DEADLINE_MS,\n): Promise<ProcessMessage>',
      '  deadlineMilliseconds = Number.POSITIVE_INFINITY,\n): Promise<ProcessMessage>',
    ],
  },
  {
    order: 175,
    mutation: [
      'Control Center fixture bypasses bounded Core shutdown',
      'tests/e2e/control-center-fixture.ts',
      '  await shutdownCoreProcess(child);\n',
      '  await Promise.resolve(child);\n',
    ],
  },
  {
    order: 176,
    mutation: [
      'Control Center fixture loses primary and cleanup failure aggregation',
      'tests/e2e/control-center-fixture.ts',
      "await runE2EWithCleanup('Control Center fixture'",
      "await runE2ECleanup('Control Center fixture'",
    ],
  },
  {
    order: 177,
    mutation: [
      'E2E stuck-cleanup oracle omitted',
      'tests/e2e/process-lifecycle.spec.ts',
      "test('a stuck cooperative Core stop reaches the force owner, releases its port and held file, and preserves the timeout'",
      "test.skip('a stuck cooperative Core stop reaches the force owner, releases its port and held file, and preserves the timeout'",
    ],
  },
  {
    order: 178,
    mutation: [
      'closing E2E worker ignores force-owner termination',
      'tests/e2e/command-worker.mjs',
      '      if (!notifyParent) setImmediate(() => process.exit(exitCode));\n',
      '',
    ],
  },
  {
    order: 179,
    mutation: [
      'E2E cleanup step loses its outer deadline',
      'tests/e2e/process-message.ts',
      '      await runCleanupStep(cleanup, index, stepDeadlineMilliseconds);\n',
      '      await cleanup();\n',
    ],
  },
  {
    order: 180,
    mutation: [
      'Cognition fixture batch loses its outer transaction',
      'apps/core/src/test-support/cognition-fixture.mjs',
      '  database.transaction(() => {\n',
      '  (() => {\n',
    ],
  },
  {
    order: 181,
    mutation: ['E2E export worker bypasses the canonical batch seeder', 'tests/e2e/command-worker.mjs', '  seedCognitionFixtures({\n', '  void ({\n'],
  },
  {
    order: 182,
    mutation: [
      'E2E export cancellation shrinks its cognition corpus',
      'tests/e2e/f2-exports.spec.ts',
      'await seedExport({ cognitions: 3_000, withEvidence: false, statementSize: 160 });',
      'await seedExport({ cognitions: 3, withEvidence: false, statementSize: 160 });',
    ],
  },
  {
    order: 183,
    mutation: [
      'route export cancellation shrinks its cognition corpus',
      'apps/core/src/adapters/loopback-http/export-routes.test.ts',
      'Array.from({ length: 3_000 }',
      'Array.from({ length: 3 }',
    ],
  },
  {
    order: 184,
    mutation: [
      'Cognition fixture transaction and facts oracle omitted',
      'apps/core/src/test-support/cognition-fixture.test.ts',
      "it('seeds the whole batch in exactly one transaction with canonical cognition facts'",
      "it.skip('seeds the whole batch in exactly one transaction with canonical cognition facts'",
    ],
  },
  {
    order: 185,
    mutation: [
      'Cognition fixture oracle omitted from shared preflight',
      'scripts/p2-windows-shared-preflight.mjs',
      "  'src/test-support/cognition-fixture.test.ts',\n",
      '',
    ],
  },
  {
    order: 186,
    mutation: [
      'E2E export worker restores handwritten trigger SQL',
      'tests/e2e/command-worker.mjs',
      '  seedCognitionFixtures({\n',
      "  stack.db.run('INSERT INTO cg_triggers SELECT * FROM cg_triggers WHERE 0');\n  seedCognitionFixtures({\n",
    ],
  },
  {
    order: 187,
    mutation: [
      'owned E2E browser profile loses exact removal',
      'tests/e2e/owned-browser-profile.ts',
      '() => rmSync(profile, { recursive: true, force: true })',
      '() => undefined',
    ],
  },
  {
    order: 188,
    mutation: [
      'model contract listener bypasses the error-aware loopback owner',
      'tests/e2e/f1-model-profile.spec.ts',
      '    const port = await listenOnLoopback(this.server);\n',
      '    const port = await freePort();\n',
    ],
  },
  {
    order: 189,
    mutation: [
      'SQLite fixture drops acquired database cleanup registration',
      'apps/core/src/adapters/sqlite/global-model-credential.test.ts',
      '  databases.push(database);\n',
      '  void database;\n',
    ],
  },
  {
    order: 190,
    mutation: [
      'portable vector child loses its bounded settlement deadline',
      'apps/core/src/composition/portable-archive-format.test.ts',
      'const VECTOR_CHILD_DEADLINE_MS = 10_000;\n',
      'const VECTOR_CHILD_DEADLINE_MS = 2_147_483_647;\n',
    ],
  },
  {
    order: 191,
    mutation: [
      'portable export fixture drops writer registration',
      'apps/core/src/test-support/portable-archive-export-test-support.ts',
      '      writers.push(writer);\n',
      '      void writer;\n',
    ],
  },
  {
    order: 192,
    mutation: [
      'deferred snapshot fixture drops settlement registration',
      'apps/core/src/composition/portable-archive-deferred-snapshot-cleanup.test.ts',
      '  pendingSettlements.push({ resolve, settlement });\n',
      '  void settlement;\n',
    ],
  },
  {
    order: 193,
    mutation: [
      'platform mutation scratch omits the E2E source directory',
      'scripts/check-p2-platform-reliability-mutations.mjs',
      "const SOURCE_DIRECTORIES = Object.freeze(['.github', 'apps', 'db', 'integrations', 'packages', 'scripts', 'tests']);",
      "const SOURCE_DIRECTORIES = Object.freeze(['.github', 'apps', 'db', 'integrations', 'packages', 'scripts']);",
    ],
  },
  {
    order: 194,
    mutation: [
      'platform mutation scratch omits the Playwright performance configuration',
      'scripts/check-p2-platform-reliability-mutations.mjs',
      "  'playwright.performance.config.ts',\n",
      '',
    ],
  },
  {
    order: 195,
    mutation: [
      'authorized artifact cleanup restores a second Windows host selector',
      'apps/core/src/composition/artifact-materializer.ts',
      "      const executable = expected.file.modeClass === 'EXECUTABLE_0755';\n" +
        "      if (process.platform !== 'win32' && mode !== (executable ? 0o700 : 0o600)) {",
      "      const executable = process.platform === 'win32' ? expected.file.modeClass === 'EXECUTABLE_0755' : mode === 0o700;\n" +
        "      if (process.platform !== 'win32' && mode !== 0o600 && mode !== 0o700) {",
    ],
  },
  {
    order: 196,
    mutation: ['Core regular tests remove the formal worker bound', 'apps/core/vitest.config.ts', '    maxWorkers: 2,\n', ''],
  },
  {
    order: 199,
    mutation: [
      'backup-large Windows percentile denominator returns to five samples',
      'apps/core/performance/p1-global-backup-large.test.ts',
      "const TWO_GIB_SAMPLES = process.platform === 'win32' ? 20 : 5;",
      "const TWO_GIB_SAMPLES = process.platform === 'win32' ? 5 : 5;",
    ],
  },
  {
    order: 213,
    mutation: [
      'Windows backup archive multiphase watchdog contracts to one phase',
      'apps/core/src/composition/backup-archive.test.ts',
      "const BACKUP_ARCHIVE_MULTIPHASE_TEST_OPTIONS = process.platform === 'win32' ? { timeout: 3 * 5_000 } : {};",
      "const BACKUP_ARCHIVE_MULTIPHASE_TEST_OPTIONS = process.platform === 'win32' ? { timeout: 1 * 5_000 } : {};",
    ],
  },
  {
    order: 214,
    mutation: [
      'Windows cross-platform semantic multiphase watchdog contracts to one phase',
      'apps/core/src/composition/portable-archive-semantic.test.ts',
      "const CROSS_PLATFORM_SEMANTIC_MULTIPHASE_TEST_OPTIONS = process.platform === 'win32' ? { timeout: 7 * 5_000 } : {};",
      "const CROSS_PLATFORM_SEMANTIC_MULTIPHASE_TEST_OPTIONS = process.platform === 'win32' ? { timeout: 1 * 5_000 } : {};",
    ],
  },
]);
