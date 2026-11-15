import assert from 'node:assert/strict';
import test from 'node:test';
import { analyzeContextContract } from './p1-global-context-invariants.mjs';
import { analyzeRepository, failures, p1r05Fixture, p1r06Fixture, p1r09Fixture, validateAnalysis } from './p1-global-invariants-test-support.mjs';
import { analyzeSourceContract } from './p1-global-source-invariants.mjs';

test('history origin wiring requires the exact native and portable origin set', () => {
  const files = {
    'apps/core/src/modules/source-evidence/source-evidence-contract.ts':
      "export const ConversationOriginSchema = z.enum(['LIVE', 'HISTORY_BACKFILL', 'PORTABLE_RESTORE']);\n",
    'apps/core/src/modules/source-evidence/source-connector-capture.ts': 'const record = { origin: turn.origin };\n',
    'apps/core/src/modules/source-evidence/source-file-commit-service.ts': [
      "let revisionOrigin: 'LIVE' | 'PORTABLE_RESTORE';",
      "revisionOrigin = 'LIVE';",
      '({ fileOriginId, revisionOrigin, portableOriginId } = provenance);',
      'const record = { origin: revisionOrigin };',
    ].join('\n'),
    'apps/core/src/gateway/local-agent-gateway/connector-inbox-drainer.ts': "const live = row.origin === 'LIVE';\n",
  };
  assert.equal(analyzeSourceContract(files, () => true).historyContract.originWiring, true);

  files['apps/core/src/modules/source-evidence/source-evidence-contract.ts'] =
    "export const ConversationOriginSchema = z.enum(['LIVE', 'HISTORY_BACKFILL']);\n";
  assert.equal(analyzeSourceContract(files, () => true).historyContract.originWiring, false);

  const forcedLiveUpdate = structuredClone(files);
  forcedLiveUpdate['apps/core/src/modules/source-evidence/source-evidence-contract.ts'] =
    "export const ConversationOriginSchema = z.enum(['LIVE', 'HISTORY_BACKFILL', 'PORTABLE_RESTORE']);\n";
  forcedLiveUpdate['apps/core/src/modules/source-evidence/source-file-commit-service.ts'] = forcedLiveUpdate[
    'apps/core/src/modules/source-evidence/source-file-commit-service.ts'
  ].replace('origin: revisionOrigin', "origin: 'LIVE'");
  assert.equal(analyzeSourceContract(forcedLiveUpdate, () => true).historyContract.originWiring, false);
});

test('a Source wiring mutation fails only the Source domain and the aggregate gate', () => {
  const baseline = analyzeRepository(p1r05Fixture());
  const mutantFiles = p1r05Fixture();
  mutantFiles['apps/core/src/modules/source-evidence/source-file-commit-service.ts'] = [
    'export function commit(input, prepared) {',
    '  const canonical = input.canonicalBytes;',
    '  return prepared.spans.map((span) => this.repository.insertEvidenceSpans([{ ...span }]));',
    '}',
  ].join('\n');
  const mutant = analyzeRepository(mutantFiles);

  assert.deepEqual(mutant.performance.contextContract, baseline.performance.contextContract);
  assert.deepEqual(mutant.performance.p1r07Contract, baseline.performance.p1r07Contract);
  assert.deepEqual(
    Object.entries(mutant.performance.sourceContract)
      .filter(([key, value]) => JSON.stringify(value) !== JSON.stringify(baseline.performance.sourceContract[key]))
      .map(([key]) => key),
    ['byteOwner'],
  );
  assert.deepEqual(validateAnalysis(mutant), ['source: P1R-05 byte owner or batched import path regressed']);
});

test('P1R-05 source mutations fail for zero-case runners, corpus drift and replaced byte owners', () => {
  assert.deepEqual(failures(p1r05Fixture()), []);

  const titleFiltered = p1r05Fixture();
  const filteredDefinition = JSON.parse(titleFiltered['package.json']);
  filteredDefinition.scripts['test:performance:p1-global:source'] += ' -t missing';
  titleFiltered['package.json'] = JSON.stringify(filteredDefinition);
  assert.match(failures(titleFiltered).join('\n'), /skip or select zero cases/);

  const missingRunnerCase = p1r05Fixture();
  missingRunnerCase['scripts/run-p1-global-source-performance.mjs'] = missingRunnerCase['scripts/run-p1-global-source-performance.mjs'].replace(
    "['source', 'cascade']",
    "['source']",
  );
  assert.match(failures(missingRunnerCase).join('\n'), /skip or select zero cases/);

  const failFastRunner = p1r05Fixture();
  failFastRunner['scripts/run-p1-global-source-performance.mjs'] = failFastRunner['scripts/run-p1-global-source-performance.mjs'].replace(
    'if (result.status !== 0) exitCode = result.status ?? 1;',
    'if (result.status !== 0) process.exit(result.status ?? 1);',
  );
  assert.match(failures(failFastRunner).join('\n'), /skip or select zero cases/);

  const missingCase = p1r05Fixture();
  missingCase['apps/core/performance/p1-global-source.test.ts'] = missingCase['apps/core/performance/p1-global-source.test.ts'].replace(
    "it.runIf(expectedPerformanceCase === 'cascade')",
    'it',
  );
  assert.match(failures(missingCase).join('\n'), /skip or select zero cases/);

  const smallerCorpus = p1r05Fixture();
  smallerCorpus['apps/core/performance/p1-global-source.test.ts'] = smallerCorpus['apps/core/performance/p1-global-source.test.ts'].replace(
    '300_000',
    '299_999',
  );
  assert.match(failures(smallerCorpus).join('\n'), /corpus denominator/);

  const textOwner = p1r05Fixture();
  textOwner['apps/core/src/modules/source-evidence/source-file-commit-service.ts'] += '\nconst canonicalText = input.canonicalBytes.toString();\n';
  assert.match(failures(textOwner).join('\n'), /byte owner/);

  const perSpan = p1r05Fixture();
  perSpan['apps/core/src/modules/source-evidence/source-file-commit-service.ts'] = [
    'export function commit(input, prepared) {',
    '  const canonical = input.canonicalBytes;',
    '  return prepared.spans.map((span) => this.repository.insertEvidenceSpans([{ ...span }]));',
    '}',
  ].join('\n');
  assert.match(failures(perSpan).join('\n'), /batched import/);

  const scanOwner = p1r05Fixture();
  scanOwner['apps/core/src/modules/source-evidence/source-evidence.ts'] = 'export const resolveExactQuoteScan = () => [];\n';
  assert.match(failures(scanOwner).join('\n'), /scan path/);

  const widenedOwnerQuantum = p1r05Fixture();
  widenedOwnerQuantum['apps/core/src/modules/source-evidence/source-exact-quote-index-work.ts'] = widenedOwnerQuantum[
    'apps/core/src/modules/source-evidence/source-exact-quote-index-work.ts'
  ].replace('SMALL_BATCH_RECEIPTS = 64', 'SMALL_BATCH_RECEIPTS = 192');
  assert.match(failures(widenedOwnerQuantum).join('\n'), /exact-quote scan path/);

  const perReadYield = p1r05Fixture();
  perReadYield['apps/core/src/modules/source-evidence/source-evidence.ts'] = perReadYield['apps/core/src/modules/source-evidence/source-evidence.ts'].replace(
    'nowMs >= this.exactQuoteTimerTurnDeadlineMs',
    'nowMs < this.exactQuoteTimerTurnDeadlineMs',
  );
  assert.match(failures(perReadYield).join('\n'), /exact-quote scan path/);

  const importYield = p1r05Fixture();
  importYield['apps/core/src/modules/source-evidence/source-evidence.ts'] += '\nasync function importFile() { await scheduler.yield(); }\n';
  assert.equal(analyzeSourceContract(importYield, () => true).exactQuoteOwner, true);

  const quoteYield = p1r05Fixture();
  quoteYield['apps/core/src/modules/source-evidence/source-evidence.ts'] = quoteYield['apps/core/src/modules/source-evidence/source-evidence.ts'].replace(
    '  async resolveExactQuote(input) {',
    '  async resolveExactQuote(input) {\n    await scheduler.yield();',
  );
  assert.match(failures(quoteYield).join('\n'), /exact-quote scan path/);

  const maintenanceCompetition = p1r05Fixture();
  maintenanceCompetition['apps/core/src/support/durable-work/durable-work-runner.ts'] = maintenanceCompetition[
    'apps/core/src/support/durable-work/durable-work-runner.ts'
  ].replace("if (lane === 'MAINTENANCE' && this.foregroundPriorityHolders > 0) return 0;", '');
  assert.match(failures(maintenanceCompetition).join('\n'), /MAINTENANCE fairly/);

  const synchronousStartup = p1r05Fixture();
  synchronousStartup['apps/core/src/composition/core-stack-lifecycle.ts'] = 'durableWorkRunner.start(intervalMs);\n';
  assert.match(failures(synchronousStartup).join('\n'), /delay the bound Core surface/);

  const observationOnly = p1r05Fixture();
  observationOnly['apps/core/performance/p1-global-source.test.ts'] = observationOnly['apps/core/performance/p1-global-source.test.ts'].replace(
    "expectLatency('10k cascade confirm (production HTTP)'",
    "reportLatency('10k cascade confirm",
  );
  assert.match(failures(observationOnly).join('\n'), /cascade confirm gate/);

  const widenedConfirm = p1r05Fixture();
  widenedConfirm['apps/core/performance/p1-global-source.test.ts'] = widenedConfirm['apps/core/performance/p1-global-source.test.ts'].replace(
    'p95: 1_300',
    'p95: 1_301',
  );
  assert.match(failures(widenedConfirm).join('\n'), /cascade confirm gate/);

  const widenedWindowsConfirm = p1r05Fixture();
  widenedWindowsConfirm['apps/core/performance/p1-global-source.test.ts'] = widenedWindowsConfirm['apps/core/performance/p1-global-source.test.ts'].replace(
    'p95: 2_500',
    'p95: 2_501',
  );
  assert.match(failures(widenedWindowsConfirm).join('\n'), /cascade confirm gate/);

  const widenedWindowsSource = p1r05Fixture();
  widenedWindowsSource['apps/core/performance/p1-global-source.test.ts'] = widenedWindowsSource['apps/core/performance/p1-global-source.test.ts'].replace(
    'p95: 50_000',
    'p95: 50_001',
  );
  assert.match(failures(widenedWindowsSource).join('\n'), /Source platform budget gate/);

  const widenedWindowsSafety = p1r05Fixture();
  widenedWindowsSafety['apps/core/performance/p1-global-source.test.ts'] = widenedWindowsSafety['apps/core/performance/p1-global-source.test.ts'].replace(
    'candidateOverflowMaxMs: 600',
    'candidateOverflowMaxMs: 601',
  );
  assert.match(failures(widenedWindowsSafety).join('\n'), /Source platform budget gate/);

  const failFastMetric = p1r05Fixture();
  failFastMetric['apps/core/performance/p1-global-source.test.ts'] = failFastMetric['apps/core/performance/p1-global-source.test.ts'].replace(
    'expect.soft(result.maxBindMs)',
    'expect(result.maxBindMs)',
  );
  assert.match(failures(failFastMetric).join('\n'), /performance evidence can fail fast/);
  for (const omitted of ["['cold', 0], ", ", ['hot', 3]", 'expect.soft(metrics.maxHealthLatencyMs);']) {
    const missingImportMetric = p1r05Fixture();
    const sourcePath = 'apps/core/performance/p1-global-source.test.ts';
    missingImportMetric[sourcePath] = missingImportMetric[sourcePath].replace(omitted, '');
    assert.match(failures(missingImportMetric).join('\n'), /performance evidence can fail fast/);
  }
});

test('Office invariants follow the platform composition owner and preserve bounded staging reads', () => {
  const files = {
    'apps/core/src/composition/core-stack.ts': 'createOfficeParseWorkerPool(deps.requestedDataDir);',
    'apps/core/src/composition/office-parse-worker-pool-composition.ts': [
      "if (process.platform !== 'win32') return new OfficeParseWorkerPool({ tempDir: join(dataDir, 'office-parse-staging') });",
      'return new WindowsOfficeParseWorkerPool({',
      "  tempDir: join(dataDir, 'office-parse-staging'),",
      '  sandbox: {',
      '    createProfile: secureNativeFiles.createWindowsOfficeSandboxProfile,',
      '    assertWorkspace: secureNativeFiles.assertWindowsOfficeSandboxWorkspace,',
      '    pinLauncher: secureNativeFiles.pinWindowsOfficeSandboxProcess,',
      '    settleLauncher: secureNativeFiles.settleWindowsOfficeSandboxProcess,',
      '    terminateLauncher: secureNativeFiles.terminateWindowsOfficeSandboxProcess,',
      '    deleteProfile: secureNativeFiles.deleteWindowsOfficeSandboxProfile,',
      '  },',
      '});',
    ].join('\n'),
    'apps/core/src/modules/source-evidence/office-worker-pool.ts': [
      "await writeFile(paths.inputPath, originalBytes, { flag: 'wx' });",
      'Promise.all([rm(paths.inputPath, { force: true }), rm(paths.outputPath, { force: true }), rm(paths.locatorPath, { force: true })]);',
      'officeWorkerLaunch(this.entryPath, stagingDir, memoryMb);',
      'readUtf8RegularFileNoFollow(paths.outputPath, OFFICE_CANONICAL_MAX_BYTES);',
      'readUtf8RegularFileNoFollow(paths.locatorPath, OFFICE_LOCATOR_MAX_BYTES);',
      'pending.reject(failure); this.fail(slot, failure);',
      'SAPILUME_OFFICE_LOCATOR_MAX_BYTES;',
      'SAPILUME_OFFICE_PDFJS_INLINE_WORKER;',
      'lines.length > OFFICE_LOCATOR_MAX_COUNT;',
      'private static readonly SIGKILL_GRACE_MS = 100;',
      "slot.child.kill('SIGTERM'); slot.child.kill('SIGKILL');",
      'this.replenishmentBlocked = true;',
    ].join('\n'),
    'apps/core/src/modules/source-evidence/windows-office-worker-pool.ts': [
      "await writeFile(paths.inputPath, originalBytes, { flag: 'wx' });",
      'Promise.all([',
      '  rm(paths.inputPath, WINDOWS_OFFICE_OWNED_PATH_REMOVE_OPTIONS),',
      '  rm(paths.outputPath, WINDOWS_OFFICE_OWNED_PATH_REMOVE_OPTIONS),',
      '  rm(paths.locatorPath, WINDOWS_OFFICE_OWNED_PATH_REMOVE_OPTIONS),',
      ']);',
      'const launch = windowsOfficeWorkerLaunch({',
      'launcherPath: this.options.sandbox.launcherPath,',
      'profileName: this.artifactOwner.active!.profileName,',
      'readUtf8RegularFileNoFollow(paths.outputPath, OFFICE_CANONICAL_MAX_BYTES);',
      'readUtf8RegularFileNoFollow(paths.locatorPath, OFFICE_LOCATOR_MAX_BYTES);',
      'this.startupDeadlineMs = options.startupDeadlineMs ?? 5_000;',
      'this.closeDeadlineMs = options.closeDeadlineMs ?? 5_000;',
      'waitForExactChildClose(child.settlement, this.closeDeadlineMs);',
      'startupTimedOut(slot: WorkerSlot);',
      'pending.reject(failure); this.fail(slot, failure);',
      'const SIGKILL_GRACE_MS = 100;',
      'owner.terminateLauncher(child.settlement.launcher.handle, profileName);',
      "slot.child.kill('SIGKILL');",
      'this.replenishmentBlocked = true;',
    ].join('\n'),
    'apps/core/src/modules/source-evidence/office-worker-sandbox.ts': [
      "const args = ['--max-old-space-size', '--permission', '--allow-fs-read=', '--allow-fs-write='];",
      'macosProfile();',
      "const launcher = '/usr/bin/sandbox-exec';",
      "const profile = '(deny network*)';",
      "const env = { LANG: 'C', SAPILUME_OFFICE_STAGING_DIR: stagingDir };",
    ].join('\n'),
    'apps/core/src/modules/source-evidence/windows-office-worker-sandbox.ts': [
      "const permissions = ['--max-old-space-size', '--preserve-symlinks', '--preserve-symlinks-main', '--permission', '--allow-fs-read=', '--allow-fs-write='];",
      'execPath: input.launcherPath,',
      'execArgv: [input.profileName, input.stagingDir, input.nodePath, ...permissions],',
      "const env = { LANG: 'C', SAPILUME_OFFICE_STAGING_DIR: input.stagingDir };",
    ].join('\n'),
    'packages/agent-connector-bridge/native/windows_office_sandbox_launcher.cc': [
      'PROC_THREAD_ATTRIBUTE_SECURITY_CAPABILITIES',
      'PROCESS_CREATION_ALL_APPLICATION_PACKAGES_OPT_OUT',
      'TokenIsLessPrivilegedAppContainer',
      'exact_app_container_sid exact_capabilities S-1-15-2-1 S-1-15-2-2',
      'JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE registryRead lpacCom',
    ].join('\n'),
    'packages/agent-connector-bridge/native/secure_files_windows_office_sandbox.cc': 'CreateAppContainerProfile WINDOWS_OFFICE_SANDBOX_PROFILE_EXISTS',
    'apps/core/src/modules/source-evidence/worker/office-worker-protocol.ts': [
      'const OFFICE_LOCATOR_MAX_BYTES = 64 * 1024 * 1024;',
      'const OFFICE_WORKER_DEADLINE_MS = 30_000;',
      'const inputSha256 = true;',
    ].join('\n'),
  };
  const office = () => analyzeSourceContract(files, () => true).officeWorker;
  assert.equal(office().workerCapabilityStructure, true);
  assert.equal(office().boundedStaging, true);
  assert.equal(office().deadlineBreakerAndMemory, true);

  files['apps/core/src/composition/office-parse-worker-pool-composition.ts'] = files[
    'apps/core/src/composition/office-parse-worker-pool-composition.ts'
  ].replace('secureNativeFiles.createWindowsOfficeSandboxProfile', 'undefined');
  assert.equal(office().workerCapabilityStructure, false);

  files['apps/core/src/composition/office-parse-worker-pool-composition.ts'] = files[
    'apps/core/src/composition/office-parse-worker-pool-composition.ts'
  ].replace('undefined', 'secureNativeFiles.createWindowsOfficeSandboxProfile');
  files['apps/core/src/modules/source-evidence/office-worker-pool.ts'] = files['apps/core/src/modules/source-evidence/office-worker-pool.ts'].replace(
    'readUtf8RegularFileNoFollow(paths.outputPath, OFFICE_CANONICAL_MAX_BYTES)',
    'readFile(paths.outputPath)',
  );
  assert.equal(office().boundedStaging, false);

  files['apps/core/src/modules/source-evidence/office-worker-pool.ts'] = files['apps/core/src/modules/source-evidence/office-worker-pool.ts'].replace(
    'readFile(paths.outputPath)',
    'readUtf8RegularFileNoFollow(paths.outputPath, OFFICE_CANONICAL_MAX_BYTES)',
  );
  files['apps/core/src/modules/source-evidence/office-worker-pool.ts'] = files['apps/core/src/modules/source-evidence/office-worker-pool.ts'].replace(
    'pending.reject(failure); this.fail(slot, failure);',
    'pending.reject(failure);',
  );
  assert.equal(office().boundedStaging, false);

  files['apps/core/src/modules/source-evidence/office-worker-pool.ts'] = files['apps/core/src/modules/source-evidence/office-worker-pool.ts'].replace(
    'pending.reject(failure);',
    'pending.reject(failure); this.fail(slot, failure);',
  );
  files['apps/core/src/modules/source-evidence/windows-office-worker-pool.ts'] = files[
    'apps/core/src/modules/source-evidence/windows-office-worker-pool.ts'
  ].replace('readUtf8RegularFileNoFollow(paths.outputPath, OFFICE_CANONICAL_MAX_BYTES)', 'readFile(paths.outputPath)');
  assert.equal(office().boundedStaging, false);

  files['apps/core/src/modules/source-evidence/windows-office-worker-pool.ts'] = files[
    'apps/core/src/modules/source-evidence/windows-office-worker-pool.ts'
  ].replace('readFile(paths.outputPath)', 'readUtf8RegularFileNoFollow(paths.outputPath, OFFICE_CANONICAL_MAX_BYTES)');
  files['apps/core/src/modules/source-evidence/windows-office-worker-pool.ts'] = files[
    'apps/core/src/modules/source-evidence/windows-office-worker-pool.ts'
  ].replace('rm(paths.inputPath, WINDOWS_OFFICE_OWNED_PATH_REMOVE_OPTIONS)', 'rm(paths.inputPath, { force: true })');
  assert.equal(office().boundedStaging, false);

  files['apps/core/src/modules/source-evidence/windows-office-worker-pool.ts'] = files[
    'apps/core/src/modules/source-evidence/windows-office-worker-pool.ts'
  ].replace('rm(paths.inputPath, { force: true })', 'rm(paths.inputPath, WINDOWS_OFFICE_OWNED_PATH_REMOVE_OPTIONS)');
  files['apps/core/src/modules/source-evidence/office-worker-pool.ts'] += "\nif (process.platform === 'win32') throw new Error('second owner');";
  assert.equal(office().workerCapabilityStructure, false);

  files['apps/core/src/modules/source-evidence/office-worker-pool.ts'] = files['apps/core/src/modules/source-evidence/office-worker-pool.ts'].replace(
    "\nif (process.platform === 'win32') throw new Error('second owner');",
    '',
  );
  files['apps/core/src/composition/office-parse-worker-pool-composition.ts'] = files[
    'apps/core/src/composition/office-parse-worker-pool-composition.ts'
  ].replace('new WindowsOfficeParseWorkerPool', 'new OfficeParseWorkerPool');
  assert.equal(office().workerCapabilityStructure, false);

  files['apps/core/src/composition/office-parse-worker-pool-composition.ts'] = files[
    'apps/core/src/composition/office-parse-worker-pool-composition.ts'
  ].replace('new OfficeParseWorkerPool({\n  tempDir', 'new WindowsOfficeParseWorkerPool({\n  tempDir');
  files['apps/core/src/modules/source-evidence/windows-office-worker-pool.ts'] = files[
    'apps/core/src/modules/source-evidence/windows-office-worker-pool.ts'
  ].replace('options.closeDeadlineMs ?? 5_000', 'options.closeDeadlineMs ?? 5_001');
  assert.equal(office().deadlineBreakerAndMemory, false);
});

test('P1R-06 Context mutations fail for denominator, child boundary, budgets and fallback drift', () => {
  assert.deepEqual(failures(p1r06Fixture()), []);

  const filtered = p1r06Fixture();
  const filteredDefinition = JSON.parse(filtered['package.json']);
  filteredDefinition.scripts['test:performance:p1-global:context'] += ' -t missing';
  filtered['package.json'] = JSON.stringify(filteredDefinition);
  assert.match(failures(filtered).join('\n'), /runner can skip/);

  const smallerDenominator = p1r06Fixture();
  smallerDenominator['apps/core/performance/p1-global-context.test.ts'] = smallerDenominator['apps/core/performance/p1-global-context.test.ts'].replace(
    'const NORMAL_SAMPLES = 30;',
    'const NORMAL_SAMPLES = 29;',
  );
  assert.match(failures(smallerDenominator).join('\n'), /denominator/);

  const smallerCorpus = p1r06Fixture();
  smallerCorpus['apps/core/performance/p1-global-context.test.ts'] = smallerCorpus['apps/core/performance/p1-global-context.test.ts'].replace(
    'const CONTEXT_CORPUS_SIZE = 5_000;',
    'const CONTEXT_CORPUS_SIZE = 200;',
  );
  assert.match(failures(smallerCorpus).join('\n'), /denominator/);

  const widerIpc = p1r06Fixture();
  widerIpc['apps/core/src/modules/context/worker/context-worker-protocol.ts'] = widerIpc[
    'apps/core/src/modules/context/worker/context-worker-protocol.ts'
  ].replace('128 * 1024', '256 * 1024');
  assert.match(failures(widerIpc).join('\n'), /budgets/);

  const widerRunItems = p1r06Fixture();
  widerRunItems['apps/core/src/modules/context/context-configuration.ts'] = widerRunItems['apps/core/src/modules/context/context-configuration.ts'].replace(
    '  hardMaximum: 20,',
    '  hardMaximum: 21,',
  );
  assert.match(failures(widerRunItems).join('\n'), /budgets/);

  const liveBudgetInsteadOfRunSnapshot = p1r06Fixture();
  liveBudgetInsteadOfRunSnapshot['apps/core/src/modules/agent-runtime/agent-runtime.ts'] = liveBudgetInsteadOfRunSnapshot[
    'apps/core/src/modules/agent-runtime/agent-runtime.ts'
  ].replace('      maxItems: record.contextMaxItems,', '      maxItems: 20,');
  assert.match(failures(liveBudgetInsteadOfRunSnapshot).join('\n'), /budgets/);

  const noKillProof = p1r06Fixture();
  noKillProof['apps/core/performance/p1-global-context.test.ts'] = noKillProof['apps/core/performance/p1-global-context.test.ts'].replace(
    "process.kill(worker.pid, 'SIGSTOP');",
    'void worker.pid;',
  );
  assert.match(failures(noKillProof).join('\n'), /timeout or replacement proof/);

  const packOnlyFalseGreen = p1r06Fixture();
  packOnlyFalseGreen['apps/core/performance/p1-global-context.test.ts'] = packOnlyFalseGreen['apps/core/performance/p1-global-context.test.ts'].replace(
    'ar_context_delivery_results',
    'ct_context_packs',
  );
  assert.match(failures(packOnlyFalseGreen).join('\n'), /timeout or replacement proof/);

  const p3SettledTimeoutRows = p1r06Fixture();
  p3SettledTimeoutRows['db/global-migrations/0034_p3_run_context_history.sql'] = 'CREATE TABLE ar_context_delivery_results_next ();\n';
  p3SettledTimeoutRows['apps/core/performance/p1-global-context.test.ts'] = p3SettledTimeoutRows['apps/core/performance/p1-global-context.test.ts'].replace(
    '  expect(rowCounts()).toEqual(rowsBeforeTimeout);',
    [
      '  const rowsAfterTwoTimeouts = {',
      '    ...rowsBeforeTimeout,',
      '    runs: rowsBeforeTimeout.runs + 2,',
      '    deliveries: rowsBeforeTimeout.deliveries + 2,',
      '  };',
      '  expect(rowCounts()).toEqual(rowsAfterTwoTimeouts);',
      '  expect(rowCounts()).toEqual(rowsAfterTwoTimeouts);',
    ].join('\n'),
  );
  assert.equal(analyzeRepository(p3SettledTimeoutRows).performance.contextContract.faultProof, true);

  const p3TimeoutRowsFalseGreen = structuredClone(p3SettledTimeoutRows);
  p3TimeoutRowsFalseGreen['apps/core/performance/p1-global-context.test.ts'] = p3TimeoutRowsFalseGreen[
    'apps/core/performance/p1-global-context.test.ts'
  ].replace('toEqual(rowsAfterTwoTimeouts)', 'toEqual(rowsBeforeTimeout)');
  assert.equal(analyzeRepository(p3TimeoutRowsFalseGreen).performance.contextContract.faultProof, false);

  const persistedTimeout = p1r06Fixture();
  persistedTimeout['db/global-migrations/0003_cognition_context_contract.sql'] = persistedTimeout[
    'db/global-migrations/0003_cognition_context_contract.sql'
  ].replace("'REJECTED'", "'REJECTED', 'TIMEOUT'");
  assert.match(failures(persistedTimeout).join('\n'), /TIMEOUT outcome owner/);

  const committedTimeout = p1r06Fixture();
  committedTimeout['apps/core/src/modules/agent-runtime/agent-runtime-contract.ts'] = committedTimeout[
    'apps/core/src/modules/agent-runtime/agent-runtime-contract.ts'
  ].replace("'REJECTED',", "'REJECTED', 'TIMEOUT',");
  assert.match(failures(committedTimeout).join('\n'), /TIMEOUT outcome owner/);

  const p3PersistedTimeout = p1r06Fixture();
  p3PersistedTimeout['db/global-migrations/0034_p3_run_context_history.sql'] = [
    'CREATE TABLE ar_context_delivery_results_next (',
    "  status TEXT NOT NULL CHECK (status IN ('PREPARING', 'SETTLED')),",
    "  outcome TEXT CHECK (outcome IN ('PREPARED', 'EMPTY', 'TIMEOUT', 'INDEX_STALE', 'UNAVAILABLE', 'REJECTED')),",
    '  context_pack_identity TEXT,',
    "  CHECK ((outcome IN ('TIMEOUT', 'INDEX_STALE', 'UNAVAILABLE', 'REJECTED')) AND context_pack_identity IS NULL)",
    ');',
  ].join('\n');
  p3PersistedTimeout['apps/core/src/modules/agent-runtime/agent-runtime-contract.ts'] = [
    "export const ContextDeliveryOutcomeSchema = z.enum(['PREPARED', 'EMPTY', 'TIMEOUT', 'INDEX_STALE', 'UNAVAILABLE', 'REJECTED']);",
    'export const CommittedContextDeliveryOutcomeSchema = ContextDeliveryOutcomeSchema;',
  ].join('\n');
  p3PersistedTimeout['apps/core/src/modules/agent-runtime/agent-runtime.ts'] = [
    'interface TransientContextTimeout { readonly transient: true; }',
    'repository.insertRunWithDeliveryInContextTransaction(record);',
    'private async resolveTimeout(record, exposureId, startedAt) {',
    '  const delivery = this.repository.settleExposure({',
    "    runId: record.runId, exposureId, outcome: 'TIMEOUT', contextPackIdentity: null, durationMs: 0,",
    '  });',
    "  return { transient: true, outcome: 'TIMEOUT', durationMs: 0, record, delivery };",
    '}',
  ].join('\n');
  assert.equal(analyzeContextContract(p3PersistedTimeout, () => true).timeoutOutcomeOwner, true);
  p3PersistedTimeout['apps/core/src/modules/agent-runtime/agent-runtime.ts'] = p3PersistedTimeout[
    'apps/core/src/modules/agent-runtime/agent-runtime.ts'
  ].replace(
    "runId: record.runId, exposureId, outcome: 'TIMEOUT', contextPackIdentity: null",
    "runId: record.runId, exposureId, outcome: 'UNAVAILABLE', contextPackIdentity: null",
  );
  assert.equal(analyzeContextContract(p3PersistedTimeout, () => true).timeoutOutcomeOwner, false);

  for (const forbidden of ['worker_threads', 'searchContextCandidates', 'ContextLexicalCandidatePort']) {
    const fallback = p1r06Fixture();
    fallback['apps/core/src/modules/context/context-worker-pool.ts'] += `\nconst fallback = '${forbidden}';\n`;
    assert.match(failures(fallback).join('\n'), /fallback|worker_threads/, forbidden);
  }

  const contentReturningChild = p1r06Fixture();
  contentReturningChild['apps/core/src/modules/context/worker/context-worker-protocol.ts'] += '\nconst leaked = { statement: z.string() };\n';
  assert.match(failures(contentReturningChild).join('\n'), /reference-only/);

  const splitCommit = p1r06Fixture();
  splitCommit['apps/core/src/modules/context/context.ts'] = splitCommit['apps/core/src/modules/context/context.ts'].replace(
    'committer(current);',
    'setImmediate(() => committer(current));',
  );
  assert.match(failures(splitCommit).join('\n'), /atomic final recheck/);

  const p5FallbackCommit = p1r06Fixture();
  p5FallbackCommit['apps/core/src/modules/context/context.ts'] = p5FallbackCommit['apps/core/src/modules/context/context.ts']
    .replace('  const current =', '  const candidate = prepared;\n  const current =')
    .replaceAll('isCurrent(prepared.evidenceAnswer)', 'isCurrent(candidate.evidenceAnswer)')
    .replace('    ? prepared', '    ? candidate')
    .replace('{ ...prepared, ...prepared.evidenceOnlyFallback }', '{ ...candidate, ...candidate.evidenceOnlyFallback }');
  assert.deepEqual(failures(p5FallbackCommit), []);
  p5FallbackCommit['apps/core/src/modules/context/context.ts'] = p5FallbackCommit['apps/core/src/modules/context/context.ts'].replace(
    'committer(current);',
    'committer(candidate);',
  );
  assert.match(failures(p5FallbackCommit).join('\n'), /atomic final recheck/);

  for (const fallback of [
    'prepared',
    '{ ...prepared }',
    '{ ...prepared, ...prepared.ordinaryFallback }',
    '{ ...prepared.evidenceOnlyFallback, ...prepared }',
    'downgradeStaleAnswer(prepared)',
  ]) {
    const missingCanonicalFallback = p1r06Fixture();
    missingCanonicalFallback['apps/core/src/modules/context/context.ts'] = missingCanonicalFallback['apps/core/src/modules/context/context.ts'].replace(
      '{ ...prepared, ...prepared.evidenceOnlyFallback }',
      fallback,
    );
    assert.match(failures(missingCanonicalFallback).join('\n'), /atomic final recheck/);
  }

  const policyBoundCommit = p1r06Fixture();
  policyBoundCommit['apps/core/src/modules/context/context.ts'] = policyBoundCommit['apps/core/src/modules/context/context.ts'].replace(
    'isCurrent(prepared.evidenceAnswer)',
    'isCurrent(prepared.evidenceAnswer, policyPayloadDigest)',
  );
  assert.deepEqual(failures(policyBoundCommit), []);
  policyBoundCommit['apps/core/src/modules/context/context.ts'] = policyBoundCommit['apps/core/src/modules/context/context.ts'].replace(
    'committer(current);',
    'committer(prepared);',
  );
  assert.match(failures(policyBoundCommit).join('\n'), /atomic final recheck/);

  for (const [ownerCall, mismatchedCall] of [
    ['repository.persist(current);', 'repository.persist(prepared);'],
    ['committer(current);', 'committer(prepared);'],
  ]) {
    const mismatchedCommit = p1r06Fixture();
    mismatchedCommit['apps/core/src/modules/context/context.ts'] = mismatchedCommit['apps/core/src/modules/context/context.ts'].replace(
      ownerCall,
      mismatchedCall,
    );
    assert.match(failures(mismatchedCommit).join('\n'), /atomic final recheck/, `atomic owner accepted mismatched value: ${ownerCall}`);
  }

  const grantMutations = [
    [" AND state = 'granted'", ''],
    [' AND user_id = ?', ' AND source_id IS NULL'],
    ["dataUseGrantCovers('CONTEXT_DELIVERY'", "dataUseGrantCovers('MODEL_PROCESSING'"],
    ['    prepared.request.userId,', ''],
  ];
  for (const [ownerClause, mutantClause] of grantMutations) {
    const mutant = p1r06Fixture();
    mutant['apps/core/src/adapters/sqlite/context-repository.ts'] = mutant['apps/core/src/adapters/sqlite/context-repository.ts'].replace(
      ownerClause,
      mutantClause,
    );
    assert.match(failures(mutant).join('\n'), /exact receiving-Agent grant recheck/, `grant mutant survived: ${ownerClause}`);
  }
});

test('P2-02D hybrid mutations fail for eligibility, Query fence, trace and scale denominator', () => {
  const fixture = () => ({
    'package.json': JSON.stringify({
      scripts: {
        'test:performance': 'pnpm test:performance:p1-global && pnpm test:performance:p2-hybrid',
      },
    }),
    'db/global-migrations/0017_hybrid_retrieval_trace.sql': [
      'CREATE TABLE ct_context_retrieval_traces (pack_id TEXT);',
      "SELECT 'UNAVAILABLE_HISTORICAL';",
      'UPDATE sl_schema_metadata SET schema_version = 17;',
    ].join('\n'),
    'db/global-migrations/0023_retrieval_eligibility_snapshot.sql': [
      'eligibility_digest TEXT;',
      'relation_state TEXT;',
      "vector_state TEXT CHECK (vector_state IN ('DISABLED_CAPACITY'));",
      'CREATE TRIGGER ct_context_retrieval_traces_live_insert;',
      'CREATE TRIGGER ct_context_retrieval_traces_immutable;',
      'UPDATE sl_schema_metadata SET schema_version = 23;',
    ].join('\n'),
    'apps/core/src/adapters/loopback-http/data-lifecycle-routes.ts': 'modelPurposesForProfileRole(profile.role);',
    'apps/core/src/modules/user-control/model-purpose-catalog.ts':
      "EMBEDDING_INDEX: { owner: 'CT', roles: ['EMBEDDING'] }; EMBEDDING_QUERY: { owner: 'CT', roles: ['EMBEDDING'] };",
    'apps/core/src/modules/context/embedding-query-stage.ts': [
      'const purpose = EMBEDDING_QUERY_MODEL_PURPOSE;',
      'freezeModelInputPermissions(); modelInputPermissionsCurrent();',
      'this.sameAccess(admission);',
      'this.sameAccess(admission);',
      'sameVectorAdmission(current, admission);',
    ].join('\n'),
    'apps/core/src/modules/context/worker/context-worker-protocol.ts': "consumer: z.literal('CONTEXT'); consumer: z.literal('GLOBAL_SEARCH');",
    'apps/core/src/modules/context/worker/context-worker-selection.ts': [
      'return db.transaction(() => { if (!selectionAuthorized(db, request)) return rejected;',
      "captureEligibilitySnapshot(db, request, request.vectorState === 'USED' && request.vectorQuery !== null);",
      'const page = db.groupedTuplePage( WHERE revision_id > ? ORDER BY revision_id LIMIT 1024 )',
      'if (page.rowCount < 1024) break; afterRevision = page.lastKey!;',
      'hash.update(page.members.slice(1, -1));',
      'function eligibilityEvaluation() {}',
      'LEFT JOIN cg_delivery_exceptions',
      'WITH eligible AS (${eligibleRelation.sql})',
      'eligibleRevisionIds: snapshot.eligibleRevisionIds',
      "relation.lifecycle_state = 'ACTIVE'",
      'JOIN eligible ON eligible.revision_id = neighbours.revision_id',
      "const deliveryScoped = request.consumer === 'CONTEXT';",
      'retrievalEligibilityDecision(',
      '  deliveryScoped,',
      '  includeProtected',
      "    ? `CASE WHEN (${protectedPredicate('revision.cognitive_revision_id')})",
      "      THEN ${PROTECTED_PRIORITY_SQL} ELSE 'ELIGIBLE' END`",
      '    : undefined,',
      ');',
    ].join('\n'),
    'apps/core/src/modules/context/retrieval-eligibility-sql.ts': [
      'export function retrievalEligibilityDecision(deliveryScoped: boolean, eligibleResultSql = "\'ELIGIBLE\'"): string {',
      '  return `CASE',
      "    ${deliveryScoped ? \"WHEN COALESCE(exception.decision, 'INHERIT') = 'DENY' THEN 'DELIVERY_DENIED'\" : ''}",
      '    WHEN NOT EXISTS (',
      "      SELECT 1 FROM json_each(revision.allowed_influence_json) WHERE value = 'RETRIEVAL'",
      "    ) THEN 'INFLUENCE_NOT_RETRIEVAL'",
      "    WHEN revision.temporal_validity IN ('EFFECTIVE_FROM', 'EFFECTIVE_DURING')",
      "      AND revision.effective_from_ms > ? THEN 'NOT_YET_EFFECTIVE'",
      "    WHEN revision.temporal_validity IN ('EXPIRES_AT', 'EFFECTIVE_DURING')",
      "      AND revision.expires_at_ms <= ? THEN 'TEMPORALLY_EXPIRED'",
      '    ELSE ${eligibleResultSql}',
      '  END`;',
      '}',
      "(${retrievalEligibilityDecision(deliveryScoped)}) = 'ELIGIBLE'",
    ].join('\n'),
    'apps/core/src/adapters/sqlite/context-repository.ts': [
      'retrievalEligibilityPredicate(true);',
      'prepared.retrievalTrace.deletionGeneration;',
      'INSERT INTO ct_context_retrieval_traces',
      'new SqliteContextExplanationReader(this.db).readExplanation(packId)',
    ].join('\n'),
    'apps/core/src/adapters/sqlite/context-repository-explanation.ts': 'JOIN ct_context_retrieval_traces AS trace',
    'apps/core/src/support/read-models/global-discovery-read-model.ts': [
      'retrievalEligibilityPredicate(false);',
      'selection.retrievalTrace.deletionGeneration;',
      'owner.context_watermark !== selection.contextWatermark;',
      'cognitionRetrieval INDEX_STALE',
    ].join('\n'),
    'apps/core/src/adapters/loopback-http/contracts/retrieval-trace.ts': 'export const LiveRetrievalTraceResponseSchema = schema;',
    'apps/control-center/src/app/AppShell.tsx': 'retrievalDegradationMessage',
    'apps/control-center/src/app/retrieval-degradation.ts': 'DISABLED_CAPACITY DISABLED_PROVENANCE RERANK_MESSAGES[trace.rerankState]',
    'apps/core/src/modules/context/hybrid-retrieval-selector.ts': 'one selector',
    'apps/core/performance/p2-hybrid-retrieval.test.ts': [
      'createCorpus(10_000); createCorpus(100_000);',
      'maxEventLoopLagMs; CHILD_RSS_MAX_BYTES; CONTEXT_WORKER_IPC_MAX_BYTES;',
      'eligibleCount: 9_999; installRelationFanout(db, 320); relationCandidateCount;',
      'pool.recheck(); pool.recheck(); expect(rechecks.durationMs).toBeLessThan(500);',
    ].join('\n'),
  });
  const hybrid = (files) => analyzeSourceContract(files, () => true).hybridRetrievalContract;
  assert.deepEqual(hybrid(fixture()), {
    migration: true,
    exactQueryGrant: true,
    filterFirstSelector: true,
    traceAndDegradation: true,
    performance: true,
  });

  const bypass = fixture();
  bypass['apps/core/src/support/read-models/global-discovery-read-model.ts'] += '\napp_cognition_fts';
  assert.equal(hybrid(bypass).filterFirstSelector, false);

  const noEligibility = fixture();
  noEligibility['apps/core/src/modules/context/retrieval-eligibility-sql.ts'] = 'SELECT 1';
  assert.equal(hybrid(noEligibility).filterFirstSelector, false);

  for (const anchor of [
    'selectionAuthorized(db, request)',
    'WHERE revision_id > ?',
    'LIMIT 1024',
    'const page = db.groupedTuplePage(',
    'page.rowCount < 1024',
    'afterRevision = page.lastKey!',
    'hash.update(page.members.slice(1, -1))',
    'eligibleRevisionIds: snapshot.eligibleRevisionIds',
  ]) {
    const missing = fixture();
    const file = 'apps/core/src/modules/context/worker/context-worker-selection.ts';
    missing[file] = missing[file].replace(anchor, 'removed');
    assert.equal(hybrid(missing).filterFirstSelector, false, anchor);
  }

  const workerPath = 'apps/core/src/modules/context/worker/context-worker-selection.ts';
  for (const [original, replacement] of [
    ['  deliveryScoped,', '  false,'],
    ['  includeProtected', '  true'],
    [': undefined,', ": 'ELIGIBLE',"],
    ["ELSE 'ELIGIBLE' END", 'ELSE 0 END'],
    ["protectedPredicate('revision.cognitive_revision_id')", 'true'],
  ]) {
    const mutant = fixture();
    assert.ok(mutant[workerPath].includes(original));
    mutant[workerPath] = mutant[workerPath].replace(original, replacement);
    assert.equal(hybrid(mutant).filterFirstSelector, false, original);
  }
  const decisionPath = 'apps/core/src/modules/context/retrieval-eligibility-sql.ts';
  for (const [original, replacement] of [
    ['eligibleResultSql = "\'ELIGIBLE\'"', 'eligibleResultSql = \"0\"'],
    ["THEN 'DELIVERY_DENIED'", "THEN 'INFLUENCE_NOT_RETRIEVAL'"],
    ["THEN 'NOT_YET_EFFECTIVE'", "THEN 'TEMPORALLY_EXPIRED'"],
    ["THEN 'DELIVERY_DENIED'", "ELSE ${eligibleResultSql} THEN 'DELIVERY_DENIED'"],
    ['return `CASE', "return `CASE WHEN 1 THEN 'ELIGIBLE'"],
    ["(${retrievalEligibilityDecision(deliveryScoped)}) = 'ELIGIBLE'", "(${retrievalEligibilityDecision(false)}) = 'ELIGIBLE'"],
  ]) {
    const mutant = fixture();
    assert.ok(mutant[decisionPath].includes(original));
    mutant[decisionPath] = mutant[decisionPath].replace(original, replacement);
    assert.equal(hybrid(mutant).filterFirstSelector, false, original);
  }
  for (const [path, anchor] of [
    ['apps/core/src/adapters/sqlite/context-repository.ts', 'retrievalEligibilityPredicate(true)'],
    ['apps/core/src/support/read-models/global-discovery-read-model.ts', 'retrievalEligibilityPredicate(false)'],
  ]) {
    const mutant = fixture();
    mutant[path] = mutant[path].replace(anchor, 'removed');
    assert.equal(hybrid(mutant).filterFirstSelector, false, anchor);
  }

  const noSnapshot = fixture();
  noSnapshot['db/global-migrations/0023_retrieval_eligibility_snapshot.sql'] = '';
  assert.equal(hybrid(noSnapshot).migration, false);

  const noPostEgressFence = fixture();
  noPostEgressFence['apps/core/src/modules/context/embedding-query-stage.ts'] = noPostEgressFence[
    'apps/core/src/modules/context/embedding-query-stage.ts'
  ].replace('this.sameAccess(admission);\n', '');
  assert.equal(hybrid(noPostEgressFence).exactQueryGrant, false);

  for (const marker of ['freezeModelInputPermissions', 'modelInputPermissionsCurrent']) {
    const noSourceFence = fixture();
    noSourceFence['apps/core/src/modules/context/embedding-query-stage.ts'] = noSourceFence['apps/core/src/modules/context/embedding-query-stage.ts'].replace(
      marker,
      'removed',
    );
    assert.equal(hybrid(noSourceFence).exactQueryGrant, false);
  }

  const noTraceOwner = fixture();
  noTraceOwner['apps/core/src/adapters/sqlite/context-repository.ts'] = 'retrievalEligibilityPredicate(true);';
  assert.equal(hybrid(noTraceOwner).traceAndDegradation, false);

  const noTraceReader = fixture();
  noTraceReader['apps/core/src/adapters/sqlite/context-repository-explanation.ts'] = '';
  assert.equal(hybrid(noTraceReader).traceAndDegradation, false);

  const smallerCorpus = fixture();
  smallerCorpus['apps/core/performance/p2-hybrid-retrieval.test.ts'] = smallerCorpus['apps/core/performance/p2-hybrid-retrieval.test.ts'].replace(
    '100_000',
    '99_999',
  );
  assert.equal(hybrid(smallerCorpus).performance, false);
});

test('P2-04B reranker mutations fail for exact grant, eligibility fences, canonical wire and UI', () => {
  const fixture = () => ({
    'db/global-migrations/0024_remote_reranker.sql': [
      "model_role TEXT NOT NULL CHECK (model_role IN ('LLM', 'EMBEDDING', 'RERANKER'));",
      'rerank_state TEXT NOT NULL;',
      "SELECT 'UNAVAILABLE_HISTORICAL';",
      'UPDATE sl_schema_metadata SET schema_version = 24;',
    ].join('\n'),
    'apps/core/src/modules/context/reranker-stage.ts': [
      'freezeModelInputPermissions(); modelInputPermissionsCurrent(); expected.inputPermissions.every();',
      'this.recheck(input.recheckEligibility);',
      'this.recheck(input.recheckEligibility);',
      'canonicalJson({ candidateDigest });',
    ].join('\n'),
    'apps/core/src/modules/context/worker/context-worker-protocol.ts': "kind: z.literal('RECHECK');",
    'apps/core/src/modules/context/worker/context-worker-selection.ts': [
      'recheckContextCandidateSelection();',
      'owner.watermark !== request.cognitionWatermark;',
      'owner.context_watermark !== request.contextWatermark;',
      'exactCandidateRefsEligible();',
    ].join('\n'),
    'apps/core/src/modules/context/hybrid-retrieval-selector.ts': 'recheckEligibility: () => worker.recheck();',
    'apps/core/src/adapters/remote-model/openai-compatible-reranker-adapter.ts': [
      'postRemoteModelJson();',
      'MODEL_IDENTITY_DRIFT;',
      'returnedAliases.some((alias) => !aliases.has(alias));',
      'right.relevance_score - left.relevance_score;',
    ].join('\n'),
    'apps/core/src/modules/context/retrieval-rerank-receipt.ts': 'canonicalJson({ receipt });',
    'apps/core/src/adapters/loopback-http/user-control-routes.ts': "segment: 'reranker';",
    'apps/control-center/src/features/settings/ModelRolesPanel.tsx': '<ModelProfileCard role="RERANKER" />',
    'apps/control-center/src/i18n/model-settings.ts': 'settingsRerankerGrantRequired',
    'apps/control-center/src/app/retrieval-degradation.ts': 'DISABLED_PROVENANCE RERANK_MESSAGES[trace.rerankState]',
  });
  const reranker = (files) => analyzeSourceContract(files, () => true).rerankerContract;
  assert.deepEqual(reranker(fixture()), {
    migration: true,
    exactGrantAndEligibilityFence: true,
    opaqueRemoteContract: true,
    webAndNoFallback: true,
  });

  const noSecondFence = fixture();
  noSecondFence['apps/core/src/modules/context/reranker-stage.ts'] = noSecondFence['apps/core/src/modules/context/reranker-stage.ts'].replace(
    'this.recheck(input.recheckEligibility);\n',
    '',
  );
  assert.equal(reranker(noSecondFence).exactGrantAndEligibilityFence, false);

  const noInputScope = fixture();
  noInputScope['apps/core/src/modules/context/reranker-stage.ts'] = noInputScope['apps/core/src/modules/context/reranker-stage.ts'].replace(
    'expected.inputPermissions.every()',
    '',
  );
  assert.equal(reranker(noInputScope).exactGrantAndEligibilityFence, false);

  const fullSnapshotRecheck = fixture();
  fullSnapshotRecheck['apps/core/src/modules/context/worker/context-worker-protocol.ts'] += '\nselectedAtMs: z.number();';
  assert.equal(reranker(fullSnapshotRecheck).exactGrantAndEligibilityFence, false);

  const noOwnerFence = fixture();
  noOwnerFence['apps/core/src/modules/context/worker/context-worker-selection.ts'] = noOwnerFence[
    'apps/core/src/modules/context/worker/context-worker-selection.ts'
  ].replace('owner.context_watermark !== request.contextWatermark;', '');
  assert.equal(reranker(noOwnerFence).exactGrantAndEligibilityFence, false);

  const providerOrder = fixture();
  providerOrder['apps/core/src/adapters/remote-model/openai-compatible-reranker-adapter.ts'] = providerOrder[
    'apps/core/src/adapters/remote-model/openai-compatible-reranker-adapter.ts'
  ].replace('right.relevance_score - left.relevance_score;', '0;');
  assert.equal(reranker(providerOrder).opaqueRemoteContract, false);

  const duplicateCanonicalOwner = fixture();
  duplicateCanonicalOwner['apps/core/src/modules/context/retrieval-rerank-receipt.ts'] = 'JSON.stringify({ receipt });';
  assert.equal(reranker(duplicateCanonicalOwner).opaqueRemoteContract, false);

  const unavailableWrapper = fixture();
  unavailableWrapper['apps/control-center/src/features/settings/ModelRolesPanel.tsx'] += '\n<ModelRoleUnavailableCard />';
  assert.equal(reranker(unavailableWrapper).webAndNoFallback, false);
});

function satisfyContractShape(value) {
  if (Array.isArray(value)) return value.map(satisfyContractShape);
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, satisfyContractShape(child)]));
  }
  return true;
}

function completedModelFixture() {
  return {
    'db/global-migrations/0024_remote_reranker.sql': [
      "model_role TEXT NOT NULL CHECK (model_role IN ('LLM', 'EMBEDDING', 'RERANKER'));",
      'rerank_state TEXT NOT NULL;',
      "SELECT 'UNAVAILABLE_HISTORICAL';",
      'UPDATE sl_schema_metadata SET schema_version = 24;',
    ].join('\n'),
    'apps/core/src/modules/context/reranker-stage.ts': [
      'freezeModelInputPermissions(); modelInputPermissionsCurrent(); expected.inputPermissions.every();',
      'this.recheck(input.recheckEligibility);',
      'this.recheck(input.recheckEligibility);',
      'canonicalJson({ candidateDigest });',
    ].join('\n'),
    'apps/core/src/modules/context/worker/context-worker-protocol.ts': "kind: z.literal('RECHECK');",
    'apps/core/src/modules/context/worker/context-worker-selection.ts': [
      'recheckContextCandidateSelection();',
      'owner.watermark !== request.cognitionWatermark;',
      'owner.context_watermark !== request.contextWatermark;',
      'exactCandidateRefsEligible();',
    ].join('\n'),
    'apps/core/src/modules/context/hybrid-retrieval-selector.ts': 'recheckEligibility: () => worker.recheck();',
    'apps/core/src/adapters/remote-model/openai-compatible-reranker-adapter.ts': [
      'postRemoteModelJson();',
      'MODEL_IDENTITY_DRIFT;',
      'returnedAliases.some((alias) => !aliases.has(alias));',
      'right.relevance_score - left.relevance_score;',
    ].join('\n'),
    'apps/core/src/modules/context/retrieval-rerank-receipt.ts': 'canonicalJson({ receipt });',
    'apps/core/src/adapters/loopback-http/user-control-routes.ts': "segment: 'reranker';",
    'apps/control-center/src/features/settings/ModelRolesPanel.tsx': '<ModelProfileCard role="RERANKER" />',
    'apps/control-center/src/i18n/model-settings.ts': 'settingsRerankerGrantRequired',
    'apps/control-center/src/app/retrieval-degradation.ts': 'DISABLED_PROVENANCE RERANK_MESSAGES[trace.rerankState]',
    'apps/core/src/adapters/sqlite/retained-uninstall-repository.ts': [
      'FROM uc_credential_cleanup_operations',
      'modelProfileCredentialService(row.model_role)',
      "owner_kind IN ('MODEL_PROFILE', 'AGENT_BINDING')",
    ].join('\n'),
  };
}

test('model settings analysis follows the split copy owner and submitted profile snapshot', () => {
  const fixture = () => ({
    'apps/core/src/adapters/loopback-http/user-control-routes.ts': [
      'MODEL_PROFILE_ROUTES',
      "segment: 'embedding'",
      "segment: 'reranker'",
      "app.get('/api/v1/model-profiles'",
      'vector-index/rebuild',
    ].join('\n'),
    'apps/core/src/adapters/loopback-http/data-lifecycle-routes.ts': 'assertModelProcessingProfile(options.userControl.listCognitionModelProfiles(), scope);',
    'apps/core/src/application/model-processing-authorization.ts':
      'modelDestinationFingerprint(profile.destination); modelPurposesForProfileRole(profile.role);',
    'apps/core/src/application/model-profiles.ts': 'modelPurposesForProfileRole(profile.role);',
    'apps/core/src/modules/user-control/model-purpose-catalog.ts':
      "JUDGMENT_STANDARD_EXTRACTION: { owner: 'CG', roles: ['LLM'] }; EMBEDDING_INDEX: { owner: 'CT', roles: ['EMBEDDING'] }; RERANK: { owner: 'CT', roles: ['RERANKER'] };",
    'apps/control-center/src/api/model-profile-client.ts': 'modelProfilesOverview(); saveModelProfile();',
    'apps/control-center/src/features/settings/SettingsPage.tsx': '<ModelRolesPanel />',
    'apps/control-center/src/features/settings/ModelRolesPanel.tsx': '<ModelProfileCard role="EMBEDDING" /><ModelProfileCard role="RERANKER" />',
    'apps/control-center/src/features/settings/ModelProfileCard.tsx': [
      'destination.host',
      'REMOTE_GRANTS[role].some',
      'modelRole: role',
      "purpose: 'JUDGMENT_STANDARD_EXTRACTION'; purpose: 'EMBEDDING_INDEX'; purpose: 'EMBEDDING_QUERY';",
      'modelPurpose: purpose',
      'destinationFingerprint: submitted.profile.destinationFingerprint',
      "rebuildVectorIndex(); vectorStatus?.readiness !== 'BUILDING'; settingsEmbeddingVectorFailure;",
    ].join('\n'),
    'apps/control-center/src/i18n/model-settings.ts': 'settingsRerankerGrantRequired settingsEmbeddingDescription',
    'apps/control-center/src/app/retrieval-degradation.ts': 'RERANK_MESSAGES[trace.rerankState]',
  });
  const contract = (files) => analyzeSourceContract(files, () => true);
  const baseline = contract(fixture());
  assert.equal(baseline.modelRoleContract.part2.webSurface, true);
  assert.equal(baseline.modelDataUseContract.httpWeb, true);
  assert.equal(baseline.embeddingVectorContract.httpWeb, true);
  assert.equal(baseline.rerankerContract.webAndNoFallback, true);

  const missingSplitOwner = fixture();
  delete missingSplitOwner['apps/control-center/src/i18n/model-settings.ts'];
  assert.equal(contract(missingSplitOwner).modelRoleContract.part2.webSurface, false);
  assert.equal(contract(missingSplitOwner).embeddingVectorContract.httpWeb, false);
  assert.equal(contract(missingSplitOwner).rerankerContract.webAndNoFallback, false);

  const mixedProfileSnapshot = fixture();
  mixedProfileSnapshot['apps/control-center/src/features/settings/ModelProfileCard.tsx'] = mixedProfileSnapshot[
    'apps/control-center/src/features/settings/ModelProfileCard.tsx'
  ].replace('submitted.profile.destinationFingerprint', 'profile.destinationFingerprint');
  assert.equal(contract(mixedProfileSnapshot).modelDataUseContract.httpWeb, false);

  const missingJudgmentPurpose = fixture();
  missingJudgmentPurpose['apps/core/src/modules/user-control/model-purpose-catalog.ts'] = missingJudgmentPurpose[
    'apps/core/src/modules/user-control/model-purpose-catalog.ts'
  ].replace("JUDGMENT_STANDARD_EXTRACTION: { owner: 'CG', roles: ['LLM'] }; ", '');
  assert.equal(contract(missingJudgmentPurpose).modelDataUseContract.httpWeb, false);

  const noHttpAuthorization = fixture();
  noHttpAuthorization['apps/core/src/adapters/loopback-http/data-lifecycle-routes.ts'] = '';
  assert.equal(contract(noHttpAuthorization).modelDataUseContract.httpWeb, false);

  const noCurrentProfilePurpose = fixture();
  noCurrentProfilePurpose['apps/core/src/application/model-processing-authorization.ts'] = 'modelDestinationFingerprint(profile.destination);';
  assert.equal(contract(noCurrentProfilePurpose).modelDataUseContract.httpWeb, false);
});

function modelContractFailures(files, maximumMigrationVersion = 32) {
  const analysis = analyzeRepository(p1r09Fixture());
  analysis.migrations.active = Array.from({ length: maximumMigrationVersion }, (_, index) => ({
    family: 'global-migrations',
    path: `db/global-migrations/${String(index + 1).padStart(4, '0')}_fixture.sql`,
    version: index + 1,
  }));

  const analyzedContract = analyzeSourceContract(files, () => true);
  for (const key of [
    'scopeV2Contract',
    'representationContract',
    'officeWorker',
    'directoryContract',
    'historyContract',
    'exportContract',
    'modelRoleContract',
    'modelDataUseContract',
    'embeddingVectorContract',
    'hybridRetrievalContract',
    'rerankerContract',
  ]) {
    analysis.performance.sourceContract[key] = satisfyContractShape(analysis.performance.sourceContract[key]);
  }
  analysis.performance.sourceContract.embeddingVectorContract.terminalCredentialOwnership =
    analyzedContract.embeddingVectorContract.terminalCredentialOwnership;
  analysis.performance.sourceContract.rerankerContract = analyzedContract.rerankerContract;
  return validateAnalysis(analysis);
}

test('aggregate validator consumes every reranker and terminal credential ownership bit at its migration phase', () => {
  assert.deepEqual(modelContractFailures(completedModelFixture()), []);

  const noRerankerMigration = completedModelFixture();
  noRerankerMigration['db/global-migrations/0024_remote_reranker.sql'] = noRerankerMigration['db/global-migrations/0024_remote_reranker.sql'].replace(
    'schema_version = 24',
    'schema_version = 23',
  );
  assert.deepEqual(modelContractFailures(noRerankerMigration), ['reranker: 0024 migration contract regressed']);
  assert.deepEqual(modelContractFailures(noRerankerMigration, 23), []);

  const noSecondFence = completedModelFixture();
  noSecondFence['apps/core/src/modules/context/reranker-stage.ts'] = noSecondFence['apps/core/src/modules/context/reranker-stage.ts'].replace(
    'this.recheck(input.recheckEligibility);\n',
    '',
  );
  assert.deepEqual(modelContractFailures(noSecondFence), ['reranker: exact grant or final eligibility fence regressed']);

  const noCanonicalReceipt = completedModelFixture();
  noCanonicalReceipt['apps/core/src/modules/context/retrieval-rerank-receipt.ts'] = 'JSON.stringify({ receipt });';
  assert.deepEqual(modelContractFailures(noCanonicalReceipt), ['reranker: opaque remote response or canonical receipt contract regressed']);

  const fallbackWrapper = completedModelFixture();
  fallbackWrapper['apps/control-center/src/features/settings/ModelRolesPanel.tsx'] += '\n<ModelRoleUnavailableCard />';
  assert.deepEqual(modelContractFailures(fallbackWrapper), ['reranker: Web composition or no-fallback contract regressed']);

  const noTerminalCredentialQuery = completedModelFixture();
  noTerminalCredentialQuery['apps/core/src/adapters/sqlite/retained-uninstall-repository.ts'] = noTerminalCredentialQuery[
    'apps/core/src/adapters/sqlite/retained-uninstall-repository.ts'
  ].replace('FROM uc_credential_cleanup_operations', 'FROM omitted_cleanup_owner');
  assert.deepEqual(modelContractFailures(noTerminalCredentialQuery), ['installation: retained uninstall terminal credential cleanup ownership regressed']);
  assert.deepEqual(modelContractFailures(noTerminalCredentialQuery, 29), []);
});
