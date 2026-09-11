import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

function source(relative: string): string {
  return readFileSync(new URL(relative, import.meta.url), 'utf8');
}

describe('Office worker platform owners', () => {
  it('keeps the baseline pool and sandbox free of Windows production state', () => {
    const pool = source('../modules/source-evidence/office-worker-pool.ts');
    const sandbox = source('../modules/source-evidence/office-worker-sandbox.ts');
    for (const text of [pool, sandbox]) {
      expect(text).not.toMatch(/win32|WindowsOffice|windows-office|secure-native|cleanupFailed|recoveryCleanupPending|ROLLBACK_FAILED/u);
    }
  });

  it('contains Windows behavior in one composition strategy and one explicit owner', () => {
    const composition = source('../composition/office-parse-worker-pool-composition.ts');
    const owner = [
      source('../modules/source-evidence/windows-office-worker-pool.ts'),
      source('../modules/source-evidence/windows-office-worker-artifacts.ts'),
      source('../modules/source-evidence/windows-office-worker-child.ts'),
    ].join('\n');
    expect(composition).toContain("process.platform !== 'win32'");
    expect(composition).toContain('new OfficeParseWorkerPool');
    expect(composition).toContain('new WindowsOfficeParseWorkerPool');
    expect(owner).not.toContain('process.platform');
    expect(owner).not.toMatch(/cleanupFailed|recoveryCleanupPending/u);
    expect(owner).toContain("state: 'PROFILE_AND_WORKSPACE' | 'LEDGER_ONLY'");
    expect(owner).toContain("from '@sapilume/agent-connector-bridge/secure-native-files'");
    expect(owner).toContain('if (isWindowsOfficeSandboxRollbackFailure(failure))');
    expect(owner).not.toContain("'WINDOWS_OFFICE_SANDBOX_ROLLBACK_FAILED'");
    expect(owner).toContain('pinLauncher: (pid: number) => WindowsOfficeLauncherPin | null');
    expect(owner).toContain('settleLauncher: (handle: object, timeoutMs: number) => boolean');
    expect(owner).toContain('settlement.nativeReaped = owner.settleLauncher(settlement.launcher.handle, 0)');
    expect(owner).toContain('if (settlement.nativeReaped && settlement.ipcDisconnected) finish();');
    expect(owner).not.toMatch(/exitCode|signalCode/u);
    expect(composition).toContain('pinWindowsOfficeSandboxProcess(pid, process.pid, defaultWindowsOfficeSandboxLauncherPath)');
    expect(composition).toContain('settleWindowsOfficeSandboxProcess(handle, timeoutMs) !== null');
  });

  it('pins the exact native launcher handle and closes every inherited launcher owner before artifact cleanup', () => {
    const native = source('../../../../packages/agent-connector-bridge/native/secure_files_windows_office_sandbox.cc');
    const launcher = source('../../../../packages/agent-connector-bridge/native/windows_office_sandbox_launcher.cc');
    const nativeCi = source('../../../../packages/agent-connector-bridge/src/windows-office-sandbox.windows-ci.integration.test.ts');
    expect(native).toContain('OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_TERMINATE | SYNCHRONIZE');
    expect(native).toContain('exact_process_parent(env, pid, parent_pid)');
    expect(native).toContain('exact_process_image(env, process.get(), pid, wide_launcher_path)');
    expect(native).toContain('CompareFileTime(&created, &launcher_created) < 0');
    expect(native).toContain('WaitForSingleObject(pin->process.get(), static_cast<DWORD>(raw_timeout))');
    expect(native).toContain('GetExitCodeProcess(pin->process.get(), &exit_code)');
    expect(native).toContain('settle_office_process_pin(env, pin, kOfficeSandboxCleanupFailed)');
    expect(launcher).toContain('PROC_THREAD_ATTRIBUTE_HANDLE_LIST');
    expect(launcher).toContain('_close(channel_fd) == 0');
    expect(launcher).toContain("WaitForSingleObject(process, 5'000)");
    expect(launcher).toContain('OFFICE_SANDBOX_PROCESS_UNSETTLED');
    expect(launcher).not.toContain('WaitForSingleObject(process.hProcess, INFINITE)');
    expect(nativeCi).toContain("stream.on('error', error)");
    expect(nativeCi).toContain("stream.off('error', error)");
    expect(nativeCi).not.toContain("process.kill(pid, 'SIGKILL')");
    expect(nativeCi).toContain("fixture.child = launch('pre-ready exact-termination sandbox launcher')");
  });

  it('keeps Office retirement classification in the Windows Office owner', () => {
    const owner = source('../modules/source-evidence/windows-office-worker-pool.ts');
    const lifecycle = source('../composition/windows-core-stack-lifecycle.ts');
    expect(owner).toContain('export function isOfficeWorkerRetirementFailure');
    expect(owner).toContain('return error instanceof OfficeWorkerRetirementFailure;');
    expect(lifecycle).toContain("from '../modules/source-evidence/windows-office-worker-pool.js'");
    expect(lifecycle).toContain('isOfficeWorkerRetirementFailure(error)');
    expect(lifecycle).not.toContain('OFFICE_WORKER_RETIREMENT_FAILED');
  });

  it('gives every Windows Office owned-path removal a bounded scheduler-release budget', () => {
    const policy = 'WINDOWS_OFFICE_OWNED_PATH_REMOVE_OPTIONS';
    const pool = source('../modules/source-evidence/windows-office-worker-pool.ts');
    const artifacts = source('../modules/source-evidence/windows-office-worker-artifacts.ts');
    expect(artifacts).toContain(`export const ${policy} = { recursive: true, force: true, maxRetries: 5, retryDelay: 100 } as const;`);
    for (const owner of [pool, artifacts]) {
      const removals = owner.split('\n').filter((line) => /\b(?:rm|rmSync)\(/u.test(line));
      expect(removals.length).toBeGreaterThan(0);
      expect(removals.every((line) => line.includes(policy))).toBe(true);
    }
  });

  it('uses an explicit Windows worker handshake without a shared platform branch', () => {
    const entry = source('../modules/source-evidence/worker/office-worker-entry.ts');
    const parsers = source('../modules/source-evidence/worker/office-worker-parsers.ts');
    const protocol = source('../modules/source-evidence/worker/office-worker-protocol.ts');
    for (const text of [entry, parsers, protocol]) expect(text).not.toContain('process.platform');
    expect(entry).toContain('SAPILUME_OFFICE_GENERATION');
    expect(entry).toContain('SAPILUME_OFFICE_LOCATOR_MAX_BYTES');
    expect(parsers).toContain('SAPILUME_OFFICE_PDFJS_INLINE_WORKER');
  });
});
