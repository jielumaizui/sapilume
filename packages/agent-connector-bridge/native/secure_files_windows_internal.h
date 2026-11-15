#pragma once

#include "secure_files_common.h"

#ifdef _WIN32

namespace sapilume::secure_files {

std::string format_filetime_utc(const FILETIME& value);

inline constexpr ULONG kFileOpen = 0x00000001;
inline constexpr ULONG kFileCreate = 0x00000002;
inline constexpr ULONG kFileOpenIf = 0x00000003;
inline constexpr ULONG_PTR kFileCreated = 0x00000002;
inline constexpr ULONG kFileDirectoryFile = 0x00000001;
inline constexpr ULONG kFileNonDirectoryFile = 0x00000040;
inline constexpr ULONG kFileOpenReparsePoint = 0x00200000;
inline constexpr ULONG kFileSynchronousIoNonAlert = 0x00000020;

using NtCreateFileFunction = NTSTATUS(NTAPI*)(PHANDLE, ACCESS_MASK, POBJECT_ATTRIBUTES, PIO_STATUS_BLOCK,
                                              PLARGE_INTEGER, ULONG, ULONG, ULONG, ULONG, PVOID, ULONG);
using NtSetInformationFileFunction = NTSTATUS(NTAPI*)(HANDLE, PIO_STATUS_BLOCK, PVOID, ULONG, ULONG);
using RtlNtStatusToDosErrorFunction = ULONG(WINAPI*)(NTSTATUS);

inline constexpr ULONG kNtFileRenameInformation = 10;
inline constexpr ULONG kNtFileLinkInformation = 11;
struct NtRelativeNameInformation {
  BOOLEAN replace_if_exists;
  HANDLE root_directory;
  ULONG file_name_length;
  WCHAR file_name[1];
};
static_assert(sizeof(NtRelativeNameInformation) == 24, "NT relative-name ABI drift");
static_assert(offsetof(NtRelativeNameInformation, root_directory) == 8, "NT relative-name ABI drift");
static_assert(offsetof(NtRelativeNameInformation, file_name_length) == 16, "NT relative-name ABI drift");
static_assert(offsetof(NtRelativeNameInformation, file_name) == 20, "NT relative-name ABI drift");

void throw_windows_error(napi_env env, const char* code, const std::string& path, DWORD error);
bool windows_string_arguments(napi_env env, napi_callback_info info, size_t expected, const char* code,
                              std::vector<std::string>* values);

class WindowsHandle {
public:
  explicit WindowsHandle(HANDLE value = INVALID_HANDLE_VALUE) : value_(value) {}
  ~WindowsHandle() {
    if (value_ != INVALID_HANDLE_VALUE)
      CloseHandle(value_);
  }
  WindowsHandle(const WindowsHandle&) = delete;
  WindowsHandle& operator=(const WindowsHandle&) = delete;
  WindowsHandle(WindowsHandle&& other) noexcept : value_(other.release()) {}
  WindowsHandle& operator=(WindowsHandle&& other) noexcept {
    if (this != &other) {
      if (value_ != INVALID_HANDLE_VALUE)
        CloseHandle(value_);
      value_ = other.release();
    }
    return *this;
  }
  HANDLE get() const { return value_; }
  HANDLE release() {
    const HANDLE value = value_;
    value_ = INVALID_HANDLE_VALUE;
    return value;
  }

private:
  HANDLE value_;
};

class WindowsMutexLock {
public:
  WindowsMutexLock() = default;
  ~WindowsMutexLock() {
    if (acquired_)
      ReleaseMutex(handle_);
    if (handle_ != nullptr)
      CloseHandle(handle_);
  }
  WindowsMutexLock(const WindowsMutexLock&) = delete;
  WindowsMutexLock& operator=(const WindowsMutexLock&) = delete;
  bool acquire(napi_env env, const wchar_t* name, const char* code, const char* scope) {
    handle_ = CreateMutexW(nullptr, FALSE, name);
    if (handle_ == nullptr) {
      throw_windows_error(env, code, scope, GetLastError());
      return false;
    }
    const DWORD result = WaitForSingleObject(handle_, 10'000);
    if (result != WAIT_OBJECT_0 && result != WAIT_ABANDONED) {
      throw_windows_error(env, code, scope, result == WAIT_FAILED ? GetLastError() : ERROR_TIMEOUT);
      return false;
    }
    acquired_ = true;
    return true;
  }

private:
  HANDLE handle_ = nullptr;
  bool acquired_ = false;
};

struct WindowsFileSnapshot {
  uint64_t dev;
  uint64_t ino;
  uint64_t size;
  uint64_t mtime_ms;
  uint64_t mtime_ns;
  uint64_t change_ns;
  uint32_t links;
};

struct WindowsDaclEntry {
  PSID sid;
  ACCESS_MASK mask;
  BYTE flags;
};

bool utf8_to_wide(napi_env env, const std::string& input, std::wstring* output);
bool windows_leaf_name(napi_env env, const std::string& leaf, std::wstring* output);
NtCreateFileFunction nt_create_file();
NtSetInformationFileFunction nt_set_information_file();
DWORD nt_status_to_windows_error(NTSTATUS status);
bool nt_set_relative_name(napi_env env, HANDLE file, HANDLE parent, const std::wstring& leaf, bool replace_if_exists,
                          ULONG information_class, const std::string& path, const char* code);
bool reparse_free(napi_env env, HANDLE handle, const std::string& path, const char* code);
bool nt_open(napi_env env, NtCreateFileFunction create_file, HANDLE root, const std::wstring& name, ACCESS_MASK access,
             ULONG disposition, ULONG options, const std::string& path, const char* code, WindowsHandle* output,
             ULONG_PTR* creation_information = nullptr,
             ULONG share_access = FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
             ULONG object_attributes = OBJ_CASE_INSENSITIVE, bool* sharing_conflict = nullptr);
bool windows_regular_or_missing_at(napi_env env, HANDLE parent, const std::wstring& leaf, const std::string& path);
bool open_windows_directory(napi_env env, const std::string& path, bool create, WindowsHandle* output,
                            ACCESS_MASK extra_access = 0);
bool open_windows_parent(napi_env env, const std::string& path, WindowsHandle* parent, std::wstring* leaf,
                         ACCESS_MASK parent_access = 0);
bool windows_leaf_is_absent(napi_env env, HANDLE parent, const std::wstring& leaf, const std::string& path,
                            bool* output);
bool windows_snapshot(napi_env env, HANDLE file, const std::string& path, WindowsFileSnapshot* output);
bool append_windows_directory_page(napi_env env, napi_value result, HANDLE directory, bool restart,
                                   std::vector<BYTE>* storage, const std::string& path, uint32_t max_entries,
                                   uint32_t* index, bool strict_utf8, bool* complete);
bool bool_argument(napi_env env, napi_value value, bool* output);
bool bigint_argument(napi_env env, napi_value value, uint64_t* output);
bool windows_directory_snapshot(napi_env env, HANDLE directory, const std::string& path, WindowsFileSnapshot* output);
bool windows_expected_directory(napi_env env, HANDLE directory, const std::string& path, napi_value dev, napi_value ino,
                                WindowsFileSnapshot* output);
napi_value windows_directory_identity_value(napi_env env, const std::string& path, const WindowsFileSnapshot& snapshot);
napi_value windows_regular_file_identity_value(napi_env env, const std::string& path,
                                               const WindowsFileSnapshot& snapshot);
bool expected_windows_regular_identity(napi_env env, const WindowsFileSnapshot& snapshot, napi_value dev,
                                       napi_value ino, napi_value size, napi_value mtime, napi_value change,
                                       const std::string& path);
bool windows_native_descriptor(napi_env env, WindowsHandle* handle, const std::string& path, napi_value* output);
bool flush_windows_handle(napi_env env, HANDLE handle, const std::string& path, bool directory);
bool current_windows_user_sid(napi_env env, const std::string& subject, const char* code, std::vector<BYTE>* output);
bool current_windows_default_owner_sid(napi_env env, const std::string& subject, const char* code,
                                       std::vector<BYTE>* output);
bool verify_windows_owner_only_dacl(napi_env env, HANDLE file, const std::string& path);
bool seal_windows_owner_only_dacl(napi_env env, HANDLE file, const std::string& path);
bool current_security_context_owns_windows_path(napi_env env, HANDLE file, const std::string& path,
                                                std::vector<BYTE>* user, std::vector<BYTE>* system,
                                                std::vector<BYTE>* administrators);
bool windows_security_context_owns_path(napi_env env, HANDLE file, const std::string& path, std::vector<BYTE>* user,
                                        std::vector<BYTE>* system, std::vector<BYTE>* administrators,
                                        const char* unavailable_code, const char* invalid_code);
bool verify_windows_exact_protected_dacl(napi_env env, HANDLE file, const std::string& path,
                                         const std::vector<WindowsDaclEntry>& expected, const char* invalid_code,
                                         const char* subject);
bool seal_windows_exact_protected_dacl(napi_env env, HANDLE file, const std::string& path,
                                       const std::vector<WindowsDaclEntry>& expected, const char* unavailable_code,
                                       const char* invalid_code, const char* subject);
bool verify_windows_exact_owner(napi_env env, HANDLE file, const std::string& path, PSID expected,
                                const char* unavailable_code, const char* invalid_code, const char* subject);
bool seal_windows_exact_owner(napi_env env, HANDLE file, const std::string& path, PSID expected,
                              const char* unavailable_code, const char* invalid_code, const char* subject);
bool verify_windows_scratch_directory_dacl(napi_env env, HANDLE file, const std::string& path);
bool seal_windows_scratch_directory_dacl(napi_env env, HANDLE file, const std::string& path);
bool verify_windows_inherited_scratch_file_dacl(napi_env env, HANDLE file, const std::string& path);

} // namespace sapilume::secure_files

#endif
