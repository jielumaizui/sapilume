import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const ROOT = resolve(import.meta.dirname, '..');
const read = (path) => readFileSync(resolve(ROOT, path), 'utf8');
const fail = (message) => {
  throw new Error(`P2_PLATFORM_RELIABILITY_CHECK_FAILED: ${message}`);
};
const requireText = (source, text, message) => {
  if (!source.includes(text)) fail(message);
};

const activation = read('apps/core/src/composition/package-upgrade-activation.ts');
const backupArchive = read('apps/core/src/composition/backup-archive.ts');
const nativeApi = read('packages/agent-connector-bridge/native/secure_files.cc');
const nativeWindowsBasic = read('packages/agent-connector-bridge/native/secure_files_windows_basic.cc');
const nativeWindowsProcess = read('packages/agent-connector-bridge/native/secure_files_windows_process.cc');
const processLock = read('apps/core/src/composition/process-directory-lock.ts');
const stableLauncher = read('apps/core/src/composition/stable-launcher-main.ts');

requireText(
  stableLauncher,
  "process.platform === 'win32' && typeof loaded.windowsProcessIdentity !== 'function'",
  'stable launcher does not require the native process identity owner on Windows',
);
requireText(stableLauncher, "process.platform === 'win32' ? { windowsProcessIdentity:", 'stable launcher leaks the Windows-only identity owner into POSIX');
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
requireText(backupArchive, 'await handle.close();\n    throw error;', 'owner-only output leaks its handle when DACL sealing fails');
if ((backupArchive.match(/openOwnerOnlyOutputFile\(\{/gmu) ?? []).length !== 2) {
  fail('backup archive and restore do not share the owner-only output handle owner');
}
requireText(
  processLock,
  "if (process.platform === 'win32') {\n    const identity = systemProcessIdentity(owner.pid, durability);",
  'Windows stale-lock arbitration regains a second liveness owner',
);
requireText(nativeWindowsProcess, 'if (open_error == ERROR_INVALID_PARAMETER)', 'missing Windows processes are not distinguished from query failures');
requireText(nativeWindowsProcess, 'if (wait == WAIT_OBJECT_0)', 'an exited Windows process retains a stale lock identity');
requireText(nativeWindowsProcess, 'throw_windows_error(env, "WINDOWS_PROCESS_IDENTITY_UNAVAILABLE"', 'Windows process query failure does not fail closed');
