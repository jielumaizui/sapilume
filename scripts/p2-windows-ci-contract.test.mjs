import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import {
  assertWindowsCiContract,
  assertWindowsCiSuiteCommands,
  WINDOWS_AGENT_SUITES,
  WINDOWS_CI_CELLS,
  WINDOWS_CI_PROCESS_STAGE_DEADLINES_MS,
  WINDOWS_CI_PROCESS_STAGE_MANIFEST,
  WINDOWS_CI_SUITE_COMMANDS,
  WINDOWS_CI_SUITES,
  WINDOWS_CODEX_REAL_APP_SERVER_TEST,
  WINDOWS_CORE_COVERAGE_COMMAND,
  WINDOWS_CORE_COVERAGE_SUITES,
} from './p2-windows-ci-contract.mjs';

const capture = (action) =>
  assert.throws(() =>
    action((message) => {
      throw new Error(message);
    }),
  );

test('owns the exact Windows 1+7 denominator and every suite has real commands', () => {
  assert.deepEqual(WINDOWS_CI_CELLS, ['shared-preflight', 'claude-code', 'cline', 'codex', 'core-lifecycle', 'hermes', 'openclaw', 'opencode']);
  assert.equal(WINDOWS_CI_SUITES.length, 7);
  assert.deepEqual(WINDOWS_AGENT_SUITES, ['claude-code', 'cline', 'codex', 'hermes', 'openclaw', 'opencode']);
  assert.doesNotThrow(() => assertWindowsCiContract(assert.fail));
  for (const suite of WINDOWS_CI_SUITES) assert.ok(WINDOWS_CI_SUITE_COMMANDS[suite].length > 0);
  assert.equal(WINDOWS_CI_SUITE_COMMANDS.codex.flat().filter((argument) => argument === 'src/adapters/codex/codex-platform-policy.test.ts').length, 1);
  assert.equal(WINDOWS_CI_SUITE_COMMANDS.codex.flat().filter((argument) => argument === WINDOWS_CODEX_REAL_APP_SERVER_TEST).length, 1);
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
  for (const suite of WINDOWS_CORE_COVERAGE_SUITES) {
    assert.equal(WINDOWS_CI_SUITE_COMMANDS[suite].filter((command) => JSON.stringify(command) === JSON.stringify(WINDOWS_CORE_COVERAGE_COMMAND)).length, 1);
  }
  assert.deepEqual(Object.keys(WINDOWS_CI_PROCESS_STAGE_MANIFEST), WINDOWS_CI_CELLS);
  assert.deepEqual(WINDOWS_CI_PROCESS_STAGE_MANIFEST['shared-preflight'], ['install', 'preflight']);
  assert.deepEqual(WINDOWS_CI_PROCESS_STAGE_MANIFEST['core-lifecycle'], ['install', 'browser', 'agent', 'suite']);
  for (const suite of WINDOWS_AGENT_SUITES) assert.deepEqual(WINDOWS_CI_PROCESS_STAGE_MANIFEST[suite], ['install', 'agent', 'suite']);
  assert.deepEqual(WINDOWS_CI_PROCESS_STAGE_DEADLINES_MS, {
    install: 600_000,
    preflight: 2_700_000,
    browser: 600_000,
    agent: 900_000,
    suite: 2_700_000,
  });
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

test('uses one atomic Job Object owner and gates the formal receipt behind always cleanup', () => {
  const jobBridge = readFileSync(new URL('p2-windows-job-process-owner.cs', import.meta.url), 'utf8');
  const owner = readFileSync(new URL('p2-windows-cell-process-owner.ps1', import.meta.url), 'utf8');
  const finalizer = readFileSync(new URL('p2-windows-cell-process-finalizer.mjs', import.meta.url), 'utf8');
  const workflow = readFileSync(new URL('../.github/workflows/p2-windows-reusable.yml', import.meta.url), 'utf8');
  const receipt = readFileSync(new URL('p2-windows-ci-receipt.mjs', import.meta.url), 'utf8');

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
  for (const [stage, deadline] of Object.entries(WINDOWS_CI_PROCESS_STAGE_DEADLINES_MS)) {
    assert.match(workflow, new RegExp(`-Stage ${stage}[^]*?-DeadlineMilliseconds ${deadline}`, 'u'));
  }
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
  assert.match(receipt, /schema: 'P2_WINDOWS_CI_RECEIPT_V7'/u);
});
