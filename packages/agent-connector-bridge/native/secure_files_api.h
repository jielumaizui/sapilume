#pragma once

#include "secure_files_common.h"

namespace sapilume::secure_files {

#if defined(__APPLE__)
napi_value open_macos_protected_file(napi_env, napi_callback_info);
napi_value macos_has_credential(napi_env, napi_callback_info);
napi_value macos_read_credential(napi_env, napi_callback_info);
napi_value macos_create_credential(napi_env, napi_callback_info);
napi_value macos_credential_access_is_current(napi_env, napi_callback_info);
napi_value macos_repair_credential_access(napi_env, napi_callback_info);
napi_value macos_delete_credential(napi_env, napi_callback_info);
#else
napi_value macos_keychain_unavailable(napi_env, napi_callback_info);
#endif

#ifndef _WIN32
napi_value assert_directory(napi_env, napi_callback_info);
napi_value ensure_directory(napi_env, napi_callback_info);
napi_value read_file(napi_env, napi_callback_info);
napi_value lock_regular_file_no_follow(napi_env, napi_callback_info);
napi_value acquire_process_fence(napi_env, napi_callback_info);
napi_value open_regular_file_no_follow(napi_env, napi_callback_info);
napi_value append_bounded_file(napi_env, napi_callback_info);
napi_value replace_file(napi_env, napi_callback_info);
napi_value replace_file_if_exact(napi_env, napi_callback_info);
napi_value create_file_if_missing_or_exact(napi_env, napi_callback_info);
napi_value remove_file_if_exact(napi_env, napi_callback_info);
napi_value describe_directory(napi_env, napi_callback_info);
napi_value describe_publish_directory(napi_env, napi_callback_info);
napi_value ensure_owner_only_directory(napi_env, napi_callback_info);
napi_value create_owner_only_directory(napi_env, napi_callback_info);
napi_value publish_owner_only_directory(napi_env, napi_callback_info);
napi_value ensure_owner_only_scratch_directory(napi_env, napi_callback_info);
napi_value create_owner_only_scratch_directory(napi_env, napi_callback_info);
napi_value describe_owner_only_scratch_directory(napi_env, napi_callback_info);
napi_value describe_owner_only_regular_file(napi_env, napi_callback_info);
napi_value create_owner_only_regular_file(napi_env, napi_callback_info);
napi_value create_owner_only_scratch_regular_file(napi_env, napi_callback_info);
napi_value stabilize_owner_only_scratch_regular_file(napi_env, napi_callback_info);
napi_value open_owner_only_regular_file(napi_env, napi_callback_info);
napi_value remove_owner_only_regular_file(napi_env, napi_callback_info);
napi_value remove_owner_only_artifact_regular_file(napi_env, napi_callback_info);
napi_value leaf_is_absent(napi_env, napi_callback_info);
napi_value publish_owner_only_regular_file(napi_env, napi_callback_info);
napi_value available_bytes(napi_env, napi_callback_info);
napi_value owner_only_directory_entries(napi_env, napi_callback_info);
napi_value owner_only_scratch_directory_entries(napi_env, napi_callback_info);
napi_value sync_directory(napi_env, napi_callback_info);
napi_value sync_regular_file(napi_env, napi_callback_info);
napi_value remove_owner_only_directory(napi_env, napi_callback_info);
napi_value remove_owner_only_scratch_directory(napi_env, napi_callback_info);
#else
napi_value windows_assert_directory(napi_env, napi_callback_info);
napi_value windows_acquire_process_fence(napi_env, napi_callback_info);
napi_value windows_ensure_directory(napi_env, napi_callback_info);
napi_value windows_read_file(napi_env, napi_callback_info);
napi_value windows_lock_regular_file_no_follow(napi_env, napi_callback_info);
napi_value windows_open_regular_file_no_follow(napi_env, napi_callback_info);
napi_value windows_append_bounded_file(napi_env, napi_callback_info);
napi_value windows_replace_file(napi_env, napi_callback_info);
napi_value windows_replace_file_if_exact(napi_env, napi_callback_info);
napi_value windows_replace_owner_only_file(napi_env, napi_callback_info);
napi_value windows_create_file_if_missing_or_exact(napi_env, napi_callback_info);
napi_value windows_remove_file_if_exact(napi_env, napi_callback_info);
napi_value windows_describe_directory(napi_env, napi_callback_info);
napi_value windows_describe_publish_directory(napi_env, napi_callback_info);
napi_value windows_ensure_owner_only_directory(napi_env, napi_callback_info);
napi_value windows_create_owner_only_directory(napi_env, napi_callback_info);
napi_value windows_publish_owner_only_directory(napi_env, napi_callback_info);
napi_value windows_publish_directory_if_identity(napi_env, napi_callback_info);
napi_value windows_ensure_owner_only_scratch_directory(napi_env, napi_callback_info);
napi_value windows_create_owner_only_scratch_directory(napi_env, napi_callback_info);
napi_value windows_describe_owner_only_scratch_directory(napi_env, napi_callback_info);
napi_value windows_describe_owner_only_regular_file(napi_env, napi_callback_info);
napi_value windows_create_owner_only_regular_file(napi_env, napi_callback_info);
napi_value windows_create_owner_only_scratch_regular_file(napi_env, napi_callback_info);
napi_value windows_stabilize_owner_only_scratch_regular_file(napi_env, napi_callback_info);
napi_value windows_open_owner_only_regular_file(napi_env, napi_callback_info);
napi_value windows_remove_owner_only_regular_file(napi_env, napi_callback_info);
napi_value windows_remove_owner_only_artifact_regular_file(napi_env, napi_callback_info);
napi_value windows_owner_only_leaf_is_absent(napi_env, napi_callback_info);
napi_value windows_publish_owner_only_regular_file(napi_env, napi_callback_info);
napi_value windows_available_bytes(napi_env, napi_callback_info);
napi_value windows_directory_is_within(napi_env, napi_callback_info);
napi_value windows_owner_only_directory_entries(napi_env, napi_callback_info);
napi_value windows_owner_only_scratch_directory_entries(napi_env, napi_callback_info);
napi_value windows_sync_directory(napi_env, napi_callback_info);
napi_value windows_sync_regular_file(napi_env, napi_callback_info);
napi_value windows_remove_owner_only_directory(napi_env, napi_callback_info);
napi_value windows_remove_directory_if_identity(napi_env, napi_callback_info);
napi_value windows_remove_owner_only_scratch_directory(napi_env, napi_callback_info);
napi_value windows_seal_owner_only_path(napi_env, napi_callback_info);
napi_value windows_assert_owner_only_path(napi_env, napi_callback_info);
napi_value windows_read_credential(napi_env, napi_callback_info);
napi_value windows_inspect_credential(napi_env, napi_callback_info);
napi_value windows_create_credential(napi_env, napi_callback_info);
napi_value windows_delete_credential(napi_env, napi_callback_info);
napi_value windows_describe_core_task(napi_env, napi_callback_info);
napi_value windows_install_core_task(napi_env, napi_callback_info);
napi_value windows_replace_core_task_if_exact(napi_env, napi_callback_info);
napi_value windows_run_core_task(napi_env, napi_callback_info);
napi_value windows_stop_core_task(napi_env, napi_callback_info);
napi_value windows_remove_core_task_if_exact(napi_env, napi_callback_info);
napi_value windows_process_identity(napi_env, napi_callback_info);
napi_value windows_process_record(napi_env, napi_callback_info);
napi_value windows_process_working_set(napi_env, napi_callback_info);
napi_value windows_create_office_sandbox_profile(napi_env, napi_callback_info);
napi_value windows_assert_office_sandbox_workspace(napi_env, napi_callback_info);
napi_value windows_pin_office_sandbox_process(napi_env, napi_callback_info);
napi_value windows_settle_office_sandbox_process(napi_env, napi_callback_info);
napi_value windows_terminate_office_sandbox_process(napi_env, napi_callback_info);
napi_value windows_delete_office_sandbox_profile(napi_env, napi_callback_info);
#endif

napi_value init(napi_env env, napi_value exports);
napi_value open_directory_scan(napi_env, napi_callback_info);
napi_value close_directory_scan(napi_env, napi_callback_info);
napi_value read_directory_scan_page(napi_env, napi_callback_info);
napi_value directory_scan_generation(napi_env, napi_callback_info);
napi_value directory_scan_recursive_generation(napi_env, napi_callback_info);
napi_value watch_directory_scan(napi_env, napi_callback_info);
napi_value directory_scan_saw_change(napi_env, napi_callback_info);
napi_value directory_scan_smb_mount(napi_env, napi_callback_info);
napi_value directory_scan_change_time(napi_env, napi_callback_info);
napi_value stat_directory_scan_entry(napi_env, napi_callback_info);

} // namespace sapilume::secure_files
