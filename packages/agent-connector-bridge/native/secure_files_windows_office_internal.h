#pragma once

#include "secure_files_windows_internal.h"

#ifdef _WIN32

namespace sapilume::secure_files {

inline constexpr char kOfficeSandboxInvalid[] = "WINDOWS_OFFICE_SANDBOX_INVALID";
inline constexpr char kOfficeSandboxUnavailable[] = "WINDOWS_OFFICE_SANDBOX_UNAVAILABLE";
inline constexpr char kOfficeSandboxCleanupFailed[] = "WINDOWS_OFFICE_SANDBOX_CLEANUP_FAILED";
inline constexpr char kOfficeSandboxRollbackFailed[] = "WINDOWS_OFFICE_SANDBOX_ROLLBACK_FAILED";

bool office_profile_name(const std::string& name);
std::string office_process_identity(const FILETIME& value);
bool dword_value(napi_env env, napi_value value, DWORD* output);
bool exact_process_parent(napi_env env, DWORD pid, DWORD expected_parent);
bool exact_process_image(napi_env env, HANDLE process, DWORD pid, const std::wstring& expected_path);
bool office_profile_workspace_arguments(napi_env env, napi_callback_info info, std::wstring* profile,
                                        std::string* workspace);
napi_value office_workspace_value(napi_env env, const std::string& path);

} // namespace sapilume::secure_files

#endif
