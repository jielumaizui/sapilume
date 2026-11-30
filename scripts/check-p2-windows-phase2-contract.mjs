import { readFileSync } from 'node:fs';
import { join } from 'node:path';

export function checkP2WindowsPhase2Contract(root, fail) {
  const read = (path) => readFileSync(join(root, path), 'utf8');
  const requireText = (source, text, detail) => {
    if (!source.includes(text)) fail(detail);
  };
  const processLock = read('apps/core/src/composition/process-directory-lock.ts');
  requireText(processLock, 'processIdentity', 'process lock does not bind PID incarnation');
  requireText(processLock, 'durability.windowsProcessIdentity(', 'process lock does not consume the native Windows process identity owner');
  requireText(processLock, "(process.platform === 'win32' && value.pid! > 4294967295) ||", 'persisted lock owner accepts a non-DWORD pid on Windows');
  requireText(processLock, "'/bin/ps'", 'POSIX process identity owner is absent');
  if (/powershell\.exe|Get-CimInstance|wmic|cmd\.exe/u.test(processLock)) fail('process lock regained an external Windows process identity owner');
  const nativeProcess = read('packages/agent-connector-bridge/native/secure_files_windows_process.cc');
  requireText(nativeProcess, 'OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | SYNCHRONIZE, FALSE, pid)', 'waitable limited-query handle absent');
  requireText(nativeProcess, 'GetProcessTimes(', 'Windows process identity does not read the process creation time');
  requireText(nativeProcess, 'WaitForSingleObject(process.get(), 0)', 'Windows process identity does not wait on the process handle');
  requireText(nativeProcess, 'WAIT_TIMEOUT', 'Windows process identity does not treat WAIT_TIMEOUT as alive');
  requireText(nativeProcess, 'CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0)', 'native Windows parent-process owner is absent');
  requireText(nativeProcess, 'QueryFullProcessImageNameW(', 'native Windows executable-image owner is absent');
  if (/GetExitCodeProcess|STILL_ACTIVE/u.test(nativeProcess)) fail('Windows process identity regained exit-code liveness (259 is a real exit code)');
  const nativeTypes = read('packages/agent-connector-bridge/src/secure-native-files.ts');
  requireText(nativeTypes, 'windowsProcessIdentity(pid: number): string | null', 'native Windows process identity type is absent');
  requireText(nativeTypes, 'windowsProcessRecord(pid: number): WindowsProcessRecord | null', 'native Windows process record type is absent');
  const nativeApi = read('packages/agent-connector-bridge/native/secure_files.cc');
  requireText(nativeApi, '"windowsProcessIdentity"', 'native Windows process identity is not registered');
  requireText(nativeApi, '"windowsProcessRecord"', 'native Windows process record is not registered');
  requireText(
    read('packages/agent-connector-bridge/binding.gyp'),
    'native/secure_files_windows_process.cc',
    'Windows process identity translation unit is not built',
  );
  requireText(
    read('scripts/p2-windows-shared-preflight.mjs'),
    "'src/composition/windows-process-identity.test.ts'",
    'identity equivalence test outside shared preflight',
  );
  requireText(read('apps/core/src/composition/native-lock-durability.ts'), 'secureNativeFiles.windowsProcessIdentity(pid)', 'Core bypasses native owner');
  const codexHostProcess = read('apps/codex-connector/src/codex-host-process.ts');
  const windowsProcessMarkerProbe = read('apps/core/src/adapters/codex/platform/windows-process-identity.ts');
  requireText(codexHostProcess, 'secureNativeFiles.windowsProcessRecord(pid)', 'Codex host identity bypasses the native Windows record owner');
  requireText(windowsProcessMarkerProbe, 'secureNativeFiles.windowsProcessIdentity(pid)', 'Codex session watcher bypasses the native Windows identity owner');
  if (/powershell\.exe|Get-CimInstance|Win32_Process/u.test(`${codexHostProcess}\n${windowsProcessMarkerProbe}`)) {
    fail('a production Codex process identity path regained a PowerShell/CIM owner');
  }
  const coreClient = read('packages/agent-connector-bridge/src/core-client.ts');
  requireText(coreClient, 'function loopbackJson(', 'content-free discovery has no single node:http owner');
  const businessRequest = coreClient.match(/  private async request\([\s\S]*?\n  \}/u)?.[0] ?? '';
  requireText(businessRequest, 'const response = await verifiedLoopbackJson({', 'connector request bypasses the shared verified connection owner');
  requireText(businessRequest, 'runtimeId: this.runtimeId,', 'connector drops its frozen descriptor epoch');
  if (/fetch\(|this\.platform|loopbackJson\(/u.test(businessRequest)) fail('connector regained an independent or platform-specific sensitive sender');
  const verifiedExchange = coreClient.match(/export async function verifiedLoopbackJson\([\s\S]*?\n\}(?=\r?\n|$)/u)?.[0] ?? '';
  requireText(verifiedExchange, "const socket = createConnection({ host: '127.0.0.1', port: input.port });", 'verified exchange has no owned socket');
  requireText(verifiedExchange, 'requestOnLoopbackSocket({\n      ...value,\n      socket,', 'exchange loses the owned socket identity');
  requireText(verifiedExchange, 'const health = await request({', 'health bypasses the owned socket');
  requireText(verifiedExchange, 'return request(prepared);', 'sensitive request bypasses the verified socket');
  requireText(verifiedExchange, 'const deadlineAtMs = performance.now() + timeoutMs;', 'exchange lost its absolute monotonic deadline');
  requireText(verifiedExchange, 'socket.destroyed || performance.now() >= deadlineAtMs', 'prepare can outlive its original deadline');
  if ((verifiedExchange.match(/createConnection\(/gu) ?? []).length !== 1) fail('verified exchange permits a replacement connection');
  const launcher = read('apps/core/src/composition/control-center-launcher.ts');
  requireText(launcher, 'await verifiedLoopbackJson({', 'launcher bypasses the shared verified connection owner');
  requireText(launcher, 'port: runtime.port,\n      runtimeId: runtime.runtimeId,', 'launcher drops its descriptor epoch');
  if (/httpRequest|fetch\(|process\.platform/u.test(launcher)) fail('launcher regained a duplicate platform transport');
  const runtimeIdentityVerification = coreClient.match(/async function verifyRuntimeIdentity\([\s\S]*?\n\}/u)?.[0] ?? '';
  requireText(
    runtimeIdentityVerification,
    "const response = await loopbackJson({ port: descriptor.port, method: 'GET', path: '/health/live', headers: {}, timeoutMs });",
    'runtime discovery bypasses the content-free node:http probe',
  );
  requireText(coreClient, 'const platform = options.platform ?? process.platform;', 'data-root platform seam lost its production default');
  if (
    [
      'windowsVerifiedLoopbackJson',
      'windowsLoopbackJson',
      'requestOnWindowsLoopbackSocket',
      'windows-loopback-connection',
      'readBoundedJsonResponse',
      'private readonly platform:',
    ].some((retired) => coreClient.includes(retired))
  ) {
    fail('obsolete platform-specific transport remains');
  }
  const exportTarget = read('apps/core/src/composition/export-target.ts');
  const targetDiscipline = read('apps/core/src/composition/fs-target-discipline.ts');
  const fileSync = targetDiscipline.match(/export function fsyncFile\([\s\S]*?\n\}/)?.[0] ?? '';
  requireText(fileSync, 'secureNativeFiles.syncRegularFile(path)', 'export staging fsync bypasses the native owner');
  if (fileSync.includes('O_RDONLY')) fail('export staging fsync reopens a read-only handle that Windows rejects');
  requireText(
    read('apps/core/src/composition/export-composer.ts'),
    "fsyncDirectory, fsyncFile, sameDirectory } from './fs-target-discipline.js'",
    'export does not use the shared file durability owner',
  );
  requireText(exportTarget, 'const relative = posix.join(subdirectory, fileName);', 'export manifest paths are not portable POSIX paths');
  requireText(
    read('apps/core/src/composition/lifecycle-operation-artifact-parent.ts'),
    'for (let depth = 1; depth < parentComponents.length; depth += 1)',
    'lifecycle operation artifact leaves nested intermediate directories unsealed on Windows',
  );
  const generation = read('apps/core/src/composition/data-generation-materializer.ts');
  if ((generation.match(/sealWindowsOwnerOnlyPath\(join\(dataDir, 'data-generation-owner\.scj1'\), false\)/gu) ?? []).length !== 1) {
    fail('data generation owner file is not sealed through one resume-safe Windows owner');
  }
  requireText(
    read('apps/core/src/composition/lifecycle-owned-artifact-cleanup.ts'),
    'WINDOWS_SQLITE_SIDECAR_SUFFIXES.map((suffix) => () => {',
    'lifecycle data generation cleanup does not adopt the exact SQLite sidecars on Windows',
  );
  requireText(
    read('packages/agent-connector-bridge/native/secure_files_windows_owner.cc'),
    [
      '    if (snapshot.links != 1) {',
      '      throw_error(env, "WINDOWS_OWNER_ONLY_DACL_INVALID", "owner-only file must have exactly one link: " + path);',
    ].join('\n'),
    'Windows owner-only sealing can rewrite the DACL of a hard-linked foreign file',
  );
  requireText(
    read('apps/core/src/composition/portable-restore-read-pass.ts'),
    'inventory.discard()',
    'portable restore read pass leaks inventory journal handles on failure',
  );
  const legacyGeneration = read('apps/core/src/composition/legacy-data-generation-materializer.ts');
  if ((legacyGeneration.match(/sealWindowsOwnerOnlyPath\(databasePath, false\)/gu) ?? []).length !== 2) {
    fail('legacy-copied database is not sealed on both backup failure and validation paths');
  }
  requireText(
    read('apps/core/src/adapters/codex/codex-plugin-probe.ts'),
    'parseToml(configContent, { maxDepth: 64, integersAsBigInt: true })',
    'Windows Codex registration parsing bypasses bounded complete TOML parsing',
  );
  requireText(
    read('apps/core/src/adapters/codex/codex-plugin-template.ts'),
    'content.replaceAll(placeholder, JSON.stringify(resolveValue(layout)).slice(1, -1))',
    'Codex marketplace render does not JSON-escape placeholder values',
  );
  requireText(
    read('.github/workflows/p2-windows-reusable.yml'),
    'SAPILUME_WINDOWS_CI_SUITE: ${{ inputs.suite }}',
    'Windows Agent integration tests are not bound to their exact CI suite',
  );
  const reusable = read('.github/workflows/p2-windows-reusable.yml');
  requireText(reusable, "PLAYWRIGHT_BROWSERS_PATH = Join-Path $env:RUNNER_TEMP 'sapilume-playwright-browsers'", 'browser cache can escape the runner root');
  requireText(reusable, "if: inputs.suite == 'core-lifecycle'", 'Playwright browser installation is not scoped to core lifecycle');
  requireText(reusable, "'--', 'exec', 'playwright', 'install', 'chromium'", 'core lifecycle does not install its pinned Playwright browser');
  requireText(reusable, 'scripts/p2-windows-browser-receipt.mjs --output $receipt', 'installed Playwright browser has no inventory owner');
  const ciReceipt = read('scripts/p2-windows-ci-receipt.mjs');
  const agentEvidence = read('scripts/p2-windows-agent-installation-evidence.mjs');
  const ciContract = read('scripts/p2-windows-ci-contract.mjs');
  const ciSuite = read('scripts/p2-windows-ci-suite.mjs');
  requireText(ciReceipt, "input.suite === 'core-lifecycle'", 'core lifecycle receipt does not require the browser inventory');
  requireText(
    ciReceipt,
    "schema: 'P2_WINDOWS_CI_RECEIPT_V8'",
    'Windows CI receipt does not project its browser, Agent, process-owner, and test-filter contracts',
  );
  requireText(ciReceipt, 'verifyWindowsCiSuiteTestFilterReceipt(', 'Windows receipt does not reverify the dispatched test-filter denominator');
  requireText(ciReceipt, 'testFilterFileCount: testFilters?.fileCount ?? null', 'Windows receipt omits the resolved test-filter count');
  requireText(ciReceipt, 'testFilterFilesSha256: testFilters?.inventorySha256 ?? null', 'Windows receipt omits the test-filter inventory digest');
  requireText(ciContract, 'resolveWindowsCiSuiteTestFiles(', 'Windows suite contract does not resolve each explicit test filter');
  requireText(ciContract, 'if (requireTracked && files.length > 0)', 'Windows suite dispatch no longer requires Git-tracked test filters');
  requireText(ciSuite, 'writeWindowsCiSuiteTestFilterReceipt(', 'Windows suite dispatch does not persist its resolved test-filter denominator');
  if (ciSuite.indexOf('writeWindowsCiSuiteTestFilterReceipt(') > ciSuite.indexOf('createP2GateRuntime({')) {
    fail('Windows suite writes its test-filter denominator after command dispatch begins');
  }
  requireText(ciReceipt, 'windowsRunnerArchitecture(input.runner) !== process.arch', 'Windows receipt does not bind runner label to the tested architecture');
  requireText(ciReceipt, 'nodeHeadersArtifactSha256: NODE_HEADERS_ARTIFACT.sha256', 'Windows receipt omits the verified headers artifact');
  requireText(ciReceipt, 'nodeImportLibraryArtifactSha256: nodeImportLibraryArtifact.sha256', 'Windows receipt omits the verified node.lib artifact');
  requireText(ciReceipt, 'WINDOWS_CI_CELLS.includes(suite)', 'Windows receipt bypasses the canonical eight-cell owner');
  requireText(ciContract, "WINDOWS_SHARED_PREFLIGHT_SUITE = 'shared-preflight'", 'Windows receipt rejects the shared preflight cell');
  requireText(
    agentEvidence,
    'marker.sourceInventorySha256 !== expected.inventoryDigest ||',
    'Windows CI receipt does not bind both the descriptor and complete committed Agent inventory',
  );
  requireText(agentEvidence, 'marker.sourceIdentity !== expected.sourceIdentity', 'Windows CI receipt does not bind the committed Agent source identity');
  requireText(agentEvidence, 'relativeExecutable.startsWith(`..${sep}`)', 'Windows CI receipt does not confine the Agent executable to its pinned cell');
  requireText(agentEvidence, 'installedAgentTreeInventory(prefix)', 'Windows CI receipt does not recompute the complete installed dependency tree');
  requireText(
    agentEvidence,
    'JSON.stringify(marker.executableIdentity) !== JSON.stringify(actualExecutable)',
    'Windows CI receipt does not rebind installed executable bytes',
  );
  requireText(ciReceipt, 'verifyWindowsCellProcessCleanupReceipt(', 'Windows CI receipt can be written before Job Object cleanup');
  requireText(ciReceipt, 'writeSync(descriptor, bytes) !== bytes.length', 'Windows CI receipt can accept a short evidence write');
  const cellProcessOwner = read('scripts/p2-windows-cell-process-owner.ps1');
  const jobProcessOwner = read('scripts/p2-windows-job-process-owner.cs');
  const cellProcessFinalizer = read('scripts/p2-windows-cell-process-finalizer.mjs');
  requireText(jobProcessOwner, 'CREATE_SUSPENDED', 'Windows cell workload starts before its Job Object assignment');
  if (
    jobProcessOwner.indexOf('AssignProcessToJobObject(job, processInformation.hProcess)') >= jobProcessOwner.indexOf('ResumeThread(processInformation.hThread)')
  ) {
    fail('Windows cell workload can create descendants before Job Object ownership');
  }
  requireText(jobProcessOwner, 'JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE', 'Windows cell owner does not fail closed when its wrapper exits');
  requireText(jobProcessOwner, 'Environment.FailFast("P2_WINDOWS_JOB_OWNER_WATCHDOG_EXPIRED")', 'Windows cell owner has no hard owner/query watchdog');
  requireText(cellProcessFinalizer, 'activeAfterCleanup !== 0', 'Windows cell finalizer accepts a nonempty Job Object');
  requireText(cellProcessFinalizer, 'requiredStagesComplete !== true', 'Windows cell finalizer can mint a formal receipt from an incomplete stage set');
  requireText(reusable, '- name: Finalize canonical process owners', 'Windows workflow has no canonical process finalizer');
  requireText(reusable, "steps.cleanup.outcome == 'success'", 'Windows formal receipt is not gated by cleanup PASS');
  if (/Get-CimInstance|Win32_Process|ExecutablePath|CommandLine/u.test(`${cellProcessOwner}\n${cellProcessFinalizer}`)) {
    fail('Windows cell cleanup regained a pathname or CIM process oracle');
  }
  requireText(
    read('apps/core/src/test-support/windows-agent-cell.ts'),
    'if (probe.activeSuite !== undefined) {',
    'Windows Agent cell ownership can be overridden by an ambient foreign CLI',
  );
  requireText(
    read('apps/core/src/test-support/windows-agent-cell.ts'),
    'return probe.activeSuite === agent ? Object.freeze({ executable }) : null;',
    'Windows Agent cell re-resolves a command after validating its pinned executable',
  );
  const codexRealAppServer = read('apps/core/src/adapters/codex/codex-app-server-real.integration.test.ts');
  requireText(codexRealAppServer, "process.env['SAPILUME_WINDOWS_CI_SUITE'] === 'codex'", 'real Codex app-server is not bound to the matching Windows cell');
  requireText(codexRealAppServer, "windowsAgentCellCommand('codex')", 'real Codex app-server bypasses the descriptor-bound executable');
  requireText(codexRealAppServer, 'if (formalCodexCell && cellCommand === null)', 'real Codex app-server can skip a missing matching-cell command');
  requireText(codexRealAppServer, 'executable: cellCommand.executable', 'real Codex app-server falls back to the ambient Windows command');
  requireText(
    codexRealAppServer,
    'processLifecycle: createCodexPlatformPolicy().processLifecycle',
    'real Codex app-server bypasses the Windows lifecycle owner',
  );
  const codexWindowsCi = read('apps/core/src/adapters/codex/codex-windows-ci.integration.test.ts');
  requireText(codexWindowsCi, "process.env['SAPILUME_WINDOWS_CI_SUITE'] === 'codex'", 'Codex Windows integration is not bound to its formal cell');
  requireText(
    codexWindowsCi,
    "const cellCommand = formalCodexCell ? windowsAgentCellCommand('codex') : null;",
    'Codex Windows integration can resolve an ambient executable outside its formal cell',
  );
  requireText(codexWindowsCi, 'if (formalCodexCell && cellCommand === null)', 'Codex Windows integration can skip a missing matching-cell command');
  requireText(
    codexWindowsCi,
    "expect(initial.cli).toEqual({ version: '0.146.0', error: null });",
    'Codex Windows integration does not prove the exact pinned CLI',
  );
  requireText(codexWindowsCi, 'const completion = new CliProcessRunner().run({', 'Codex Windows integration bypasses the canonical CLI lifecycle');
  requireText(
    codexWindowsCi,
    'function observeRunCompletion<T>(run: Promise<T>)',
    'Codex Windows integration can defer a rejected CLI completion until marker timeout',
  );
  requireText(
    codexWindowsCi,
    '(error: unknown): RunOutcome<T> => (observed = { ok: false, error })',
    'Codex Windows integration leaves a rejected CLI completion unobserved',
  );
  requireText(codexWindowsCi, 'async function requireRunResult<T>', 'Codex Windows integration ignores a rejected formal workload result');
  requireText(
    codexWindowsCi,
    'function assertExpectedFormalCliSettlement(result: CliProcessResult)',
    'Codex Windows integration has no typed distinction between an intentional stop and cleanup failure',
  );
  requireText(codexWindowsCi, 'const result = await requireRunResult(observation);', 'Codex Windows integration bypasses the observed workload outcome');
  requireText(codexWindowsCi, 'assertExpectedFormalCliSettlement(result);', 'Codex Windows integration accepts a resolved cleanup failure');
  requireText(
    codexWindowsCi,
    'await expect(settleWithin(observation.settled, 500)).resolves.toEqual({ ok: false, error: failure });',
    'Codex Windows integration has no bounded adverse proof for rejected workload completion',
  );
  requireText(
    codexWindowsCi,
    'await expect(settleWithin(requireRunResult(observation), 500)).rejects.toBe(failure);',
    'Codex Windows integration has no immediate rejection proof at the formal result consumer',
  );
  if (codexWindowsCi.includes('void completion.then(() =>')) {
    fail('Codex Windows integration recreated a delayed or unhandled completion rejection window');
  }
  if (/\bspawn\(|terminateWindowsProcessTree/u.test(codexWindowsCi)) {
    fail('Codex Windows integration regained a second process lifecycle owner');
  }
  requireText(
    read('apps/core/src/adapters/hermes/hermes-windows-ci.integration.test.ts'),
    'new FileHermesPluginProbe(pluginDir, expectation, {\n        executable: cellCommand!.executable,',
    'Hermes final Windows plugin probe falls back to an ambient executable',
  );
}
