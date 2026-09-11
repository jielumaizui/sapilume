import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

export function checkP2WindowsLauncherReliability(root, fail) {
  const read = (path) => readFileSync(resolve(root, path), 'utf8');
  const requireText = (source, text, message) => {
    if (!source.includes(text)) fail(message);
  };

  const activation = read('apps/core/src/composition/package-upgrade-activation.ts');
  const backupArchive = read('apps/core/src/composition/backup-archive.ts');
  const nativeApi = read('packages/agent-connector-bridge/native/secure_files.cc');
  const nativeWindowsBasic = read('packages/agent-connector-bridge/native/secure_files_windows_basic.cc');
  const nativeWindowsProcess = read('packages/agent-connector-bridge/native/secure_files_windows_process.cc');
  const officeSandboxNative = [
    read('packages/agent-connector-bridge/native/secure_files_windows_office_internal.h'),
    read('packages/agent-connector-bridge/native/secure_files_windows_office_support.cc'),
    read('packages/agent-connector-bridge/native/secure_files_windows_office_sandbox.cc'),
  ].join('\n');
  const officeSandboxLauncher = read('packages/agent-connector-bridge/native/windows_office_sandbox_launcher.cc');
  const officeSandboxNativeCi = read('packages/agent-connector-bridge/src/windows-office-sandbox.windows-ci.integration.test.ts');
  const secureNativeFiles = read('packages/agent-connector-bridge/src/secure-native-files.ts');
  const baselineOfficeWorkerPool = read('apps/core/src/modules/source-evidence/office-worker-pool.ts');
  const officeWorkerTests = read('apps/core/src/modules/source-evidence/office-worker-pool.test.ts');
  const windowsOfficeWorkerPool = [
    read('apps/core/src/modules/source-evidence/windows-office-worker-pool.ts'),
    read('apps/core/src/modules/source-evidence/windows-office-worker-artifacts.ts'),
    read('apps/core/src/modules/source-evidence/windows-office-worker-child.ts'),
  ].join('\n');
  const windowsCoreStackLifecycle = read('apps/core/src/composition/windows-core-stack-lifecycle.ts');
  const processLock = read('apps/core/src/composition/process-directory-lock.ts');
  const stableLauncher = read('apps/core/src/composition/stable-launcher-main.ts');
  const stableLauncherPlatformPolicy = read('apps/core/src/composition/stable-launcher-platform-policy.ts');

  requireText(
    stableLauncher,
    'const policy = stableLauncherPlatformPolicyForPair(initial.launcherControl.installationState.activePair.platform);',
    'stable launcher bypasses its single persisted-platform policy selector',
  );
  requireText(stableLauncher, 'return input.policy.nativeDurability(loaded);', 'stable launcher bypasses its selected native-durability policy');
  requireText(
    stableLauncherPlatformPolicy,
    "if (typeof loaded.windowsProcessIdentity !== 'function')",
    'Windows stable launcher policy does not require the native process identity owner',
  );
  requireText(activation, 'replaceOwnerOnlyUtf8RegularFileNoFollow(stored.path, target.content)', 'stable launcher replacement is not atomic and owner-only');
  requireText(activation, "if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error", 'stable launcher missing-state resume is absent');
  if (activation.includes('removeUtf8RegularFileIfExact(stored.path')) {
    fail('stable launcher replacement regained the crash-visible remove/create window');
  }
  requireText(nativeApi, '{"replaceOwnerOnlyFile", nullptr, windows_replace_owner_only_file', 'Windows owner-only atomic replacement is not registered');
  const seal = 'owner_only && !seal_windows_owner_only_dacl(env, file.get(), path)';
  const publish = 'nt_set_relative_name(env, file.get(), parent.get(), leaf, true';
  const ownerOnlySecurityAccess = 'const ACCESS_MASK security_access = owner_only ? READ_CONTROL | WRITE_DAC : 0;';
  const temporaryOpenAccess = 'FILE_WRITE_DATA | FILE_READ_ATTRIBUTES | SYNCHRONIZE | DELETE | security_access';
  requireText(nativeWindowsBasic, seal, 'Windows owner-only atomic replacement publishes an inherited-DACL file');
  requireText(nativeWindowsBasic, publish, 'Windows owner-only atomic replacement is not published by relative handle');
  requireText(nativeWindowsBasic, ownerOnlySecurityAccess, 'Windows owner-only replacement does not request its DACL control rights');
  requireText(nativeWindowsBasic, temporaryOpenAccess, 'Windows owner-only replacement opens a handle that cannot seal its DACL');
  if (nativeWindowsBasic.indexOf(seal) > nativeWindowsBasic.indexOf(publish)) {
    fail('Windows replacement seals the stable file only after publication');
  }
  requireText(backupArchive, 'await handle.close();', 'owner-only output leaks its handle when DACL sealing fails');
  requireText(
    backupArchive,
    "throw new BackupArchiveHandleClosureFailed(error, [{ owner: 'destination', error: closeError }]);",
    'owner-only output loses the sealing failure when close also fails',
  );
  if ((backupArchive.match(/openOwnerOnlyOutputFile\(\{/gmu) ?? []).length !== 2) {
    fail('backup archive and restore do not share the owner-only output handle owner');
  }
  requireText(
    processLock,
    "if (process.platform === 'win32') {\n    const identity = systemProcessIdentity(owner.pid, durability);",
    'Windows stale-lock arbitration regains a second liveness owner',
  );
  requireText(nativeWindowsProcess, 'if (error == ERROR_INVALID_PARAMETER)', 'missing Windows processes are not distinguished from query failures');
  requireText(nativeWindowsProcess, 'if (wait == WAIT_OBJECT_0)', 'an exited Windows process retains a stale lock identity');
  requireText(nativeWindowsProcess, 'throw_windows_error(env, "WINDOWS_PROCESS_IDENTITY_UNAVAILABLE"', 'Windows process query failure does not fail closed');
  for (const [text, detail] of [
    ['InitializeProcThreadAttributeList(attribute_list, 3', 'Office worker launcher attribute list cannot hold its three security boundaries'],
    ['PROC_THREAD_ATTRIBUTE_HANDLE_LIST', 'Office worker launcher can inherit ambient privileged handles'],
    ['TokenIsLessPrivilegedAppContainer', 'Office worker launcher no longer verifies LPAC'],
    ['exact_capabilities(token, registry_read_sid, lpac_com_sid)', 'Office worker launcher no longer verifies exact capabilities'],
    [
      'sandbox_token_error(process.hProcess, app_container_sid, registry_read_sid, lpac_com_sid)',
      'Office worker launcher no longer verifies its suspended token',
    ],
    ['S-1-15-2-1', 'Office worker launcher lost its Windows 10 LPAC semantic fallback'],
    ['S-1-15-2-2', 'Office worker launcher lost its restricted-package semantic proof'],
    ['_close(channel_fd)', 'Office worker launcher keeps a second IPC owner alive after Core exits'],
  ])
    requireText(officeSandboxLauncher, text, detail);
  if (officeSandboxLauncher.indexOf('PROC_THREAD_ATTRIBUTE_HANDLE_LIST') > officeSandboxLauncher.indexOf('CreateProcessW(')) {
    fail('Office worker launcher constrains inherited handles only after creating the sandbox child');
  }
  if (officeSandboxLauncher.indexOf('AssignProcessToJobObject') > officeSandboxLauncher.indexOf('sandbox_token_error(process.hProcess')) {
    fail('Office worker token verification can leave a suspended child outside kill-on-close ownership');
  }
  if (
    officeSandboxLauncher.indexOf('_close(channel_fd)') < officeSandboxLauncher.indexOf('CreateProcessW(') ||
    officeSandboxLauncher.indexOf('_close(channel_fd)') > officeSandboxLauncher.indexOf('WaitForMultipleObjects(2, wait_handles')
  ) {
    fail('Office worker launcher does not release its inherited IPC copy after child creation');
  }
  requireText(officeSandboxLauncher, 'GetTokenInformation(token, TokenUser', 'Office worker LPAC fallback cannot satisfy the normal-token AccessCheck pass');
  requireText(
    officeSandboxLauncher,
    '+ user_text + L")(A;;0x1;;;" + sid_text + L")"',
    'Office worker LPAC fallback does not isolate the normal-token and restricted-token AccessCheck principals',
  );
  requireText(officeSandboxLauncher, 'token_access_to_sid(token, L"S-1-15-2-1", &all_packages) &&', 'Office worker LPAC fallback does not test AAP access');
  requireText(
    officeSandboxLauncher,
    'token_access_to_sid(token, L"S-1-15-2-2", &restricted_packages) && !all_packages && restricted_packages;',
    'Office worker LPAC fallback does not prove AAP denial and ARAP access',
  );
  requireText(officeSandboxNative, 'if (!office_profile_delete_succeeded(rollback))', 'Office profile rollback failure is not checked');
  requireText(
    officeSandboxNative,
    'return SUCCEEDED(result) || result == HRESULT_FROM_WIN32(ERROR_FILE_NOT_FOUND) ||',
    'Office profile deletion accepts an unchecked failure',
  );
  requireText(
    officeSandboxNative,
    'constexpr char kOfficeSandboxRollbackFailed[] = "WINDOWS_OFFICE_SANDBOX_ROLLBACK_FAILED";',
    'Office profile rollback failure has no distinct native error contract',
  );
  if ((officeSandboxNative.match(/"WINDOWS_OFFICE_SANDBOX_ROLLBACK_FAILED"/gmu) ?? []).length !== 1) {
    fail('Office native rollback error code regained a second definition');
  }
  requireText(officeSandboxNative, 'throw_error(env, kOfficeSandboxRollbackFailed,', 'Office profile rollback bypasses its native error owner');
  requireText(officeSandboxNative, 'throw_windows_error(env, kOfficeSandboxRollbackFailed,', 'Office workspace rollback bypasses its native error owner');
  requireText(
    officeSandboxNative,
    'CompareFileTime(&created, &launcher_created) < 0',
    'Office child discovery trusts a reused launcher PID without its pinned creation time',
  );
  requireText(
    secureNativeFiles,
    "export const WINDOWS_OFFICE_SANDBOX_ROLLBACK_FAILED = 'WINDOWS_OFFICE_SANDBOX_ROLLBACK_FAILED' as const;",
    'Office profile rollback failure code is not exported by its typed adapter owner',
  );
  requireText(
    secureNativeFiles,
    'export function isWindowsOfficeSandboxRollbackFailure(error: unknown): error is WindowsOfficeSandboxRollbackFailure',
    'Office profile rollback failure has no typed adapter contract',
  );
  requireText(
    secureNativeFiles,
    'return error instanceof Error && (error as Error & { readonly code?: unknown }).code === WINDOWS_OFFICE_SANDBOX_ROLLBACK_FAILED;',
    'Office profile rollback classifier is detached from its adapter-owned code',
  );
  requireText(
    secureNativeFiles,
    "export const WINDOWS_OFFICE_SANDBOX_CLEANUP_FAILED = 'WINDOWS_OFFICE_SANDBOX_CLEANUP_FAILED' as const;",
    'Office profile cleanup failure code is not exported by its typed adapter owner',
  );
  requireText(
    secureNativeFiles,
    'export function isWindowsOfficeSandboxCleanupFailure(error: unknown): error is WindowsOfficeSandboxCleanupFailure',
    'Office profile cleanup failure has no typed adapter contract',
  );
  requireText(
    secureNativeFiles,
    'return error instanceof Error && (error as Error & { readonly code?: unknown }).code === WINDOWS_OFFICE_SANDBOX_CLEANUP_FAILED;',
    'Office profile cleanup classifier is detached from its adapter-owned code',
  );
  requireText(
    secureNativeFiles,
    'const WINDOWS_OFFICE_SANDBOX_PROFILE_DELETE_ATTEMPTS = 200;',
    'Office profile release synchronization has less than five seconds of scheduling budget',
  );
  requireText(
    secureNativeFiles,
    'const WINDOWS_OFFICE_SANDBOX_PROFILE_DELETE_RETRY_MS = 25;',
    'Office profile release synchronization lost its bounded polling interval',
  );
  requireText(
    secureNativeFiles,
    'export async function deleteWindowsOfficeSandboxProfileWithReleaseWait(deleteProfile: () => void): Promise<void>',
    'Office profile release synchronization is not owned by the native adapter boundary',
  );
  requireText(
    secureNativeFiles,
    'if (!isWindowsOfficeSandboxCleanupFailure(error) || attempt === WINDOWS_OFFICE_SANDBOX_PROFILE_DELETE_ATTEMPTS) throw error;',
    'Office profile release synchronization retries outside the typed cleanup contract',
  );
  for (const forbidden of ['WINDOWS_OFFICE_SANDBOX_ROLLBACK_FAILED', 'isWindowsOfficeSandboxRollbackFailure', 'waitForWindowsOfficeChildClose']) {
    if (baselineOfficeWorkerPool.includes(forbidden)) fail(`baseline Office pool regained Windows contract: ${forbidden}`);
  }
  requireText(
    windowsOfficeWorkerPool,
    'deleteWindowsOfficeSandboxProfileWithReleaseWait',
    'Windows Office artifact owner bypasses the shared release synchronization owner',
  );
  requireText(
    windowsOfficeWorkerPool,
    'if (isWindowsOfficeSandboxRollbackFailure(failure))',
    'Windows Office pool does not consume the typed native rollback owner',
  );
  requireText(
    windowsOfficeWorkerPool,
    'await deleteWindowsOfficeSandboxProfileWithReleaseWait(() =>',
    'Windows Office artifact owner does not consume the shared bounded release synchronization',
  );
  for (const duplicate of ['PROFILE_DELETE_ATTEMPTS', 'PROFILE_DELETE_RETRY_MS', 'isWindowsOfficeSandboxCleanupFailure']) {
    if (windowsOfficeWorkerPool.includes(duplicate)) fail(`Windows Office artifact owner regained duplicate cleanup policy: ${duplicate}`);
  }
  if (windowsOfficeWorkerPool.includes("'WINDOWS_OFFICE_SANDBOX_ROLLBACK_FAILED'")) {
    fail('Windows Office pool regained a second native rollback error definition');
  }
  requireText(
    windowsOfficeWorkerPool,
    'children.map((child) => waitForExactChildClose(child.settlement, this.closeDeadlineMs))',
    'Office pool cleanup does not wait for IPC and stdio close before profile deletion',
  );
  requireText(
    windowsOfficeWorkerPool,
    'if (settlement.nativeReaped && settlement.ipcDisconnected) finish();',
    'Office pool does not require native process reaping and IPC disconnection before settling close',
  );
  if (/exitCode|signalCode/u.test(windowsOfficeWorkerPool)) {
    fail('Office pool treats Node child fields as native process-reaping proof');
  }
  requireText(
    windowsCoreStackLifecycle,
    "import { isOfficeWorkerRetirementFailure } from '../modules/source-evidence/windows-office-worker-pool.js';",
    'Windows lifecycle does not import the Office retirement owner',
  );
  requireText(
    windowsOfficeWorkerPool,
    'return error instanceof OfficeWorkerRetirementFailure;',
    'Office retirement owner no longer provides an exact typed classifier',
  );
  requireText(
    windowsCoreStackLifecycle,
    'return isOfficeWorkerRetirementFailure(error) && error.processesSettled;',
    'Windows lifecycle duplicates the Office retirement error contract instead of consuming its owner',
  );
  if (windowsCoreStackLifecycle.includes('OFFICE_WORKER_RETIREMENT_FAILED')) {
    fail('Windows lifecycle regained a second Office retirement error definition');
  }
  for (const [text, detail] of [
    ['TokenRestrictedSids', 'Office workspace omits the host restricted-token principal'],
    ['std::max<DWORD>(bytes, sizeof(TOKEN_GROUPS))', 'Office workspace mishandles a zero-group restricted token'],
    ['{restricting_sid.data(), FILE_ALL_ACCESS, inheritance}', 'Office workspace restricting SID lacks host-owner access'],
    ['L"S:(ML;OICI;NW;;;LW)"', 'Office workspace lacks its exact inheritable Low IL label'],
    ['create ? kFileCreate : kFileOpen', 'Office workspace creation can reuse a foreign leaf'],
    ['kOfficeCleanupMaxDepth = 64', 'Office workspace cleanup recursion is unbounded'],
    ["kOfficeCleanupMaxEntries = 100'000", 'Office workspace cleanup enumeration is unbounded'],
    ['FileIdBothDirectoryRestartInfo', 'Office workspace cleanup is not handle-enumerated'],
    ['NtDeleteFile', 'Office workspace cleanup is not relative to its verified directory handle'],
    ['if (directory_entry && !reparse_entry)', 'Office workspace cleanup can follow a reparse point'],
  ])
    requireText(officeSandboxNative, text, detail);
  requireText(
    officeSandboxNative,
    'bool take_missing_office_path_exception(napi_env env) {',
    'Office workspace cleanup cannot classify a path that completed deletion concurrently',
  );
  requireText(
    officeSandboxNative,
    '  if (!missing)\n    napi_throw(env, failure);\n  return missing;',
    'Office missing-path classifier must restore other exceptions and return the exact classification',
  );
  requireText(
    officeSandboxNative,
    'return error == ERROR_FILE_NOT_FOUND || error == ERROR_PATH_NOT_FOUND;',
    'Office workspace cleanup does not accept both exact Windows missing-path results',
  );
  requireText(
    officeSandboxNative,
    'std::string(value, length) == "ENOENT";',
    'Office workspace cleanup accepts an exception outside the exact missing-path contract',
  );
  requireText(
    officeSandboxNative,
    [
      'if (!open_windows_parent(env, workspace_path, &parent, &leaf, create ? FILE_ADD_SUBDIRECTORY : 0)) {',
      '    if (missing != nullptr && take_missing_office_path_exception(env)) {',
    ].join('\n'),
    'Office profile cleanup cannot retire an exact profile after its workspace parent disappears',
  );
  requireText(
    officeSandboxNative,
    [
      'create ? kFileCreate : kFileOpen, kFileDirectoryFile, workspace_path, kOfficeSandboxInvalid,',
      '               &workspace)) {',
      '    if (missing != nullptr && take_missing_office_path_exception(env)) {',
    ].join('\n'),
    'Office profile cleanup cannot tolerate workspace disappearance after its leaf observation',
  );
  requireText(
    officeSandboxNative,
    'if (take_missing_office_path_exception(env))',
    'Office workspace tree cleanup treats a concurrently removed child as a failure',
  );
  requireText(
    officeSandboxNative,
    [
      'if (!GetFileInformationByHandleEx(entry, FileBasicInfo, &basic, sizeof(basic))) {',
      '    const DWORD error = GetLastError();',
      '    if (office_path_missing(error))',
      '      return true;',
    ].join('\n'),
    'Office workspace metadata observation rejects an already absent root',
  );
  requireText(
    officeSandboxNative,
    [
      'if (!SetFileInformationByHandle(entry, FileBasicInfo, &basic, sizeof(basic))) {',
      '      const DWORD error = GetLastError();',
      '      if (office_path_missing(error))',
      '        return true;',
    ].join('\n'),
    'Office workspace attribute update rejects an already absent root',
  );
  requireText(
    officeSandboxNative,
    [
      'if (!SetFileInformationByHandle(entry, FileDispositionInfoEx, &disposition, sizeof(disposition))) {',
      '    const DWORD error = GetLastError();',
      '    if (office_path_missing(error))',
      '      return true;',
    ].join('\n'),
    'Office workspace deletion rejects an already absent root',
  );
  requireText(
    officeSandboxNative,
    'if (error == ERROR_NO_MORE_FILES || office_path_missing(error))',
    'Office workspace enumeration rejects a concurrently removed directory',
  );
  requireText(
    officeSandboxNative,
    'const DWORD error = nt_status_to_windows_error(status);\n    if (office_path_missing(error))\n      return true;',
    'Office workspace relative cleanup rejects an already absent entry',
  );
  requireText(
    officeSandboxNative,
    [
      'DELETE | FILE_WRITE_ATTRIBUTES | FILE_LIST_DIRECTORY | FILE_TRAVERSE | FILE_DELETE_CHILD,',
      '                               &workspace, &missing)) {',
    ].join('\n'),
    'Office profile cleanup loses disappearance tolerance between workspace observations',
  );
  requireText(
    officeSandboxNative,
    '    if (!missing) {\n      size_t entries = 0;',
    'Office profile cleanup traverses a workspace that disappeared during its second observation',
  );
  requireText(
    officeSandboxNativeCi,
    'deletes the exact profile after its owned workspace parent is already absent',
    'Office native integration does not prove missing-parent profile retirement',
  );
  requireText(
    officeSandboxNativeCi,
    'await deleteWindowsOfficeSandboxProfileWithReleaseWait(() =>',
    'Office native integration bypasses the shared bounded release synchronization',
  );
  for (const duplicate of ['deleteProfileEventually', 'PROFILE_DELETE_ATTEMPTS', 'PROFILE_DELETE_RETRY_MS', 'isWindowsOfficeSandboxCleanupFailure']) {
    if (officeSandboxNativeCi.includes(duplicate)) fail(`Office native integration regained duplicate cleanup policy: ${duplicate}`);
  }
  requireText(
    officeWorkerTests,
    'await Promise.allSettled(testPools.splice(0).map((pool) => pool.close()))',
    'Office worker test teardown skips owned directory cleanup after a pool retirement failure',
  );
  requireText(
    officeWorkerTests,
    'cleans every owned test directory after a pool retirement failure',
    'Office worker test teardown has no adverse cleanup proof',
  );
  requireText(
    secureNativeFiles,
    'deleteWindowsOfficeSandboxProfile(profileName: string, workspacePath: string): void;',
    'Office profile deletion is not bound to its verified workspace',
  );
  for (const obsolete of ['GetAppContainerFolderPath', 'LocalCache', 'UNPROTECTED_DACL', 'unprotect']) {
    if (officeSandboxNative.includes(obsolete)) fail(`Office sandbox retained obsolete profile-ancestor path: ${obsolete}`);
  }
}
