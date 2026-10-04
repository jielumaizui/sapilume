import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  assertWindowsCiContract,
  assertWindowsCiSuiteCommands,
  P5_WINDOWS_PLATFORM_CELLS,
  resolveWindowsCiSuiteTestFiles,
  verifyWindowsCiSuiteTestFilterReceipt,
  WINDOWS_AGENT_SUITES,
  WINDOWS_CI_CELLS,
  WINDOWS_CI_PROCESS_STAGE_DEADLINES_MS,
  WINDOWS_CI_PROCESS_STAGE_MANIFEST,
  WINDOWS_CI_SUITE_COMMANDS,
  WINDOWS_CI_SUITES,
  WINDOWS_CODEX_REAL_APP_SERVER_TEST,
  WINDOWS_CORE_COVERAGE_COMMAND,
  WINDOWS_CORE_COVERAGE_COMMAND_TIMEOUT_MS,
  WINDOWS_CORE_COVERAGE_SUITES,
  windowsCiCommandTimeoutMs,
  writeWindowsCiSuiteTestFilterReceipt,
} from './p2-windows-ci-contract.mjs';

const capture = (action) => {
  try {
    action((message) => {
      throw new Error(message);
    });
  } catch (error) {
    assert.ok(error instanceof Error);
    return error;
  }
  assert.fail('expected the Windows CI contract to reject the fixture');
};

test('owns the exact Windows 1+7 denominator and every suite has real commands', () => {
  assert.deepEqual(WINDOWS_CI_CELLS, ['shared-preflight', 'claude-code', 'cline', 'codex', 'core-lifecycle', 'hermes', 'openclaw', 'opencode']);
  assert.equal(WINDOWS_CI_SUITES.length, 7);
  assert.deepEqual(WINDOWS_AGENT_SUITES, ['claude-code', 'cline', 'codex', 'hermes', 'openclaw', 'opencode']);
  assert.doesNotThrow(() => assertWindowsCiContract(assert.fail));
  for (const suite of WINDOWS_CI_SUITES) assert.ok(WINDOWS_CI_SUITE_COMMANDS[suite].length > 0);
  for (const suite of WINDOWS_AGENT_SUITES) {
    const files = resolveWindowsCiSuiteTestFiles(suite, WINDOWS_CI_SUITE_COMMANDS[suite], assert.fail);
    const includesAllCore = WINDOWS_CI_SUITE_COMMANDS[suite].some((command) => JSON.stringify(command) === JSON.stringify(WINDOWS_CORE_COVERAGE_COMMAND));
    assert.ok(
      includesAllCore || files.includes(`apps/core/src/platform/windows-native-${suite}.integration.test.ts`),
      `${suite} must execute its native P5 handoff`,
    );
  }
  assert.equal(WINDOWS_CI_SUITE_COMMANDS.codex.flat().filter((argument) => argument === 'src/adapters/codex/codex-platform-policy.test.ts').length, 1);
  assert.equal(WINDOWS_CI_SUITE_COMMANDS.codex.flat().filter((argument) => argument === WINDOWS_CODEX_REAL_APP_SERVER_TEST).length, 1);
  const codexTestFiles = resolveWindowsCiSuiteTestFiles('codex', WINDOWS_CI_SUITE_COMMANDS.codex, assert.fail);
  assert.equal(new Set(codexTestFiles).size, codexTestFiles.length);
  assert.ok(codexTestFiles.includes('apps/core/src/adapters/agent-connector/agent-connector-binding.integration.test.ts'));
  assert.ok(codexTestFiles.includes('apps/core/src/adapters/loopback-http/agent-connector-routes.test.ts'));
  assert.ok(codexTestFiles.includes('apps/core/src/modules/context/global-context.test.ts'));
  assert.ok(codexTestFiles.includes('apps/core/src/adapters/sqlite/judgment-feedback.integration.test.ts'));
  for (const path of [
    'src/adapters/loopback-http/judgment-routes.test.ts',
    'src/modules/source-evidence/external-evidence-search.test.ts',
    'src/adapters/external-search/public-web-transport.test.ts',
  ]) {
    assert.ok(WINDOWS_CI_SUITE_COMMANDS['core-lifecycle'].flat().includes(path));
  }
  assert.ok(!codexTestFiles.some((path) => /codex-agent-adapter(?:-handshake)?\.test\.ts$/u.test(path)));
  assert.deepEqual(WINDOWS_CORE_COVERAGE_COMMAND, [
    '--filter',
    '@sapilume/core',
    'exec',
    'vitest',
    'run',
    '--coverage',
    '--maxWorkers=2',
    '--testTimeout=30000',
  ]);
  assert.deepEqual(WINDOWS_CORE_COVERAGE_SUITES, ['cline', 'hermes', 'openclaw', 'opencode']);
  assert.equal(WINDOWS_CORE_COVERAGE_COMMAND_TIMEOUT_MS, 35 * 60_000);
  assert.equal(windowsCiCommandTimeoutMs(WINDOWS_CORE_COVERAGE_COMMAND), WINDOWS_CORE_COVERAGE_COMMAND_TIMEOUT_MS);
  assert.equal(windowsCiCommandTimeoutMs(['build']), undefined);
  assert.equal(windowsCiCommandTimeoutMs([...WINDOWS_CORE_COVERAGE_COMMAND, '--changed']), undefined);
  for (const suite of WINDOWS_CORE_COVERAGE_SUITES) {
    assert.equal(WINDOWS_CI_SUITE_COMMANDS[suite].filter((command) => JSON.stringify(command) === JSON.stringify(WINDOWS_CORE_COVERAGE_COMMAND)).length, 1);
  }
  assert.deepEqual(Object.keys(WINDOWS_CI_PROCESS_STAGE_MANIFEST), WINDOWS_CI_CELLS);
  assert.deepEqual(WINDOWS_CI_PROCESS_STAGE_MANIFEST['shared-preflight'], ['install', 'preflight']);
  assert.deepEqual(WINDOWS_CI_PROCESS_STAGE_MANIFEST['core-lifecycle'], ['install', 'browser', 'agent', 'suite']);
  for (const suite of WINDOWS_AGENT_SUITES) assert.deepEqual(WINDOWS_CI_PROCESS_STAGE_MANIFEST[suite], ['install', 'agent', 'suite']);
  assert.deepEqual(Object.keys(WINDOWS_CI_PROCESS_STAGE_DEADLINES_MS), WINDOWS_CI_CELLS);
  assert.deepEqual(WINDOWS_CI_PROCESS_STAGE_DEADLINES_MS['shared-preflight'], { install: 600_000, preflight: 2_700_000 });
  assert.deepEqual(WINDOWS_CI_PROCESS_STAGE_DEADLINES_MS['core-lifecycle'], { install: 600_000, browser: 600_000, agent: 900_000, suite: 3_600_000 });
  for (const suite of WINDOWS_AGENT_SUITES) {
    assert.deepEqual(WINDOWS_CI_PROCESS_STAGE_DEADLINES_MS[suite], { install: 600_000, agent: 900_000, suite: 2_700_000 });
  }
});

test('maps nine P5 logical cells onto the unchanged P2 Windows job denominator', () => {
  const workflow = readFileSync(new URL('../.github/workflows/p2-windows-validation.yml', import.meta.url), 'utf8');
  assert.match(workflow, /^on:\n  workflow_dispatch:\n\npermissions:/mu);
  assert.deepEqual(
    P5_WINDOWS_PLATFORM_CELLS.map(({ cell }) => cell),
    ['shared-preflight', 'core-lifecycle-search-safety', 'control-center-render-a11y', 'claude-code', 'cline', 'codex', 'hermes', 'openclaw', 'opencode'],
  );
  assert.equal(WINDOWS_CI_CELLS.length, 8);
  const controlCenter = P5_WINDOWS_PLATFORM_CELLS[2];
  assert.equal(controlCenter.suite, 'core-lifecycle');
  assert.ok(controlCenter.commands[0].includes('src/features/agents/RunInspectorContent.test.tsx'));
  assert.ok(controlCenter.commands[1].includes('tests/e2e/control-center-reading.spec.ts'));
  assert.ok(controlCenter.commands[1].includes('tests/e2e/p5-decision-support.spec.ts'));
  for (const name of ['p6-problem-analysis', 'p6-learning-method', 'p6-capability-learning', 'p6-autonomy']) {
    assert.equal(controlCenter.commands[1].filter((argument) => argument === `tests/e2e/${name}.spec.ts`).length, 1);
  }
  const filtered = resolveWindowsCiSuiteTestFiles('core-lifecycle', WINDOWS_CI_SUITE_COMMANDS['core-lifecycle'], assert.fail);
  assert.ok(filtered.includes('apps/control-center/src/pages/CognitionWorkshopPage.test.tsx'));
  for (const cell of P5_WINDOWS_PLATFORM_CELLS.slice(3)) {
    assert.deepEqual(cell.commands, WINDOWS_CI_SUITE_COMMANDS[cell.suite]);
    assert.ok(cell.commands.some((command) => command.includes('src/adapters/sqlite/judgment-feedback.integration.test.ts') || command.includes('--coverage')));
  }
});

test('hard-fails an empty suite or an empty command instead of reporting a build-only green', () => {
  capture((fail) => assertWindowsCiSuiteCommands('codex', [], fail));
  capture((fail) => assertWindowsCiSuiteCommands('codex', [[]], fail));
  capture((fail) => assertWindowsCiSuiteCommands('codex', [['build']], fail));
  capture((fail) => assertWindowsCiSuiteCommands('codex', [['vitest', '--passWithNoTests']], fail));
  capture((fail) => assertWindowsCiSuiteCommands('foreign', [['test']], fail));
  capture((fail) => assertWindowsCiContract(fail, { ...WINDOWS_CI_SUITE_COMMANDS, codex: [] }));
  capture((fail) =>
    assertWindowsCiContract(fail, {
      ...WINDOWS_CI_SUITE_COMMANDS,
      cline: [WINDOWS_CI_SUITE_COMMANDS.cline[0]],
    }),
  );
  capture((fail) =>
    assertWindowsCiContract(fail, {
      ...WINDOWS_CI_SUITE_COMMANDS,
      codex: WINDOWS_CI_SUITE_COMMANDS.codex.map((command) => command.filter((argument) => argument !== WINDOWS_CODEX_REAL_APP_SERVER_TEST)),
    }),
  );
  const missingFilter = 'src/adapters/codex/renamed-codex-platform-policy.test.ts';
  const missing = capture((fail) =>
    assertWindowsCiContract(fail, {
      ...WINDOWS_CI_SUITE_COMMANDS,
      codex: WINDOWS_CI_SUITE_COMMANDS.codex.map((command) =>
        command.map((argument) => (argument === 'src/adapters/codex/codex-platform-policy.test.ts' ? missingFilter : argument)),
      ),
    }),
  );
  assert.match(missing.message, /test filter is missing: apps\/core\/src\/adapters\/codex\/renamed-codex-platform-policy\.test\.ts/u);

  const duplicated = capture((fail) =>
    assertWindowsCiContract(fail, {
      ...WINDOWS_CI_SUITE_COMMANDS,
      codex: WINDOWS_CI_SUITE_COMMANDS.codex.map((command) =>
        command.includes(WINDOWS_CODEX_REAL_APP_SERVER_TEST) ? [...command, WINDOWS_CODEX_REAL_APP_SERVER_TEST] : command,
      ),
    }),
  );
  assert.match(duplicated.message, /test filter is duplicated: apps\/core\/src\/adapters\/codex\/codex-app-server-real\.integration\.test\.ts/u);
});

test('writes the resolved test-filter denominator once and rejects receipt drift', () => {
  const root = mkdtempSync(join(tmpdir(), 'sapilume-windows-filter-receipt-'));
  try {
    const written = writeWindowsCiSuiteTestFilterReceipt('codex', WINDOWS_CI_SUITE_COMMANDS.codex, assert.fail, root);
    const verified = verifyWindowsCiSuiteTestFilterReceipt('codex', WINDOWS_CI_SUITE_COMMANDS.codex, assert.fail, root);
    assert.equal(verified.fileCount, written.files.length);
    assert.match(verified.inventorySha256, /^[a-f0-9]{64}$/u);
    assert.throws(() => writeWindowsCiSuiteTestFilterReceipt('codex', WINDOWS_CI_SUITE_COMMANDS.codex, assert.fail, root), /EEXIST/u);

    const receipt = JSON.parse(readFileSync(written.path, 'utf8'));
    writeFileSync(written.path, `${JSON.stringify({ ...receipt, files: receipt.files.slice(1) })}\n`);
    assert.throws(
      () => verifyWindowsCiSuiteTestFilterReceipt('codex', WINDOWS_CI_SUITE_COMMANDS.codex, assert.fail, root),
      /differs from the canonical command denominator/u,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('rejects an existing but untracked explicit test filter before dispatch', () => {
  const root = mkdtempSync(join(tmpdir(), 'sapilume-windows-filter-tracked-'));
  try {
    const testRoot = join(root, 'apps', 'core', 'src');
    mkdirSync(testRoot, { recursive: true });
    writeFileSync(join(testRoot, 'tracked.test.ts'), 'export {};\n');
    writeFileSync(join(testRoot, 'untracked.test.ts'), 'export {};\n');
    assert.equal(spawnSync('git', ['init', '--quiet'], { cwd: root }).status, 0);
    assert.equal(spawnSync('git', ['add', '--', 'apps/core/src/tracked.test.ts'], { cwd: root }).status, 0);
    const commands = [['--filter', '@sapilume/core', 'exec', 'vitest', 'run', 'src/tracked.test.ts', 'src/untracked.test.ts']];

    const error = capture((fail) => resolveWindowsCiSuiteTestFiles('codex', commands, fail, root, true));
    assert.match(error.message, /test filter is not tracked: apps\/core\/src\/untracked\.test\.ts/u);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('binds the formal Codex app-server test to the exact cell command without removing local opt-in', () => {
  const source = readFileSync(new URL('../apps/core/src/adapters/codex/codex-app-server-real.integration.test.ts', import.meta.url), 'utf8');

  assert.match(source, /SAPILUME_ALLOW_WINDOWS_CI/u);
  assert.match(source, /SAPILUME_WINDOWS_CI_SUITE/u);
  assert.match(source, /windowsAgentCellCommand\('codex'\)/u);
  assert.match(source, /formalCodexCell && cellCommand === null/u);
  assert.match(source, /executable: cellCommand\.executable/u);
  assert.match(source, /processLifecycle: createCodexPlatformPolicy\(\)\.processLifecycle/u);
  assert.match(source, /SAPILUME_ALLOW_CODEX_APP_SERVER_REAL/u);
  assert.doesNotMatch(source, /describe\.skipIf\(!enabled\)/u);
});

test('runs P5 interface and language contracts in the existing Windows shared preflight', () => {
  const preflight = readFileSync(new URL('p2-windows-shared-preflight.mjs', import.meta.url), 'utf8');
  assert.match(preflight, /'@sapilume\/control-center', 'exec', 'vitest', 'run', \.\.\.P5_CONTROL_CENTER_TESTS/u);
  for (const path of [
    'src/pages/CognitionHivePage.test.tsx',
    'src/pages/CognitionWorkshopPage.test.tsx',
    'src/pages/SourcesPage.test.tsx',
    'src/features/agents/RunInspectorContent.test.tsx',
    'src/i18n.test.ts',
  ]) {
    assert.ok(preflight.includes(`'${path}'`), `missing P5 interface contract ${path}`);
  }
});

test('uses one atomic Job Object owner and gates the formal receipt behind always cleanup', () => {
  const jobBridge = readFileSync(new URL('p2-windows-job-process-owner.cs', import.meta.url), 'utf8');
  const owner = readFileSync(new URL('p2-windows-cell-process-owner.ps1', import.meta.url), 'utf8');
  const finalizer = readFileSync(new URL('p2-windows-cell-process-finalizer.mjs', import.meta.url), 'utf8');
  const workflow = readFileSync(new URL('../.github/workflows/p2-windows-reusable.yml', import.meta.url), 'utf8');
  const receipt = readFileSync(new URL('p2-windows-ci-receipt.mjs', import.meta.url), 'utf8');
  const suiteRunner = readFileSync(new URL('p2-windows-ci-suite.mjs', import.meta.url), 'utf8');

  assert.match(jobBridge, /CreateJobObject/u);
  assert.match(jobBridge, /CREATE_SUSPENDED/u);
  assert.ok(jobBridge.indexOf('AssignProcessToJobObject(job, processInformation.hProcess)') < jobBridge.indexOf('ResumeThread(processInformation.hThread)'));
  assert.match(jobBridge, /JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE/u);
  assert.match(jobBridge, /TerminateJobObject/u);
  assert.match(jobBridge, /QueryInformationJobObject/u);
  assert.match(jobBridge, /worker\.Join\(watchdogMilliseconds\)/u);
  assert.match(jobBridge, /Environment\.FailFast\("P2_WINDOWS_JOB_OWNER_WATCHDOG_EXPIRED"\)/u);
  assert.doesNotMatch(jobBridge, /JOB_OBJECT_LIMIT_(?:SILENT_)?BREAKAWAY_OK|CREATE_BREAKAWAY_FROM_JOB/u);
  for (const cleanupFence of [
    'foreach (var handle in inheritedHandles) CloseIfValid(handle);',
    'if (!cleanupComplete && job != IntPtr.Zero) TerminateJobObject(job, 125);',
    'if (!assigned && processInformation.hProcess != IntPtr.Zero) TerminateProcess(processInformation.hProcess, 125);',
    'CloseIfValid(processInformation.hThread);',
    'CloseIfValid(processInformation.hProcess);',
    'CloseIfValid(job);',
  ]) {
    assert.ok(jobBridge.includes(cleanupFence), `missing native cleanup fence: ${cleanupFence}`);
  }
  assert.ok(owner.indexOf('WriteExclusiveJson $intentPath $identity') < owner.indexOf('[Sapilume.P2.WindowsCi.JobProcessOwner]::Run('));
  assert.ok(owner.indexOf('if ($result.ActiveAfterCleanup -ne 0)') < owner.indexOf('WriteExclusiveJson $receiptPath $receipt'));
  assert.doesNotMatch(`${owner}\n${finalizer}`, /Get-CimInstance|Win32_Process|ExecutablePath|CommandLine/u);

  assert.equal(workflow.match(/scripts\/p2-windows-cell-process-owner\.ps1/gu)?.length, 5);
  for (const [stage, deadline] of Object.entries({ ...WINDOWS_CI_PROCESS_STAGE_DEADLINES_MS['shared-preflight'], browser: 600_000, agent: 900_000 })) {
    assert.match(workflow, new RegExp(`-Stage ${stage}[^]*?-DeadlineMilliseconds ${deadline}`, 'u'));
  }
  assert.ok(workflow.includes("-DeadlineMilliseconds ${{ inputs.suite == 'core-lifecycle' && 3600000 || 2700000 }}"));
  assert.ok(owner.includes("suite = if ($Suite -eq 'core-lifecycle') { 3600000 } else { 2700000 }"));
  const jobTimeoutMinutes = Number(workflow.match(/^\s*timeout-minutes:\s*(\d+)\s*$/mu)?.[1]);
  const longestManagedStages = Math.max(
    ...Object.entries(WINDOWS_CI_PROCESS_STAGE_MANIFEST).map(([cell, stages]) =>
      stages.reduce((sum, stage) => sum + WINDOWS_CI_PROCESS_STAGE_DEADLINES_MS[cell][stage], 0),
    ),
  );
  const bootstrapAndCheckoutAllowanceMilliseconds = 15 * 60_000;
  const finalizationAllowanceMilliseconds = 20 * 60_000;
  const hardEnvelopeMarginMilliseconds = 5 * 60_000;
  assert.ok(
    jobTimeoutMinutes * 60_000 >=
      longestManagedStages + 4 * 300_000 + bootstrapAndCheckoutAllowanceMilliseconds + finalizationAllowanceMilliseconds + hardEnvelopeMarginMilliseconds,
  );
  assert.match(workflow, /\$downloadConnectionTimeoutSeconds = 30/u);
  assert.match(workflow, /\$downloadOperationTimeoutSeconds = 300/u);
  assert.equal(
    workflow.match(/-ConnectionTimeoutSeconds \$downloadConnectionTimeoutSeconds -OperationTimeoutSeconds \$downloadOperationTimeoutSeconds/gu)?.length,
    4,
  );
  const cleanup = workflow.indexOf('- name: Finalize canonical process owners');
  const formalReceipt = workflow.indexOf('- name: Write same-commit content-free receipt');
  assert.ok(cleanup >= 0 && formalReceipt > cleanup);
  assert.match(workflow.slice(cleanup, formalReceipt), /if: always\(\)/u);
  assert.match(workflow.slice(formalReceipt), /steps\.cleanup\.outcome == 'success'/u);
  assert.match(workflow, /schema = 'P2_WINDOWS_CELL_OUTCOME_V3'/u);
  assert.match(workflow, /--process-cleanup-receipt '\$\{\{ steps\.cleanup\.outputs\.path \}\}'/u);
  assert.match(workflow, /--process-owner-evidence-directory/u);
  assert.doesNotMatch(workflow, /p2-windows-cell-settlement|managed process-tree settlement/u);
  assert.match(receipt, /verifyWindowsCellProcessCleanupReceipt/u);
  assert.match(suiteRunner, /writeWindowsCiSuiteTestFilterReceipt/u);
  assert.ok(suiteRunner.indexOf('writeWindowsCiSuiteTestFilterReceipt(') < suiteRunner.indexOf('createP2GateRuntime({'));
  assert.match(receipt, /verifyWindowsCiSuiteTestFilterReceipt/u);
  assert.match(receipt, /schema: 'P2_WINDOWS_CI_RECEIPT_V8'/u);
  assert.match(receipt, /testFilterFileCount: testFilters\?\.fileCount \?\? null/u);
  assert.match(receipt, /testFilterFilesSha256: testFilters\?\.inventorySha256 \?\? null/u);
});
