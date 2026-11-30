#include "secure_files_api.h"

namespace sapilume::secure_files {

napi_value init(napi_env env, napi_value exports) {
  napi_property_descriptor properties[] = {
#if defined(__APPLE__)
      {"openMacosProtectedFile", nullptr, open_macos_protected_file, nullptr, nullptr, nullptr, napi_default, nullptr},
#endif
      {"openDirectoryScan", nullptr, open_directory_scan, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"closeDirectoryScan", nullptr, close_directory_scan, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"readDirectoryScanPage", nullptr, read_directory_scan_page, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"watchDirectoryScan", nullptr, watch_directory_scan, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"directoryScanSawChange", nullptr, directory_scan_saw_change, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"directoryScanGeneration", nullptr, directory_scan_generation, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"directoryScanRecursiveGeneration", nullptr, directory_scan_recursive_generation, nullptr, nullptr, nullptr,
       napi_default, nullptr},
      {"directoryScanSmbMount", nullptr, directory_scan_smb_mount, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"directoryScanChangeTime", nullptr, directory_scan_change_time, nullptr, nullptr, nullptr, napi_default,
       nullptr},
      {"statDirectoryScanEntry", nullptr, stat_directory_scan_entry, nullptr, nullptr, nullptr, napi_default, nullptr},
#ifndef _WIN32
      {"assertDirectory", nullptr, assert_directory, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"ensureDirectory", nullptr, ensure_directory, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"readFile", nullptr, read_file, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"lockRegularFile", nullptr, lock_regular_file_no_follow, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"acquireProcessFence", nullptr, acquire_process_fence, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"openRegularFileNoFollow", nullptr, open_regular_file_no_follow, nullptr, nullptr, nullptr, napi_default,
       nullptr},
      {"appendBoundedFile", nullptr, append_bounded_file, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"replaceFile", nullptr, replace_file, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"replaceFileIfExact", nullptr, replace_file_if_exact, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"replaceOwnerOnlyFile", nullptr, replace_file, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"createFileIfMissingOrExact", nullptr, create_file_if_missing_or_exact, nullptr, nullptr, nullptr, napi_default,
       nullptr},
      {"removeFileIfExact", nullptr, remove_file_if_exact, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"describeDirectory", nullptr, describe_directory, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"describePublishDirectory", nullptr, describe_publish_directory, nullptr, nullptr, nullptr, napi_default,
       nullptr},
      {"ensureOwnerOnlyDirectory", nullptr, ensure_owner_only_directory, nullptr, nullptr, nullptr, napi_default,
       nullptr},
      {"createOwnerOnlyDirectory", nullptr, create_owner_only_directory, nullptr, nullptr, nullptr, napi_default,
       nullptr},
      {"publishOwnerOnlyDirectory", nullptr, publish_owner_only_directory, nullptr, nullptr, nullptr, napi_default,
       nullptr},
      {"ensureOwnerOnlyScratchDirectory", nullptr, ensure_owner_only_scratch_directory, nullptr, nullptr, nullptr,
       napi_default, nullptr},
      {"createOwnerOnlyScratchDirectory", nullptr, create_owner_only_scratch_directory, nullptr, nullptr, nullptr,
       napi_default, nullptr},
      {"describeOwnerOnlyScratchDirectory", nullptr, describe_owner_only_scratch_directory, nullptr, nullptr, nullptr,
       napi_default, nullptr},
      {"describeOwnerOnlyRegularFile", nullptr, describe_owner_only_regular_file, nullptr, nullptr, nullptr,
       napi_default, nullptr},
      {"createOwnerOnlyRegularFile", nullptr, create_owner_only_regular_file, nullptr, nullptr, nullptr, napi_default,
       nullptr},
      {"createOwnerOnlyScratchRegularFile", nullptr, create_owner_only_scratch_regular_file, nullptr, nullptr, nullptr,
       napi_default, nullptr},
      {"stabilizeOwnerOnlyScratchRegularFile", nullptr, stabilize_owner_only_scratch_regular_file, nullptr, nullptr,
       nullptr, napi_default, nullptr},
      {"openOwnerOnlyRegularFile", nullptr, open_owner_only_regular_file, nullptr, nullptr, nullptr, napi_default,
       nullptr},
      {"removeOwnerOnlyRegularFile", nullptr, remove_owner_only_regular_file, nullptr, nullptr, nullptr, napi_default,
       nullptr},
      {"removeOwnerOnlyArtifactRegularFile", nullptr, remove_owner_only_artifact_regular_file, nullptr, nullptr,
       nullptr, napi_default, nullptr},
      {"ownerOnlyLeafIsAbsent", nullptr, leaf_is_absent, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"publishOwnerOnlyRegularFile", nullptr, publish_owner_only_regular_file, nullptr, nullptr, nullptr, napi_default,
       nullptr},
      {"availableBytes", nullptr, available_bytes, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"ownerOnlyDirectoryEntries", nullptr, owner_only_directory_entries, nullptr, nullptr, nullptr, napi_default,
       nullptr},
      {"ownerOnlyScratchDirectoryEntries", nullptr, owner_only_scratch_directory_entries, nullptr, nullptr, nullptr,
       napi_default, nullptr},
      {"syncDirectory", nullptr, sync_directory, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"syncRegularFile", nullptr, sync_regular_file, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"removeOwnerOnlyDirectory", nullptr, remove_owner_only_directory, nullptr, nullptr, nullptr, napi_default,
       nullptr},
      {"removeOwnerOnlyScratchDirectory", nullptr, remove_owner_only_scratch_directory, nullptr, nullptr, nullptr,
       napi_default, nullptr},
      {"sealWindowsOwnerOnlyPath", nullptr, windows_desktop_unavailable, nullptr, nullptr, nullptr, napi_default,
       nullptr},
      {"assertWindowsOwnerOnlyPath", nullptr, windows_desktop_unavailable, nullptr, nullptr, nullptr, napi_default,
       nullptr},
#else
      {"assertDirectory", nullptr, windows_assert_directory, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"ensureDirectory", nullptr, windows_ensure_directory, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"readFile", nullptr, windows_read_file, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"lockRegularFile", nullptr, windows_lock_regular_file_no_follow, nullptr, nullptr, nullptr, napi_default,
       nullptr},
      {"acquireProcessFence", nullptr, windows_acquire_process_fence, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"openRegularFileNoFollow", nullptr, windows_open_regular_file_no_follow, nullptr, nullptr, nullptr, napi_default,
       nullptr},
      {"appendBoundedFile", nullptr, windows_append_bounded_file, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"replaceFile", nullptr, windows_replace_file, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"replaceFileIfExact", nullptr, windows_replace_file_if_exact, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"replaceOwnerOnlyFile", nullptr, windows_replace_owner_only_file, nullptr, nullptr, nullptr, napi_default,
       nullptr},
      {"createFileIfMissingOrExact", nullptr, windows_create_file_if_missing_or_exact, nullptr, nullptr, nullptr,
       napi_default, nullptr},
      {"removeFileIfExact", nullptr, windows_remove_file_if_exact, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"describeDirectory", nullptr, windows_describe_directory, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"describePublishDirectory", nullptr, windows_describe_publish_directory, nullptr, nullptr, nullptr, napi_default,
       nullptr},
      {"ensureOwnerOnlyDirectory", nullptr, windows_ensure_owner_only_directory, nullptr, nullptr, nullptr,
       napi_default, nullptr},
      {"createOwnerOnlyDirectory", nullptr, windows_create_owner_only_directory, nullptr, nullptr, nullptr,
       napi_default, nullptr},
      {"publishOwnerOnlyDirectory", nullptr, windows_publish_owner_only_directory, nullptr, nullptr, nullptr,
       napi_default, nullptr},
      {"publishWindowsDirectoryIfIdentity", nullptr, windows_publish_directory_if_identity, nullptr, nullptr, nullptr,
       napi_default, nullptr},
      {"ensureOwnerOnlyScratchDirectory", nullptr, windows_ensure_owner_only_scratch_directory, nullptr, nullptr,
       nullptr, napi_default, nullptr},
      {"createOwnerOnlyScratchDirectory", nullptr, windows_create_owner_only_scratch_directory, nullptr, nullptr,
       nullptr, napi_default, nullptr},
      {"describeOwnerOnlyScratchDirectory", nullptr, windows_describe_owner_only_scratch_directory, nullptr, nullptr,
       nullptr, napi_default, nullptr},
      {"describeOwnerOnlyRegularFile", nullptr, windows_describe_owner_only_regular_file, nullptr, nullptr, nullptr,
       napi_default, nullptr},
      {"createOwnerOnlyRegularFile", nullptr, windows_create_owner_only_regular_file, nullptr, nullptr, nullptr,
       napi_default, nullptr},
      {"createOwnerOnlyScratchRegularFile", nullptr, windows_create_owner_only_scratch_regular_file, nullptr, nullptr,
       nullptr, napi_default, nullptr},
      {"stabilizeOwnerOnlyScratchRegularFile", nullptr, windows_stabilize_owner_only_scratch_regular_file, nullptr,
       nullptr, nullptr, napi_default, nullptr},
      {"openOwnerOnlyRegularFile", nullptr, windows_open_owner_only_regular_file, nullptr, nullptr, nullptr,
       napi_default, nullptr},
      {"removeOwnerOnlyRegularFile", nullptr, windows_remove_owner_only_regular_file, nullptr, nullptr, nullptr,
       napi_default, nullptr},
      {"removeOwnerOnlyArtifactRegularFile", nullptr, windows_remove_owner_only_artifact_regular_file, nullptr, nullptr,
       nullptr, napi_default, nullptr},
      {"ownerOnlyLeafIsAbsent", nullptr, windows_owner_only_leaf_is_absent, nullptr, nullptr, nullptr, napi_default,
       nullptr},
      {"publishOwnerOnlyRegularFile", nullptr, windows_publish_owner_only_regular_file, nullptr, nullptr, nullptr,
       napi_default, nullptr},
      {"availableBytes", nullptr, windows_available_bytes, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"windowsDirectoryIsWithin", nullptr, windows_directory_is_within, nullptr, nullptr, nullptr, napi_default,
       nullptr},
      {"ownerOnlyDirectoryEntries", nullptr, windows_owner_only_directory_entries, nullptr, nullptr, nullptr,
       napi_default, nullptr},
      {"ownerOnlyScratchDirectoryEntries", nullptr, windows_owner_only_scratch_directory_entries, nullptr, nullptr,
       nullptr, napi_default, nullptr},
      {"syncDirectory", nullptr, windows_sync_directory, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"syncRegularFile", nullptr, windows_sync_regular_file, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"removeOwnerOnlyDirectory", nullptr, windows_remove_owner_only_directory, nullptr, nullptr, nullptr,
       napi_default, nullptr},
      {"removeWindowsDirectoryIfIdentity", nullptr, windows_remove_directory_if_identity, nullptr, nullptr, nullptr,
       napi_default, nullptr},
      {"removeOwnerOnlyScratchDirectory", nullptr, windows_remove_owner_only_scratch_directory, nullptr, nullptr,
       nullptr, napi_default, nullptr},
      {"sealWindowsOwnerOnlyPath", nullptr, windows_seal_owner_only_path, nullptr, nullptr, nullptr, napi_default,
       nullptr},
      {"assertWindowsOwnerOnlyPath", nullptr, windows_assert_owner_only_path, nullptr, nullptr, nullptr, napi_default,
       nullptr},
#endif
      {"readWindowsCredential", nullptr,
#ifndef _WIN32
       windows_desktop_unavailable,
#else
       windows_read_credential,
#endif
       nullptr, nullptr, nullptr, napi_default, nullptr},
      {"inspectWindowsCredential", nullptr,
#ifndef _WIN32
       windows_desktop_unavailable,
#else
       windows_inspect_credential,
#endif
       nullptr, nullptr, nullptr, napi_default, nullptr},
      {"createWindowsCredential", nullptr,
#ifndef _WIN32
       windows_desktop_unavailable,
#else
       windows_create_credential,
#endif
       nullptr, nullptr, nullptr, napi_default, nullptr},
      {"deleteWindowsCredential", nullptr,
#ifndef _WIN32
       windows_desktop_unavailable,
#else
       windows_delete_credential,
#endif
       nullptr, nullptr, nullptr, napi_default, nullptr},
      {"readMacosCredential", nullptr,
#if defined(__APPLE__)
       macos_read_credential,
#else
       macos_keychain_unavailable,
#endif
       nullptr, nullptr, nullptr, napi_default, nullptr},
      {"hasMacosCredential", nullptr,
#if defined(__APPLE__)
       macos_has_credential,
#else
       macos_keychain_unavailable,
#endif
       nullptr, nullptr, nullptr, napi_default, nullptr},
      {"createMacosCredential", nullptr,
#if defined(__APPLE__)
       macos_create_credential,
#else
       macos_keychain_unavailable,
#endif
       nullptr, nullptr, nullptr, napi_default, nullptr},
      {"macosCredentialAccessIsCurrent", nullptr,
#if defined(__APPLE__)
       macos_credential_access_is_current,
#else
       macos_keychain_unavailable,
#endif
       nullptr, nullptr, nullptr, napi_default, nullptr},
      {"repairMacosCredentialAccess", nullptr,
#if defined(__APPLE__)
       macos_repair_credential_access,
#else
       macos_keychain_unavailable,
#endif
       nullptr, nullptr, nullptr, napi_default, nullptr},
      {"deleteMacosCredential", nullptr,
#if defined(__APPLE__)
       macos_delete_credential,
#else
       macos_keychain_unavailable,
#endif
       nullptr, nullptr, nullptr, napi_default, nullptr},
      {"describeWindowsCoreTask", nullptr,
#ifndef _WIN32
       windows_desktop_unavailable,
#else
       windows_describe_core_task,
#endif
       nullptr, nullptr, nullptr, napi_default, nullptr},
      {"installWindowsCoreTask", nullptr,
#ifndef _WIN32
       windows_desktop_unavailable,
#else
       windows_install_core_task,
#endif
       nullptr, nullptr, nullptr, napi_default, nullptr},
      {"replaceWindowsCoreTaskIfExact", nullptr,
#ifndef _WIN32
       windows_desktop_unavailable,
#else
       windows_replace_core_task_if_exact,
#endif
       nullptr, nullptr, nullptr, napi_default, nullptr},
      {"runWindowsCoreTask", nullptr,
#ifndef _WIN32
       windows_desktop_unavailable,
#else
       windows_run_core_task,
#endif
       nullptr, nullptr, nullptr, napi_default, nullptr},
      {"stopWindowsCoreTask", nullptr,
#ifndef _WIN32
       windows_desktop_unavailable,
#else
       windows_stop_core_task,
#endif
       nullptr, nullptr, nullptr, napi_default, nullptr},
      {"removeWindowsCoreTaskIfExact", nullptr,
#ifndef _WIN32
       windows_desktop_unavailable,
#else
       windows_remove_core_task_if_exact,
#endif
       nullptr, nullptr, nullptr, napi_default, nullptr},
      {"windowsProcessIdentity", nullptr,
#ifndef _WIN32
       windows_desktop_unavailable,
#else
       windows_process_identity,
#endif
       nullptr, nullptr, nullptr, napi_default, nullptr},
      {"windowsProcessRecord", nullptr,
#ifndef _WIN32
       windows_desktop_unavailable,
#else
       windows_process_record,
#endif
       nullptr, nullptr, nullptr, napi_default, nullptr},
      {"windowsProcessWorkingSet", nullptr,
#ifndef _WIN32
       windows_desktop_unavailable,
#else
       windows_process_working_set,
#endif
       nullptr, nullptr, nullptr, napi_default, nullptr},
      {"createWindowsOfficeSandboxProfile", nullptr,
#ifndef _WIN32
       windows_desktop_unavailable,
#else
       windows_create_office_sandbox_profile,
#endif
       nullptr, nullptr, nullptr, napi_default, nullptr},
      {"assertWindowsOfficeSandboxWorkspace", nullptr,
#ifndef _WIN32
       windows_desktop_unavailable,
#else
       windows_assert_office_sandbox_workspace,
#endif
       nullptr, nullptr, nullptr, napi_default, nullptr},
      {"pinWindowsOfficeSandboxProcess", nullptr,
#ifndef _WIN32
       windows_desktop_unavailable,
#else
       windows_pin_office_sandbox_process,
#endif
       nullptr, nullptr, nullptr, napi_default, nullptr},
      {"settleWindowsOfficeSandboxProcess", nullptr,
#ifndef _WIN32
       windows_desktop_unavailable,
#else
       windows_settle_office_sandbox_process,
#endif
       nullptr, nullptr, nullptr, napi_default, nullptr},
      {"terminateWindowsOfficeSandboxProcess", nullptr,
#ifndef _WIN32
       windows_desktop_unavailable,
#else
       windows_terminate_office_sandbox_process,
#endif
       nullptr, nullptr, nullptr, napi_default, nullptr},
      {"deleteWindowsOfficeSandboxProfile", nullptr,
#ifndef _WIN32
       windows_desktop_unavailable,
#else
       windows_delete_office_sandbox_profile,
#endif
       nullptr, nullptr, nullptr, napi_default, nullptr},
  };
  napi_define_properties(env, exports, sizeof(properties) / sizeof(properties[0]), properties);
  return exports;
}

} // namespace sapilume::secure_files

NAPI_MODULE(NODE_GYP_MODULE_NAME, sapilume::secure_files::init)
