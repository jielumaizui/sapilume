export const FILESYSTEM_PLATFORM_MUTATIONS = Object.freeze([
  {
    order: 221,
    mutation: [
      'artifact copy bypasses the injected security session',
      'apps/core/src/composition/artifact-materializer.ts',
      'copySecurity = input.copySecurity.begin({ stagingRoot: staging, invalid });',
      'copySecurity = baselineArtifactCopySecurity.begin({ stagingRoot: staging, invalid });',
    ],
  },
  {
    order: 222,
    mutation: [
      'artifact cleanup omits created-file and directory ownership checks',
      'apps/core/src/composition/artifact-materializer.ts',
      '      copySecurity?.assertOwnedTree();\n',
      '',
    ],
  },
  {
    order: 200,
    mutation: [
      'Windows conditional creation overwrites a competing publisher',
      'packages/agent-connector-bridge/native/secure_files_windows_basic.cc',
      'parent.get(), leaf, false, kNtFileRenameInformation, path,',
      'parent.get(), leaf, true, kNtFileRenameInformation, path,',
    ],
  },
  {
    order: 10,
    mutation: [
      'Windows stable replacement publishes before owner-only sealing',
      'packages/agent-connector-bridge/native/secure_files_windows_basic.cc',
      '  if (owner_only && !seal_windows_owner_only_dacl(env, file.get(), path)) {\n',
      '  if (false) {\n',
    ],
  },
  {
    order: 11,
    mutation: [
      'Windows stable replacement drops the DACL control rights from its temporary handle',
      'packages/agent-connector-bridge/native/secure_files_windows_basic.cc',
      'FILE_WRITE_DATA | FILE_READ_ATTRIBUTES | SYNCHRONIZE | DELETE | security_access',
      'FILE_WRITE_DATA | FILE_READ_ATTRIBUTES | SYNCHRONIZE | DELETE',
    ],
  },
  {
    order: 12,
    mutation: [
      'Windows atomic publication drops its bounded minifilter contention budget',
      'packages/agent-connector-bridge/native/secure_files_windows_security.cc',
      'constexpr DWORD retry_delays_ms[] = {0, 10, 25, 50, 100, 200};',
      'constexpr DWORD retry_delays_ms[] = {0};',
    ],
  },
  {
    order: 59,
    mutation: [
      'native Windows reparse rejection omitted',
      'packages/agent-connector-bridge/native/secure_files_windows_basic.cc',
      '      !reparse_free(env, file.get(), path, "CONNECTOR_PATH_NO_FOLLOW_INVALID"))\n    return nullptr;',
      '      false)\n    return nullptr;',
    ],
  },
  {
    order: 60,
    mutation: [
      'Windows regular-file ChangeTime identity omitted',
      'packages/agent-connector-bridge/native/secure_files_windows_security.cc',
      'output->change_ns =\n      basic.ChangeTime.QuadPart',
      'output->change_ns =\n      basic.LastWriteTime.QuadPart',
    ],
  },
  {
    order: 61,
    mutation: [
      'shared regular-file identity ignores same-tick replacement',
      'apps/core/src/composition/fs-target-discipline.ts',
      'left.mtimeNs === right.mtimeNs && left.changeNs === right.changeNs',
      'left.mtimeNs === right.mtimeNs',
    ],
  },
  {
    order: 62,
    mutation: [
      'staging writer content digest omitted',
      'apps/core/src/composition/fs-target-discipline.ts',
      "return { ...identity, contentSha256: contentHash.digest('hex') };",
      'return identity;',
    ],
  },
  {
    order: 63,
    mutation: [
      'same-identity rewritten staging cleanup accepted',
      'apps/core/src/composition/fs-target-discipline.ts',
      "if (hash.digest('hex') !== expected.contentSha256) throw invalid('regular file content changed');",
      "if (false) throw invalid('regular file content changed');",
    ],
  },
  {
    order: 64,
    mutation: [
      'Windows content verification permits concurrent writes',
      'packages/agent-connector-bridge/native/secure_files_windows_owner.cc',
      'FILE_SHARE_READ | FILE_SHARE_DELETE) ||',
      'FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE) ||',
    ],
  },
  {
    order: 65,
    mutation: [
      'portable export reuses pre-link staging identity',
      'apps/core/src/composition/portable-archive-export.ts',
      'unlinkPublishedStagingRegularFileNoFollow(staged.path, publishedFile, invalid)',
      'unlinkRegularFileNoFollow(staged.path, staged, invalid)',
    ],
  },
  {
    order: 66,
    mutation: [
      'backup reuses pre-link staging identity',
      'apps/core/src/composition/backup-restore.ts',
      'unlinkPublishedStagingRegularFileNoFollow(archiveTemporary, publishedFile, backupInvalid)',
      'unlinkRegularFileNoFollow(archiveTemporary, staged, backupInvalid)',
    ],
  },
  {
    order: 67,
    mutation: [
      'support bundle reuses pre-link staging identity',
      'apps/core/src/composition/support-bundle.ts',
      'unlinkPublishedStagingRegularFileNoFollow(staged.path, publishedFile, invalid)',
      'unlinkRegularFileNoFollow(staged.path, staged, invalid)',
    ],
  },
  {
    order: 207,
    mutation: [
      'support bundle loses exact after-link publication recovery',
      'apps/core/src/composition/support-bundle.ts',
      '          destinationFile.dev === staged.dev &&',
      '          false &&',
    ],
  },
  {
    order: 68,
    mutation: [
      'Windows descriptor bypasses Node libuv owner',
      'packages/agent-connector-bridge/native/secure_files_windows_security.cc',
      'const int descriptor = uv_open_osfhandle(raw);',
      'const int descriptor = _open_osfhandle(reinterpret_cast<intptr_t>(raw), _O_RDONLY);',
    ],
  },
  {
    order: 69,
    mutation: [
      'Windows libuv socket-header order regresses',
      'packages/agent-connector-bridge/native/secure_files_windows_security.cc',
      '#include <uv.h>\n\n#endif\n\n#include "secure_files_windows_internal.h"',
      '#include "secure_files_windows_internal.h"\n\n#endif\n\n#include <uv.h>',
    ],
  },
  {
    order: 70,
    mutation: [
      'Windows directory-creation parent flush access omitted',
      'packages/agent-connector-bridge/native/secure_files_windows_owner.cc',
      [
        'open_windows_directory(env, parent_path, false, &parent, READ_CONTROL | FILE_WRITE_DATA) ||',
        '      !verify_windows_scratch_directory_dacl(env, parent.get(), parent_path))',
        '    return nullptr;',
        '  WindowsFileSnapshot parent_snapshot{};',
        '  if (!windows_expected_directory(env, parent.get(), parent_path, args[1], args[2], &parent_snapshot))',
        '    return nullptr;',
        '  const std::string path = parent_path + "\\\\" + leaf_text;',
        '  WindowsHandle directory;',
      ].join('\n'),
      [
        'open_windows_directory(env, parent_path, false, &parent, READ_CONTROL) ||',
        '      !verify_windows_scratch_directory_dacl(env, parent.get(), parent_path))',
        '    return nullptr;',
        '  WindowsFileSnapshot parent_snapshot{};',
        '  if (!windows_expected_directory(env, parent.get(), parent_path, args[1], args[2], &parent_snapshot))',
        '    return nullptr;',
        '  const std::string path = parent_path + "\\\\" + leaf_text;',
        '  WindowsHandle directory;',
      ].join('\n'),
    ],
  },
  {
    order: 71,
    mutation: [
      'Windows published-directory parent DACL read access omitted',
      'packages/agent-connector-bridge/native/secure_files_windows_owner.cc',
      'FILE_WRITE_DATA | READ_CONTROL',
      'FILE_WRITE_DATA',
    ],
  },
  {
    order: 72,
    mutation: [
      'Windows artifact copy security skips cached parent DACL verification',
      'apps/core/src/composition/windows-artifact-copy-security.ts',
      'const current = ownerOnlyDirectoryIdentity(expected.path, invalid);',
      'const current = directoryIdentity(expected.path, invalid);',
    ],
  },
  {
    order: 73,
    mutation: [
      'Windows create collision loses EEXIST normalization',
      'packages/agent-connector-bridge/native/secure_files_windows_security.cc',
      [
        '  if (error == ERROR_ALREADY_EXISTS || error == ERROR_FILE_EXISTS) {',
        '    throw_error(env, "EEXIST", "EEXIST: already exists: " + path);',
        '    return;',
        '  }',
        '',
      ].join('\n'),
      '',
    ],
  },
  {
    order: 89,
    mutation: [
      'Windows staging-file flush access omitted',
      'packages/agent-connector-bridge/native/secure_files_windows_owner.cc',
      'FILE_READ_DATA | FILE_WRITE_DATA | FILE_READ_ATTRIBUTES | FILE_WRITE_ATTRIBUTES',
      'FILE_READ_DATA | FILE_READ_ATTRIBUTES | FILE_WRITE_ATTRIBUTES',
    ],
  },
  {
    order: 90,
    mutation: [
      'candidate bootstrap no-follow omitted',
      'apps/core/src/candidate-attestation-main.ts',
      'return openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));',
      'return openSync(path, constants.O_RDONLY);',
    ],
  },
  {
    order: 92,
    mutation: [
      'unused Windows security implementation header restored',
      'packages/agent-connector-bridge/native/secure_files_common.h',
      '#include <windows.h>\n',
      '#include <secext.h>\n#include <windows.h>\n',
    ],
  },
  {
    order: 93,
    mutation: [
      'Windows cross-translation-unit declaration omitted',
      'packages/agent-connector-bridge/native/secure_files_windows_internal.h',
      'DWORD nt_status_to_windows_error(NTSTATUS status);\n',
      '',
    ],
  },
  {
    order: 94,
    mutation: [
      'NT hard-link ABI class drift',
      'packages/agent-connector-bridge/native/secure_files_windows_internal.h',
      'inline constexpr ULONG kNtFileLinkInformation = 11;',
      'inline constexpr ULONG kNtFileLinkInformation = 12;',
    ],
  },
  {
    order: 95,
    mutation: [
      'Task metadata restored to registration info',
      'packages/agent-connector-bridge/native/secure_files_windows_desktop.cc',
      'result = definition.get()->get_Data(&metadata);',
      'result = registration.get()->get_Data(&metadata);',
    ],
  },
  {
    order: 96,
    mutation: ['Credential Manager header omitted', 'packages/agent-connector-bridge/native/secure_files_windows_credentials.cc', '#include <wincred.h>\n', ''],
  },
  {
    order: 97,
    mutation: [
      'Windows NT root regresses to double slash',
      'packages/agent-connector-bridge/native/secure_files_windows_security.cc',
      '  *root = L"\\\\??\\\\";\n',
      '  *root = L"\\\\\\\\??\\\\";\n',
    ],
  },
  {
    order: 98,
    mutation: [
      'owner-only directory inheritance omitted',
      'packages/agent-connector-bridge/native/secure_files_windows_security.cc',
      '                : static_cast<BYTE>(OBJECT_INHERIT_ACE | CONTAINER_INHERIT_ACE);',
      '                : 0;',
    ],
  },
  {
    order: 99,
    mutation: [
      'elevated Windows token default owner rejected',
      'packages/agent-connector-bridge/native/secure_files_windows_security.cc',
      'EqualSid(owner, user->data()) || EqualSid(owner, default_owner.data())',
      'EqualSid(owner, user->data()) || EqualSid(owner, user->data())',
    ],
  },
  {
    order: 100,
    mutation: [
      'owner-only DACL verifier bypasses elevated token ownership',
      'packages/agent-connector-bridge/native/secure_files_windows_security.cc',
      [
        'bool verify_windows_owner_only_dacl(napi_env env, HANDLE file, const std::string& path) {',
        '  std::vector<BYTE> user;',
        '  std::vector<BYTE> system;',
        '  std::vector<BYTE> administrators;',
        '  if (!current_security_context_owns_windows_path(env, file, path, &user, &system, &administrators))',
      ].join('\n'),
      [
        'bool verify_windows_owner_only_dacl(napi_env env, HANDLE file, const std::string& path) {',
        '  std::vector<BYTE> user;',
        '  std::vector<BYTE> system;',
        '  std::vector<BYTE> administrators;',
        '  if (!current_windows_user_sid(env, path, "WINDOWS_OWNER_ONLY_DACL_UNAVAILABLE", &user))',
      ].join('\n'),
    ],
  },
  {
    order: 101,
    mutation: [
      'owner-only DACL sealer bypasses elevated token ownership',
      'packages/agent-connector-bridge/native/secure_files_windows_security.cc',
      [
        'bool seal_windows_owner_only_dacl(napi_env env, HANDLE file, const std::string& path) {',
        '  std::vector<BYTE> user;',
        '  std::vector<BYTE> system;',
        '  std::vector<BYTE> administrators;',
        '  if (!current_security_context_owns_windows_path(env, file, path, &user, &system, &administrators))',
      ].join('\n'),
      [
        'bool seal_windows_owner_only_dacl(napi_env env, HANDLE file, const std::string& path) {',
        '  std::vector<BYTE> user;',
        '  std::vector<BYTE> system;',
        '  std::vector<BYTE> administrators;',
        '  if (!current_windows_user_sid(env, path, "WINDOWS_OWNER_ONLY_DACL_UNAVAILABLE", &user))',
      ].join('\n'),
    ],
  },
  {
    order: 103,
    mutation: [
      'Windows native addon SDK target contract omitted',
      'packages/agent-connector-bridge/binding.gyp',
      '          "defines": ["_WIN32_WINNT=0x0A00", "WINVER=0x0A00"]\n',
      '          "defines": ["_WIN32_WINNT=0x0601", "WINVER=0x0601"]\n',
    ],
  },
  {
    order: 104,
    mutation: [
      'Windows Office launcher SDK target contract omitted',
      'packages/agent-connector-bridge/binding.gyp',
      '          "defines": ["_WIN32_WINNT=0x0A00", "WINVER=0x0A00"],\n',
      '          "defines": ["_WIN32_WINNT=0x0601", "WINVER=0x0601"],\n',
    ],
  },
  {
    order: 120,
    mutation: [
      'exited Windows process regains a stale lock identity',
      'packages/agent-connector-bridge/native/secure_files_windows_process.cc',
      '  if (wait == WAIT_OBJECT_0)\n    return ProcessOpenResult::absent;\n',
      '',
    ],
  },
  {
    order: 121,
    mutation: [
      'process liveness returns to exit-code checks',
      'packages/agent-connector-bridge/native/secure_files_windows_process.cc',
      '  const DWORD wait = WaitForSingleObject(process.get(), 0);\n',
      '  DWORD exit_code = 0;\n  GetExitCodeProcess(process.get(), &exit_code);\n  const DWORD wait = exit_code == 259 ? WAIT_TIMEOUT : WAIT_OBJECT_0;\n',
    ],
  },
  {
    order: 122,
    mutation: [
      'Windows directory traversal regains create access on every ancestor',
      'packages/agent-connector-bridge/native/secure_files_windows_security.cc',
      'FILE_LIST_DIRECTORY | FILE_TRAVERSE | FILE_READ_ATTRIBUTES | SYNCHRONIZE | final_extra_access;',
      'FILE_LIST_DIRECTORY | FILE_TRAVERSE | FILE_READ_ATTRIBUTES | SYNCHRONIZE | final_extra_access |\n            (create ? FILE_ADD_SUBDIRECTORY : 0);',
    ],
  },
  {
    order: 163,
    mutation: [
      'Windows owner-only descriptor reopen ignores its requested hard-link policy',
      'packages/agent-connector-bridge/native/secure_files_windows_owner.cc',
      [
        '  if (!windows_snapshot(env, file.get(), path, &snapshot) ||',
        '      !expected_windows_regular_identity(env, snapshot, args[1], args[2], args[3], args[4], args[5], path))',
        '    return nullptr;',
        '  if (require_single_link && snapshot.links != 1) {',
        '    throw_error(env, "CONNECTOR_PATH_OWNER_ONLY_INVALID", "regular file has an unexpected hard link: " + path);',
        '    return nullptr;',
        '  }',
      ].join('\n'),
      [
        '  if (!windows_snapshot(env, file.get(), path, &snapshot) ||',
        '      !expected_windows_regular_identity(env, snapshot, args[1], args[2], args[3], args[4], args[5], path))',
        '    return nullptr;',
      ].join('\n'),
    ],
  },
  {
    order: 164,
    mutation: [
      'Windows atomic replacement skips exact sibling recovery',
      'packages/agent-connector-bridge/native/secure_files_windows_basic.cc',
      '  if (!recover_windows_replace_temporary(env, parent, temporary, path))\n    return false;',
      '  if (false)\n    return false;',
    ],
  },
  {
    order: 165,
    mutation: [
      'Windows replacement sibling recovery accepts hard links',
      'packages/agent-connector-bridge/native/secure_files_windows_basic.cc',
      '  if (snapshot.links != 1) {',
      '  if (snapshot.links == 0) {',
    ],
  },
  {
    order: 166,
    mutation: [
      'Windows replacement temporary cleanup result is ignored',
      'packages/agent-connector-bridge/native/secure_files_windows_basic.cc',
      '  if (SetFileInformationByHandle(file, FileDispositionInfo, &discard, sizeof(discard)))\n    return true;',
      '  SetFileInformationByHandle(file, FileDispositionInfo, &discard, sizeof(discard));\n  return true;',
    ],
  },
  {
    order: 201,
    mutation: [
      'Windows custom destination substitutes textual containment for directory identity',
      'apps/core/src/composition/fs-target-discipline.ts',
      'secureNativeFiles.windowsDirectoryIsWithin(parent.path, BigInt(parent.dev), BigInt(parent.ino), data.path, BigInt(data.dev), BigInt(data.ino))',
      'inside(parent.path, data.path)',
    ],
  },
  {
    order: 202,
    mutation: [
      'Windows ancestry permits ancestor rename during identity validation',
      'packages/agent-connector-bridge/native/secure_files_windows_storage.cc',
      'nullptr, FILE_SHARE_READ | FILE_SHARE_WRITE, 0)',
      'nullptr, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, 0)',
    ],
  },
  {
    order: 203,
    mutation: [
      'Windows ancestry omits the final expected directory identity',
      'packages/agent-connector-bridge/native/secure_files_windows_storage.cc',
      'if (current.dev != expected.dev || current.ino != expected.ino)',
      'if (false)',
    ],
  },
  {
    order: 204,
    mutation: [
      'Windows failed create drops one exact-handle rollback branch',
      'packages/agent-connector-bridge/native/secure_files_windows_owner.cc',
      `  if (!reparse_free(env, directory.get(), path, "CONNECTOR_PATH_CREATE_FAILED") ||
      !seal_windows_owner_only_dacl(env, directory.get(), path)) {
    rollback_created_windows_object(env, &directory, parent.get(), path);
    return nullptr;
  }`,
      `  if (!reparse_free(env, directory.get(), path, "CONNECTOR_PATH_CREATE_FAILED") ||
      !seal_windows_owner_only_dacl(env, directory.get(), path)) {
    return nullptr;
  }`,
    ],
  },
  {
    order: 205,
    mutation: [
      'Windows descriptor conversion releases rollback ownership before libuv accepts it',
      'packages/agent-connector-bridge/native/secure_files_windows_security.cc',
      '  const HANDLE raw = handle->get();',
      '  const HANDLE raw = handle->release();',
    ],
  },
  {
    order: 206,
    mutation: [
      'Windows failed-create rollback drops its primary cleanup error binding',
      'packages/agent-connector-bridge/native/secure_files_windows_owner.cc',
      '        napi_set_named_property(env, primary, "cleanupError", cleanup);',
      '        void cleanup;',
    ],
  },
  {
    order: 227,
    mutation: [
      'Windows native read omits strict UTF-8 validation',
      'packages/agent-connector-bridge/native/secure_files_windows_basic.cc',
      'if (!valid_utf8_bytes(content)) {',
      'if (false) {',
    ],
  },
  {
    order: 228,
    mutation: [
      'POSIX native read omits strict UTF-8 validation',
      'packages/agent-connector-bridge/native/secure_files_posix_base.cc',
      'if (!valid_utf8_bytes(content)) {',
      'if (false) {',
    ],
  },
  {
    order: 229,
    mutation: [
      'shared native UTF-8 owner permits overlong or non-scalar encodings',
      'packages/agent-connector-bridge/native/secure_files_common.h',
      'point < minimum || point > 0x10ffff || (point >= 0xd800 && point <= 0xdfff)',
      'false',
    ],
  },
  {
    order: 230,
    mutation: [
      'Windows native read validates UTF-8 after lossy conversion',
      'packages/agent-connector-bridge/native/secure_files_windows_basic.cc',
      [
        '  if (!valid_utf8_bytes(content)) {',
        '    throw_error(env, "CONNECTOR_PATH_INVALID_UTF8", "file is not valid UTF-8");',
        '    return nullptr;',
        '  }',
        '  napi_value result;',
        '  napi_create_object(env, &result);',
        '  napi_value value;',
        '  napi_create_string_utf8(env, content.data(), content.size(), &value);',
        '',
      ].join('\n'),
      [
        '  napi_value result;',
        '  napi_create_object(env, &result);',
        '  napi_value value;',
        '  napi_create_string_utf8(env, content.data(), content.size(), &value);',
        '  if (!valid_utf8_bytes(content)) {',
        '    throw_error(env, "CONNECTOR_PATH_INVALID_UTF8", "file is not valid UTF-8");',
        '    return nullptr;',
        '  }',
        '',
      ].join('\n'),
    ],
  },
]);
