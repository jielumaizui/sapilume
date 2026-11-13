function windowsOwnerOnlySecurityContextConsumer(name) {
  return [
    `bool ${name}(napi_env env, HANDLE file, const std::string& path) {`,
    '  std::vector<BYTE> user;',
    '  std::vector<BYTE> system;',
    '  std::vector<BYTE> administrators;',
    '  if (!current_security_context_owns_windows_path(env, file, path, &user, &system, &administrators))',
  ].join('\n');
}

function sourceSection(source, start, end, fail) {
  const startOffset = source.indexOf(start);
  const endOffset = source.indexOf(end, startOffset + start.length);
  if (startOffset < 0 || endOffset <= startOffset) fail(`static owner section is absent: ${start}`);
  return source.slice(startOffset, endOffset);
}

export function checkPlatformFilesystemContract(context) {
  const { fail, read, requireCount, requireText } = context;
  const nativeHeaders = read('packages/agent-connector-bridge/native/secure_files_common.h');
  const nativeDesktop = read('packages/agent-connector-bridge/native/secure_files_windows_desktop.cc');
  const nativePosixBase = read('packages/agent-connector-bridge/native/secure_files_posix_base.cc');
  const nativePosixInternal = read('packages/agent-connector-bridge/native/secure_files_posix_internal.h');
  const nativeWindowsCredentials = read('packages/agent-connector-bridge/native/secure_files_windows_credentials.cc');
  const nativeWindowsBasic = read('packages/agent-connector-bridge/native/secure_files_windows_basic.cc');
  const nativeWindowsInternal = read('packages/agent-connector-bridge/native/secure_files_windows_internal.h');
  const nativeWindowsOwnerSource = read('packages/agent-connector-bridge/native/secure_files_windows_owner.cc');
  const nativeWindowsOwner = [nativeWindowsOwnerSource, read('packages/agent-connector-bridge/native/secure_files_windows_storage.cc')].join('\n');
  const nativeWindowsSecurity = read('packages/agent-connector-bridge/native/secure_files_windows_security.cc');
  const nativeBinding = read('packages/agent-connector-bridge/binding.gyp');
  const nativeApi = read('packages/agent-connector-bridge/native/secure_files.cc');
  const nativeTypes = read('packages/agent-connector-bridge/src/secure-native-files.ts');
  const fsTargetDiscipline = read('apps/core/src/composition/fs-target-discipline.ts');
  requireText(
    fsTargetDiscipline,
    "if (hash.digest('hex') !== expected.contentSha256) throw invalid('regular file content changed');",
    'regular artifact content verification omits the expected digest comparison',
  );
  const directoryAncestry = sourceSection(nativeWindowsOwner, 'napi_value windows_directory_is_within(', 'napi_value windows_available_bytes(', fail);
  for (const required of [
    'if (count != 6)',
    'windows_expected_directory(env, directory.get(), path, args[1], args[2], &expected)',
    'windows_expected_directory(env, ancestor.get(), ancestor_path, args[4], args[5], &ancestor_snapshot)',
    'FILE_NAME_NORMALIZED | VOLUME_NAME_NT',
    'if (length > 32 * 1024)',
    'nullptr, FILE_SHARE_READ | FILE_SHARE_WRITE, 0)',
    '!reparse_free(env, next.get(), path, "CONNECTOR_PATH_NOT_DIRECTORY")',
    'chain.push_back(std::move(next));',
    'current.dev == ancestor_snapshot.dev && current.ino == ancestor_snapshot.ino',
    'current.dev != expected.dev || current.ino != expected.ino',
  ])
    requireText(directoryAncestry, required, `Windows directory ancestry loses a handle/identity boundary: ${required}`);
  requireText(nativeWindowsSecurity, 'attributes.Attributes = object_attributes;', 'canonical Windows ancestry cannot request exact component lookup');
  requireText(nativeWindowsInternal, 'ULONG object_attributes = OBJ_CASE_INSENSITIVE', 'existing Windows native name lookup default changed');
  requireText(nativeApi, '"windowsDirectoryIsWithin", nullptr, windows_directory_is_within', 'Windows directory ancestry native binding is absent');
  requireText(
    nativeTypes,
    'windowsDirectoryIsWithin(path: string, dev: bigint, ino: bigint, ancestorPath: string, ancestorDev: bigint, ancestorIno: bigint): boolean;',
    'Windows ancestry loses expected directory identity arguments',
  );
  const destinationOwner = fsTargetDiscipline.slice(fsTargetDiscipline.indexOf('export function createManagedDestination('));
  requireText(
    destinationOwner,
    'secureNativeFiles.windowsDirectoryIsWithin(parent.path, BigInt(parent.dev), BigInt(parent.ino), data.path, BigInt(data.dev), BigInt(data.ino))',
    'custom Windows destination bypasses native ancestry',
  );
  requireText(destinationOwner, ': inside(parent.path, data.path)', 'POSIX destination containment baseline changed');

  const windowsHeaderOffset = nativeHeaders.indexOf('#include <windows.h>');
  for (const dependentHeader of ['#include <aclapi.h>', '#include <taskschd.h>', '#include <winternl.h>']) {
    const dependentOffset = nativeHeaders.indexOf(dependentHeader);
    if (windowsHeaderOffset < 0 || dependentOffset < windowsHeaderOffset) fail(`Windows header dependency order is invalid: ${dependentHeader}`);
  }
  if (nativeHeaders.includes('#include <secext.h>') || nativeDesktop.includes('#include <secext.h>')) {
    fail('Windows identity consumer must include the supported security.h surface');
  }
  const securityWin32Offset = nativeDesktop.indexOf('#define SECURITY_WIN32');
  const securityHeaderOffset = nativeDesktop.indexOf('#include <security.h>');
  if (securityWin32Offset < 0 || securityHeaderOffset <= securityWin32Offset) {
    fail('Windows identity consumer does not select the Win32 SSPI surface before including security.h');
  }
  requireText(nativeDesktop, 'ConvertStringSidToSidW(identity.c_str()', 'Task Scheduler ownership compares display text instead of Windows SIDs');
  requireText(nativeDesktop, 'definition.get()->get_Data(&metadata)', 'Task metadata is read from the wrong COM owner');
  requireText(nativeDesktop, 'definition.get()->put_Data(metadata_bstr.get())', 'Task metadata is written through the wrong COM owner');
  requireText(nativeDesktop, 'triggers.get()->get_Item(1, trigger.out())', 'Task trigger collection uses the wrong COM index ABI');
  requireText(nativeDesktop, 'actions.get()->get_Item(1, action.out())', 'Task action collection uses the wrong COM index ABI');
  if (/registration\.get\(\)->(?:get|put)_Data|VARIANT (?:trigger_index|index)/u.test(nativeDesktop)) {
    fail('obsolete Task Scheduler COM access path remains');
  }
  for (const helper of ['leaf_name', 'retained_complete_lines']) {
    requireText(
      nativeHeaders,
      `inline ${helper === 'leaf_name' ? 'bool' : 'std::string'} ${helper}(`,
      `${helper} is not owned by the cross-platform native header`,
    );
    const returnType = helper === 'leaf_name' ? 'bool' : 'std::string';
    const posixOwnerPattern = new RegExp(`^${returnType.replace('.', '\\.')} ${helper}\\(`, 'mu');
    if (posixOwnerPattern.test(nativePosixBase) || posixOwnerPattern.test(nativePosixInternal)) {
      fail(`${helper} retains a POSIX-only declaration or definition`);
    }
  }
  if (nativeWindowsCredentials.includes('constexpr wchar_t kCoreTaskMutationMutex')) fail('Windows task mutation mutex has a duplicate definition');
  requireText(nativeWindowsCredentials, '#include <wincred.h>', 'Credential Manager declarations are not owned by their consumer');
  requireText(nativeWindowsCredentials, 'constexpr wchar_t kCredentialMutationMutex[]', 'Credential Manager must own its mutation mutex name');
  if (nativeWindowsCredentials.includes('secure_files_windows_task_internal.h')) fail('Credential Manager must not depend on Task Scheduler internals');
  requireText(
    nativeWindowsCredentials,
    'WINDOWS_CREDENTIAL_INVALID: credential secret must not be empty',
    'credential error code is absent from its message contract',
  );
  for (const declaration of [
    'DWORD nt_status_to_windows_error(NTSTATUS status);',
    'bool windows_regular_or_missing_at(napi_env env, HANDLE parent, const std::wstring& leaf, const std::string& path);',
    'bool open_windows_directory(napi_env env, const std::string& path, bool create, WindowsHandle* output,',
    'bool windows_leaf_is_absent(napi_env env, HANDLE parent, const std::wstring& leaf, const std::string& path,',
  ]) {
    requireText(nativeWindowsInternal, declaration, `Windows cross-translation-unit declaration is absent: ${declaration}`);
  }
  if (`${nativeWindowsSecurity}\n${nativeWindowsInternal}\n${nativeWindowsBasic}`.includes('windows_temporary_file_nonce')) {
    fail('obsolete unpredictable Windows replacement nonce owner remains');
  }
  requireText(nativeWindowsInternal, 'std::vector<BYTE>* administrators);', 'Windows current-user owner declaration is stale');
  for (const abi of [
    'kNtFileRenameInformation = 10',
    'kNtFileLinkInformation = 11',
    'static_assert(sizeof(NtRelativeNameInformation) == 24',
    'static_assert(offsetof(NtRelativeNameInformation, root_directory) == 8',
    'static_assert(offsetof(NtRelativeNameInformation, file_name_length) == 16',
    'static_assert(offsetof(NtRelativeNameInformation, file_name) == 20',
  ]) {
    requireText(nativeWindowsInternal, abi, `minimal NT relative-name ABI is incomplete: ${abi}`);
  }
  requireText(nativeWindowsSecurity, '*root = L"\\\\??\\\\";', 'Windows NT volume root has the wrong object-manager grammar');
  requireText(nativeWindowsSecurity, 'GetProcAddress(module, "NtSetInformationFile")', 'NT relative-name owner is not dynamically resolved');
  requireText(nativeWindowsSecurity, 'retry_delays_ms[] = {0, 10, 25, 50, 100, 200}', 'Windows publish retry budget drifted');
  requireText(nativeWindowsSecurity, 'ERROR_ACCESS_DENIED && error != ERROR_SHARING_VIOLATION', 'Windows publish retry set drifted');
  requireText(
    nativeWindowsSecurity,
    'error == ERROR_FILE_NOT_FOUND || error == ERROR_PATH_NOT_FOUND',
    'Windows missing paths do not preserve ENOENT semantics',
  );
  requireText(
    nativeWindowsSecurity,
    'FILE_LIST_DIRECTORY | FILE_TRAVERSE | FILE_READ_ATTRIBUTES | SYNCHRONIZE | final_extra_access;',
    'Windows directory traversal access is no longer leaf-scoped',
  );
  if (/final_extra_access\s*\|\s*\(create\s*\?\s*FILE_ADD_SUBDIRECTORY/u.test(nativeWindowsSecurity)) {
    fail('Windows directory traversal requires create rights on non-leaf ancestors');
  }
  requireText(
    nativeWindowsSecurity,
    ': static_cast<BYTE>(OBJECT_INHERIT_ACE | CONTAINER_INHERIT_ACE);',
    'owner-only directory DACL can strand existing children without inherited owner access',
  );
  requireText(nativeWindowsSecurity, 'header->AceFlags != expected_ace_flags', 'owner-only DACL verification ignores object kind');
  for (const obsolete of ['FILE_LINK_INFO', 'FileLinkInfo', 'FILE_RENAME_INFO', 'FileRenameInfo']) {
    if (new RegExp(`\\b${obsolete}\\b`, 'u').test(`${nativeWindowsOwner}\n${nativeWindowsBasic}`)) {
      fail(`obsolete Win32 relative-name path remains: ${obsolete}`);
    }
  }
  requireText(nativeWindowsOwner, 'kNtFileLinkInformation', 'hard-link publication bypasses the NT relative-name owner');
  requireText(nativeWindowsBasic, 'kNtFileRenameInformation', 'atomic replace bypasses the NT relative-name owner');
  const utf8Owner = sourceSection(nativeHeaders, 'inline bool valid_utf8_bytes(', 'inline void throw_error(', fail);
  for (const rule of [
    'lead >= 0xc2 && lead <= 0xdf',
    'lead >= 0xe0 && lead <= 0xef',
    'lead >= 0xf0 && lead <= 0xf4',
    'input.size() - offset < count',
    '(next & 0xc0) != 0x80',
    'point < minimum || point > 0x10ffff || (point >= 0xd800 && point <= 0xdfff)',
  ])
    requireText(utf8Owner, rule, `native UTF-8 owner omits a strict byte boundary: ${rule}`);
  const windowsUtf8Read = sourceSection(nativeWindowsBasic, 'napi_value windows_read_file(', 'napi_value windows_open_regular_file_no_follow(', fail);
  const posixUtf8Read = sourceSection(nativePosixBase, 'napi_value read_file(', 'napi_value open_regular_file_no_follow(', fail);
  const utf8Rejection = [
    '  if (!valid_utf8_bytes(content)) {',
    '    throw_error(env, "CONNECTOR_PATH_INVALID_UTF8", "file is not valid UTF-8");',
    '    return nullptr;',
    '  }',
  ].join('\n');
  for (const [platform, reader] of [
    ['Windows', windowsUtf8Read],
    ['POSIX', posixUtf8Read],
  ]) {
    requireText(reader, utf8Rejection, `${platform} file reading permits UTF-8 replacement before validation`);
    requireText(reader, 'napi_create_string_utf8(', `${platform} file reader omits its string result`);
    if (reader.indexOf('valid_utf8_bytes(') > reader.indexOf('napi_create_string_utf8(')) {
      fail(`${platform} UTF-8 validation runs after lossy string creation`);
    }
  }
  requireText(
    windowsUtf8Read,
    'read_windows_file(env, file.get(), path, std::min<uint32_t>(limit, INT_MAX), &content, &snapshot)',
    'Windows UTF-8 reading does not cap allocation at the decoder limit',
  );
  const windowsFileRemoval = sourceSection(nativeWindowsBasic, 'napi_value windows_remove_file_if_exact(', '} // namespace sapilume::secure_files', fail);
  requireText(windowsFileRemoval, 'if (count != 2 && count != 4)', 'Windows exact removal accepts an incomplete parent identity');
  requireText(
    windowsFileRemoval,
    'if (count == 4 && !windows_expected_directory(env, parent.get(), path, args[2], args[3], &parent_snapshot))',
    'Windows exact removal ignores the supplied parent identity',
  );
  if (windowsFileRemoval.indexOf('windows_expected_directory(') > windowsFileRemoval.indexOf('nt_open(')) {
    fail('Windows exact removal opens its leaf before checking the supplied parent identity');
  }
  requireText(windowsFileRemoval, 'kStableBytesShareAccess', 'Windows exact removal permits concurrent content replacement');
  requireText(windowsFileRemoval, 'if (actual != content)', 'Windows exact removal omits its content comparison');
  const windowsDirectoryRemoval = sourceSection(
    nativeWindowsOwner,
    'napi_value windows_remove_directory_profile(',
    'napi_value windows_remove_owner_only_directory(',
    fail,
  );
  requireText(windowsDirectoryRemoval, 'if (count != 5)', 'Windows directory removal accepts incomplete identities');
  for (const identity of [
    'windows_expected_directory(env, parent.get(), path, args[3], args[4], &parent_snapshot)',
    'windows_expected_directory(env, directory.get(), path, args[1], args[2], &snapshot)',
  ]) {
    requireText(windowsDirectoryRemoval, identity, 'Windows directory removal omits a required identity check');
    if (windowsDirectoryRemoval.indexOf(identity) > windowsDirectoryRemoval.indexOf('SetFileInformationByHandle(')) {
      fail('Windows directory removal checks identity after deletion');
    }
  }
  requireText(windowsDirectoryRemoval, 'reparse_free(env, directory.get(), path,', 'Windows directory removal follows a reparse point');
  requireText(
    windowsDirectoryRemoval,
    'policy == WindowsDirectoryRemovalPolicy::Scratch &&\n         !verify_windows_scratch_directory_dacl(',
    'Windows scratch removal loses its DACL check',
  );
  requireText(
    windowsDirectoryRemoval,
    'policy == WindowsDirectoryRemovalPolicy::OwnerOnly &&\n         !verify_windows_owner_only_dacl(',
    'Windows owner-only removal loses its DACL check',
  );
  requireText(
    windowsDirectoryRemoval,
    'SetFileInformationByHandle(directory.get(), FileDispositionInfo, &disposition, sizeof(disposition))',
    'Windows directory removal bypasses nonrecursive handle deletion',
  );
  requireText(
    nativeWindowsOwner,
    'return windows_remove_directory_profile(env, info, WindowsDirectoryRemovalPolicy::Identity);',
    'Windows identity removal bypasses the shared directory owner',
  );
  requireText(nativeApi, '"removeWindowsDirectoryIfIdentity", nullptr, windows_remove_directory_if_identity,', 'Windows identity removal is not exported');
  requireText(
    nativeTypes,
    'removeWindowsDirectoryIfIdentity(path: string, dev: bigint, ino: bigint, parentDev: bigint, parentIno: bigint): void;',
    'Windows directory removal loses its two-identity contract',
  );
  const windowsDirectoryPublication = sourceSection(
    nativeWindowsOwner,
    'napi_value windows_publish_directory(',
    'napi_value windows_publish_owner_only_directory(',
    fail,
  );
  for (const required of [
    'windows_expected_directory(env, staging_parent.get(), staging_path, args[4], args[5],',
    'windows_expected_directory(env, destination_parent.get(), destination_path, args[4], args[5],',
    'windows_expected_directory(env, staging.get(), staging_path, args[2], args[3],',
    'windows_expected_directory(env, published.get(), destination_path, args[2], args[3],',
    'nt_set_relative_name(env, staging.get(), destination_parent.get(), destination_leaf, false,',
    'owner_only && !verify_windows_owner_only_dacl(env, destination_parent.get(), destination_path)',
    'owner_only && !verify_windows_owner_only_dacl(env, staging.get(), staging_path)',
    'owner_only && !verify_windows_owner_only_dacl(env, published.get(), destination_path)',
  ])
    requireText(windowsDirectoryPublication, required, 'Windows directory publication loses its identity, no-replace or DACL contract');
  requireText(nativeWindowsOwner, 'return windows_publish_directory(env, info, true);', 'Owner-only publication bypasses its DACL policy');
  requireText(nativeWindowsOwner, 'return windows_publish_directory(env, info, false);', 'Identity publication bypasses the shared publication owner');
  requireText(
    nativeApi,
    '"publishWindowsDirectoryIfIdentity", nullptr, windows_publish_directory_if_identity,',
    'Windows identity publication is not exported',
  );
  const windowsCreateOwner = sourceSection(
    nativeWindowsBasic,
    'napi_value windows_create_file_if_missing_or_exact(',
    'napi_value windows_remove_file_if_exact(',
    fail,
  );
  if (windowsCreateOwner.includes('kFileOpenIf')) fail('Windows conditional create can expose a partially written final file');
  requireText(windowsCreateOwner, 'open_windows_replace_temporary(', 'Windows conditional create bypasses its existing staging owner');
  requireText(
    windowsCreateOwner,
    'parent.get(), leaf, false, kNtFileRenameInformation, path,',
    'Windows conditional create can overwrite a competing publisher',
  );
  const windowsReplacementOwner = sourceSection(
    nativeWindowsBasic,
    'std::wstring windows_replace_temporary_name(',
    'napi_value windows_create_file_if_missing_or_exact(',
    fail,
  );
  requireText(windowsReplacementOwner, 'L".sapilume-replace.tmp"', 'Windows replacement temporary is not a predictable exact sibling');
  requireText(
    windowsReplacementOwner,
    'if (!recover_windows_replace_temporary(env, parent, temporary, path))',
    'Windows replacement does not recover its exact sibling temporary before create',
  );
  requireText(windowsReplacementOwner, 'if (snapshot.links != 1) {', 'Windows replacement temporary recovery ignores hard-link identity');
  requireText(
    windowsReplacementOwner,
    '!windows_security_context_owns_path(env, stale.get(), path, &user, &system, &administrators,',
    'Windows replacement temporary recovery ignores its security-context owner',
  );
  requireText(
    windowsReplacementOwner,
    'if (SetFileInformationByHandle(file, FileDispositionInfo, &discard, sizeof(discard)))',
    'Windows replacement temporary cleanup result is ignored',
  );
  requireCount(
    windowsReplacementOwner,
    'open_windows_replace_temporary(env, parent.get(), leaf, path,',
    2,
    'Windows replace entrypoint recovery denominator drifted',
  );
  requireCount(windowsReplacementOwner, 'SetFileInformationByHandle(', 1, 'Windows replace entrypoints retain private unchecked cleanup paths');
  if ((nativeBinding.match(/"_WIN32_WINNT=0x0A00"/gu) ?? []).length !== 2 || (nativeBinding.match(/"WINVER=0x0A00"/gu) ?? []).length !== 2) {
    fail('both Windows native targets must bind the supported Win10 SDK contract');
  }
  if (/bool windows_leaf_is_absent[\s\S]*?WindowsHandle file;[\s\S]*?WindowsHandle file\(raw\);/u.test(nativeWindowsOwner)) {
    fail('windows_leaf_is_absent retains a duplicate file handle declaration');
  }
  if ((`${nativeWindowsSecurity}\n${nativeWindowsOwnerSource}`.match(/FILE_SHARE_READ \| FILE_SHARE_WRITE(?! \| FILE_SHARE_DELETE)/gu) ?? []).length > 0) {
    fail('Windows native read handles can block atomic replacement');
  }
  if (nativeWindowsSecurity.includes('if (directory && (error == ERROR_ACCESS_DENIED || error == ERROR_INVALID_FUNCTION))')) {
    fail('Windows directory durability silently accepts a failed flush');
  }
  checkPlatformFilesystemDurabilityContract(context);
}

function checkPlatformFilesystemDurabilityContract(context) {
  const { fail, listDirectory, read, requireCount, requireText } = context;
  const nativePosixBase = read('packages/agent-connector-bridge/native/secure_files_posix_base.cc');
  const nativeWindowsBasic = read('packages/agent-connector-bridge/native/secure_files_windows_basic.cc');
  const nativeWindowsOwner = [
    read('packages/agent-connector-bridge/native/secure_files_windows_owner.cc'),
    read('packages/agent-connector-bridge/native/secure_files_windows_storage.cc'),
  ].join('\n');
  const nativeWindowsSecurity = read('packages/agent-connector-bridge/native/secure_files_windows_security.cc');
  const nativeWindowsToken = read('packages/agent-connector-bridge/native/secure_files_windows_token.cc');
  const nativeApi = read('packages/agent-connector-bridge/native/secure_files.cc');
  const nativeTypes = read('packages/agent-connector-bridge/src/secure-native-files.ts');
  const noFollowOwner = read('apps/core/src/platform/open-regular-file-no-follow.ts');
  const fsTargetDiscipline = read('apps/core/src/composition/fs-target-discipline.ts');
  const artifactMaterializer = read('apps/core/src/composition/artifact-materializer.ts');
  const portableArchiveExport = read('apps/core/src/composition/portable-archive-export.ts');
  const backupRestore = read('apps/core/src/composition/backup-restore.ts');
  const supportBundle = read('apps/core/src/composition/support-bundle.ts');
  const stableLauncherMain = read('apps/core/src/composition/stable-launcher-main.ts');
  const stableLauncherFiles = read('apps/core/src/composition/stable-launcher-files.ts');
  const packageCandidate = read('apps/core/src/composition/package-candidate.ts');
  const installationReset = read('apps/core/src/composition/installation-reset.ts');
  requireText(nativeWindowsOwner, 'open_windows_directory(env, path, false, &directory, FILE_WRITE_DATA)', 'Windows directory flush lacks write access');
  requireText(nativeWindowsOwner, 'FILE_READ_ATTRIBUTES | FILE_WRITE_DATA | SYNCHRONIZE', 'Windows regular-file flush lacks write access');
  requireText(
    nativeWindowsOwner,
    'FILE_READ_DATA | FILE_WRITE_DATA | FILE_READ_ATTRIBUTES | FILE_WRITE_ATTRIBUTES',
    'Windows published staging-file flush lacks write access',
  );
  requireCount(
    nativeWindowsOwner,
    'open_windows_directory(env, parent_path, false, &parent, READ_CONTROL | FILE_WRITE_DATA)',
    3,
    'Windows exact-create flush denominator lacks parent write access',
  );
  requireCount(
    nativeWindowsOwner,
    'open_windows_parent(env, destination_path, &destination_parent, &destination_leaf, FILE_WRITE_DATA)',
    1,
    'Windows regular-file publication flush lacks destination-parent write access',
  );
  requireCount(
    nativeWindowsOwner,
    'open_windows_parent(env, path, &parent, &leaf, FILE_WRITE_DATA)',
    3,
    'Windows removal flush denominator lacks parent write access',
  );
  requireCount(nativeWindowsOwner, 'flush_windows_handle(env, ', 10, 'Windows flush consumer denominator drifted');
  if ((nativeWindowsOwner.match(/flush_windows_handle\(env,[^\n]+, true\)/gu) ?? []).length !== 8) {
    fail('Windows directory flush consumer denominator drifted');
  }
  requireText(nativeApi, 'openRegularFileNoFollow', 'native no-follow descriptor owner is not exported');
  requireText(nativeTypes, 'openRegularFileNoFollow(', 'native no-follow descriptor contract is absent');
  requireText(nativeWindowsSecurity, '#include <uv.h>', 'Windows descriptor owner does not consume the Node libuv boundary');
  if (nativeWindowsSecurity.indexOf('#include <uv.h>') > nativeWindowsSecurity.indexOf('#include "secure_files_windows_internal.h"')) {
    fail('Windows descriptor owner includes libuv after Windows socket headers');
  }
  requireText(nativeWindowsSecurity, 'const int descriptor = uv_open_osfhandle(raw);', 'Windows native handle bypasses the Node libuv descriptor owner');
  if (/\b_open_osfhandle\s*\(/u.test(nativeWindowsSecurity)) fail('Windows native addon retains a private-CRT descriptor path');
  const windowsDescriptorTransfer = sourceSection(nativeWindowsSecurity, 'bool windows_native_descriptor(', 'bool flush_windows_handle(', fail);
  requireText(windowsDescriptorTransfer, 'const HANDLE raw = handle->get();', 'Windows descriptor transfer releases its handle before libuv accepts it');
  if (windowsDescriptorTransfer.indexOf('handle->release();') < windowsDescriptorTransfer.indexOf('if (descriptor == -1)')) {
    fail('Windows descriptor transfer loses rollback ownership on conversion failure');
  }
  const windowsCreateRollback = sourceSection(
    nativeWindowsOwner,
    'bool rollback_created_windows_object(',
    'napi_value windows_create_owner_only_directory(',
    fail,
  );
  for (const required of [
    'napi_get_and_clear_last_exception(env, &primary)',
    'SetFileInformationByHandle(created->get(), FileDispositionInfo, &discard, sizeof(discard))',
    'CloseHandle(raw)',
    'FlushFileBuffers(parent)',
    'napi_set_named_property(env, primary, "cleanupError", cleanup)',
  ])
    requireText(windowsCreateRollback, required, `Windows failed-create rollback loses its exact owner or causal error: ${required}`);
  for (const [start, end, label] of [
    ['napi_value windows_create_owner_only_directory(', 'napi_value windows_publish_directory(', 'owner-only directory'],
    ['napi_value windows_create_owner_only_scratch_directory(', 'napi_value windows_describe_owner_only_regular_file(', 'scratch directory'],
    ['napi_value windows_create_owner_only_regular_file(', 'napi_value windows_create_owner_only_scratch_regular_file(', 'owner-only regular file'],
    ['napi_value windows_create_owner_only_scratch_regular_file(', 'bool windows_dacl_is_protected(', 'scratch regular file'],
  ]) {
    const creation = sourceSection(nativeWindowsOwner, start, end, fail);
    requireText(creation, 'DELETE |', `Windows ${label} create handle cannot roll back its exact object`);
    requireCount(creation, 'rollback_created_windows_object(env, &', 2, `Windows ${label} post-create failure denominator is incomplete`);
  }
  requireCount(nativeWindowsOwner, 'rollback_created_windows_object(env, &', 8, 'Windows exact failed-create rollback denominator drifted');
  for (const [start, end, name] of [
    ['napi_value windows_lock_regular_file_no_follow(', 'napi_value windows_assert_directory(', 'locked-file no-follow owner'],
    ['napi_value windows_open_regular_file_no_follow(', 'napi_value windows_append_bounded_file(', 'regular-file no-follow owner'],
  ]) {
    requireText(
      sourceSection(nativeWindowsBasic, start, end, fail),
      '!reparse_free(env, file.get(), path, "CONNECTOR_PATH_NO_FOLLOW_INVALID")',
      `Windows ${name} does not reject reparse points`,
    );
  }
  const ownerOnlyRegularFileReopen = sourceSection(
    nativeWindowsOwner,
    'napi_value windows_open_owner_only_regular_file(',
    'napi_value windows_remove_owner_only_regular_file(',
    fail,
  );
  requireText(
    ownerOnlyRegularFileReopen,
    'if (require_single_link && snapshot.links != 1) {',
    'Windows owner-only descriptor reopen ignores its requested hard-link policy',
  );
  requireText(noFollowOwner, 'secureNativeFiles.openRegularFileNoFollow(', 'Core no-follow owner bypasses the native descriptor');
  requireText(nativeTypes, 'readonly changeNs: bigint;', 'native regular-file identity omits change time');
  requireText(nativeWindowsSecurity, 'output->change_ns =\n      basic.ChangeTime.QuadPart', 'Windows regular-file identity omits handle-bound ChangeTime');
  requireText(nativePosixBase, 'uint64_t change_ns(const struct stat& status)', 'POSIX regular-file identity omits ctime');
  requireText(fsTargetDiscipline, 'left.changeNs === right.changeNs', 'shared regular-file identity ignores same-size same-mtime replacement');
  requireText(fsTargetDiscipline, "contentSha256: contentHash.digest('hex')", 'staging writer omits its exact content digest');
  requireText(
    fsTargetDiscipline,
    'if (assertRegularFileContent(expected, invalid, false, remove)) fsyncDirectory(dirname(current.path));',
    'staging cleanup can remove same-identity rewritten content',
  );
  requireText(nativeWindowsOwner, 'FILE_SHARE_READ | FILE_SHARE_DELETE', 'Windows content verification does not deny concurrent writes on its held descriptor');
  for (const [source, detail, cleanup] of [
    [portableArchiveExport, 'portable archive export', 'unlinkPublishedStagingRegularFileNoFollow(staged.path, publishedFile, invalid)'],
    [backupRestore, 'backup publication', 'unlinkPublishedStagingRegularFileNoFollow(archiveTemporary, publishedFile, backupInvalid)'],
    [supportBundle, 'support bundle publication', 'unlinkPublishedStagingRegularFileNoFollow(staged.path, publishedFile, invalid)'],
  ]) {
    requireText(source, cleanup, `${detail} reuses the pre-link staging identity during cleanup`);
  }
  for (const required of [
    'findOwnerOnlyRegularFile(destination.path, invalid, { ownerOnly: true })',
    'destinationFile.dev === staged.dev',
    'destinationFile.ino === staged.ino',
    'destinationFile.size === staged.size',
    'destinationFile.mtimeNs === staged.mtimeNs',
    'unlinkPublishedStagingRegularFileNoFollow(staged!.path, destinationFile!, invalid)',
  ])
    requireText(supportBundle, required, `support bundle cannot recover an exact publication whose native result was lost: ${required}`);
  for (const path of [
    'apps/core/src/composition/artifact-materializer.ts',
    'apps/core/src/composition/artifact-tree.ts',
    'apps/core/src/composition/bounded-file-digest.ts',
    'apps/core/src/composition/lifecycle-operation-artifact.ts',
    'apps/core/src/composition/package-format.ts',
    'apps/core/src/composition/portable-archive-file-identity.ts',
    'apps/core/src/adapters/codex/codex-rollout-history-source.ts',
    'apps/core/src/modules/source-evidence/source-directory-scan-fs.ts',
  ]) {
    if (read(path).includes('constants.O_NOFOLLOW')) fail(`production read bypasses the native no-follow owner: ${path}`);
  }
  const candidateAttestation = read('apps/core/src/candidate-attestation-main.ts');
  requireText(
    candidateAttestation,
    'return openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));',
    'sandboxed candidate bootstrap read no longer rejects links where Node supports it',
  );
  if (candidateAttestation.includes('openRegularFileNoFollow')) fail('sandboxed candidate loads a native addon to attest its own package');
  if (packageCandidate.includes("'--allow-addons'")) fail('sandboxed candidate can load package-supplied native addons');
  if (/fsyncSync|function syncPath/u.test(stableLauncherMain) || /function fsyncDirectory/u.test(stableLauncherFiles)) {
    fail('stable launcher retains POSIX-only Node directory durability');
  }
  requireText(
    stableLauncherMain,
    "join(activePair.executableRoot, 'build', 'Release', 'secure_files.node')",
    'stable launcher does not load its attested native durability owner',
  );
  requireText(stableLauncherFiles, 'baton.syncDirectory(dirname(path))', 'stable launcher store bypasses baton durability');
  if (/function fsyncDirectory/u.test(installationReset)) fail('installation reset retains a private POSIX-only directory flush');

  requireText(
    nativeWindowsSecurity,
    'EqualSid(owner, user->data()) || EqualSid(owner, default_owner.data())',
    'Windows DACL owner rejects the current token default owner',
  );
  requireText(
    nativeWindowsSecurity,
    windowsOwnerOnlySecurityContextConsumer('verify_windows_owner_only_dacl'),
    'Windows owner-only DACL verifier bypasses the current security-context owner',
  );
  requireText(
    nativeWindowsSecurity,
    windowsOwnerOnlySecurityContextConsumer('seal_windows_owner_only_dacl'),
    'Windows owner-only DACL sealer bypasses the current security-context owner',
  );
  requireText(nativeWindowsToken, 'GetTokenInformation(token.get(), InformationClass', 'Windows token SID has no native owner');
  requireText(nativeWindowsToken, 'current_windows_token_sid<TOKEN_OWNER, TokenOwner>', 'Windows DACL owner does not read the current token default owner');

  const artifactSecurityPolicy = read('apps/core/src/composition/artifact-security-platform-policy.ts');
  const windowsArtifactCopySecurity = read('apps/core/src/composition/windows-artifact-copy-security.ts');
  const windowsBackupSnapshotSecurity = read('apps/core/src/composition/windows-backup-snapshot-security.ts');
  requireText(artifactMaterializer, 'readonly copySecurity: ArtifactCopySecurity;', 'artifact materializer does not require an injected copy-security owner');
  requireText(
    artifactMaterializer,
    'let copySecurity: ArtifactCopySecuritySession | null = null;\n  try {\n    copySecurity = input.copySecurity.begin({ stagingRoot: staging, invalid });',
    'artifact copy bypasses its injected security owner',
  );
  requireText(
    artifactMaterializer,
    'copySecurity?.assertOwnedTree();\n      removeOwnedArtifactTree(root, parent, input.copySecurity.cleanup);',
    'artifact cleanup bypasses its copy-session ownership check',
  );
  if (/WindowsArtifactCopyContext|windowsParentIdentity/u.test(artifactMaterializer)) {
    fail('shared artifact materializer retains a Windows copy-security owner');
  }
  const copyVerifiedFile = sourceSection(artifactMaterializer, 'function copyVerifiedFile(', '/** Identity-pinned cleanup', fail);
  if (/process\.platform|sealWindowsOwnerOnlyPath|assertWindowsOwnerOnlyPath/u.test(copyVerifiedFile)) {
    fail('shared artifact copy path retains a Windows host or DACL selector');
  }
  if (artifactMaterializer.includes("process.platform === 'win32'")) {
    fail('shared artifact materializer retains a second Windows host selector');
  }
  requireText(
    artifactMaterializer,
    "const executable = expected.file.modeClass === 'EXECUTABLE_0755';",
    'authorized artifact cleanup does not derive executable identity from its authenticated denominator',
  );
  requireText(
    artifactMaterializer,
    "process.platform !== 'win32' && mode !== (executable ? 0o700 : 0o600)",
    'authorized artifact cleanup no longer verifies the exact POSIX mode class',
  );
  requireText(
    artifactSecurityPolicy,
    "return platform === 'win32' ? windowsArtifactSecurityPlatformPolicy : baselineArtifactSecurityPlatformPolicy;",
    'artifact security policy does not select the Windows owner exactly once',
  );
  requireText(
    artifactSecurityPolicy,
    'export const canonicalArtifactSecurityPlatformPolicy = createArtifactSecurityPlatformPolicy(process.platform);',
    'artifact security host selector is absent',
  );
  const artifactPolicyConsumers = listDirectory('apps/core/src/composition')
    .filter((name) => name.endsWith('.ts') && !name.includes('.test.'))
    .map((name) => read(`apps/core/src/composition/${name}`))
    .join('\n');
  requireCount(
    artifactPolicyConsumers,
    'createArtifactSecurityPlatformPolicy(process.platform)',
    1,
    'artifact security host selection has more than one production owner',
  );
  requireText(windowsArtifactCopySecurity, 'const chunk = Buffer.allocUnsafe(COPY_CHUNK_BYTES);', 'Windows artifact copy does not reuse one bounded chunk');
  requireText(
    windowsArtifactCopySecurity,
    [
      'let root = input.stagingRoot;',
      '    const chunk = Buffer.allocUnsafe(COPY_CHUNK_BYTES);',
      "    const directories = new Map<string, DirectoryIdentity>([['', root]]);",
    ].join('\n'),
    'Windows artifact directory cache is not seeded by the verified staging owner',
  );
  requireText(
    windowsArtifactCopySecurity,
    'secureNativeFiles.createOwnerOnlyDirectory(expected.path, BigInt(expected.dev), BigInt(expected.ino), components[depth - 1]!)',
    'Windows artifact parent creation is not bound to its verified parent handle identity',
  );
  requireText(
    windowsArtifactCopySecurity,
    'const current = ownerOnlyDirectoryIdentity(expected.path, invalid);',
    'Windows artifact parent cache bypasses owner-only identity',
  );
  requireText(
    windowsArtifactCopySecurity,
    "if (!sameDirectory(current, expected)) throw invalid('artifact parent identity changed during materialization');",
    'Windows artifact parent cache accepts identity drift',
  );
  requireText(windowsArtifactCopySecurity, 'copyChunk: () => chunk,', 'Windows artifact copy allocates a new chunk per file');
  const ownerOnlyRegularFileCreate = sourceSection(
    nativeWindowsOwner,
    'napi_value windows_create_owner_only_regular_file(',
    'napi_value windows_create_owner_only_scratch_regular_file(',
    fail,
  );
  requireText(ownerOnlyRegularFileCreate, '!seal_windows_owner_only_dacl(env, file.get(), path)', 'Windows artifact file is not sealed at creation');
  requireText(
    windowsArtifactCopySecurity,
    'const finalized = regularFileIdentity(path, invalid, { ownerOnly: true, requireSingleLink: true });',
    'Windows artifact closed-file identity or DACL is not verified',
  );
  requireText(backupRestore, 'readonly snapshotSecurity: BackupSnapshotSecurity;', 'rollback backup does not require an injected snapshot-security owner');
  const rollbackBackup = sourceSection(backupRestore, 'export async function createAuthenticatedRollbackBackup(', 'export async function createBackup(', fail);
  const snapshotSettled = rollbackBackup.indexOf('await databasePolicy.backupSnapshot({');
  const snapshotFinalized = rollbackBackup.indexOf('input.snapshotSecurity.finalizeClosedSnapshot(snapshotPath);');
  if (snapshotSettled < 0 || snapshotFinalized <= snapshotSettled) fail('rollback snapshot can be finalized before its database child is reaped');
  if (/process\.platform|sealWindowsOwnerOnlyPath|assertWindowsOwnerOnlyPath/u.test(rollbackBackup)) {
    fail('shared rollback backup retains a Windows host or DACL selector');
  }
  requireText(windowsBackupSnapshotSecurity, 'sealWindowsOwnerOnlyPath(path, false);', 'Windows rollback snapshot is not sealed after close');
  requireText(windowsBackupSnapshotSecurity, 'assertWindowsOwnerOnlyPath(path, false);', 'Windows rollback snapshot DACL is not verified after sealing');
}
