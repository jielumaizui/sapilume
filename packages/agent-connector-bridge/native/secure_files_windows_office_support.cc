#include "secure_files_windows_office_internal.h"

#ifdef _WIN32

#include <tlhelp32.h>

#include <cmath>
#include <cstdio>
#include <cwchar>

namespace sapilume::secure_files {

namespace {

constexpr size_t kOfficeCleanupMaxDepth = 64;
constexpr size_t kOfficeCleanupMaxEntries = 100'000;

using NtDeleteFileFunction = NTSTATUS(NTAPI*)(POBJECT_ATTRIBUTES);

bool office_path_missing(DWORD error) { return error == ERROR_FILE_NOT_FOUND || error == ERROR_PATH_NOT_FOUND; }

bool discard_office_relative(napi_env env, HANDLE parent, const std::wstring& name, const std::string& workspace_path) {
  const HMODULE ntdll = GetModuleHandleW(L"ntdll.dll");
  const auto delete_file =
      ntdll == nullptr ? nullptr : reinterpret_cast<NtDeleteFileFunction>(GetProcAddress(ntdll, "NtDeleteFile"));
  if (delete_file == nullptr) {
    throw_error(env, kOfficeSandboxCleanupFailed, "NtDeleteFile is unavailable");
    return false;
  }
  UNICODE_STRING object_name{};
  object_name.Buffer = const_cast<PWSTR>(name.data());
  object_name.Length = static_cast<USHORT>(name.size() * sizeof(wchar_t));
  object_name.MaximumLength = object_name.Length;
  OBJECT_ATTRIBUTES attributes{};
  attributes.Length = sizeof(attributes);
  attributes.RootDirectory = parent;
  attributes.ObjectName = &object_name;
  attributes.Attributes = OBJ_CASE_INSENSITIVE;
  const NTSTATUS status = delete_file(&attributes);
  if (status < 0) {
    const DWORD error = nt_status_to_windows_error(status);
    if (office_path_missing(error))
      return true;
    throw_windows_error(env, kOfficeSandboxCleanupFailed, workspace_path, error);
    return false;
  }
  return true;
}

} // namespace

bool office_profile_name(const std::string& name) {
  constexpr char prefix[] = "Sapilume.OfficeParser.";
  constexpr size_t root_hex = 16;
  constexpr size_t instance_hex = 12;
  if (!name.starts_with(prefix))
    return false;
  size_t index = sizeof(prefix) - 1;
  const auto consume_hex = [&](size_t count) {
    const size_t end = index + count;
    if (end > name.size())
      return false;
    while (index < end) {
      const char value = name[index++];
      if (!((value >= '0' && value <= '9') || (value >= 'a' && value <= 'f')))
        return false;
    }
    return true;
  };
  if (!consume_hex(root_hex) || index >= name.size() || name[index++] != '.' || !consume_hex(instance_hex) ||
      index >= name.size() || name[index++] != '.' || index >= name.size() || name[index] < '1' || name[index] > '9')
    return false;
  while (++index < name.size()) {
    if (name[index] < '0' || name[index] > '9')
      return false;
  }
  return true;
}

std::string office_process_identity(const FILETIME& value) {
  const uint64_t raw_ticks = (static_cast<uint64_t>(value.dwHighDateTime) << 32) | value.dwLowDateTime;
  const uint64_t ticks = raw_ticks - raw_ticks % 10;
  const uint64_t fraction = ticks % 10'000'000;
  SYSTEMTIME parts{};
  if (!FileTimeToSystemTime(&value, &parts))
    return {};
  char buffer[40];
  const int written =
      std::snprintf(buffer, sizeof(buffer), "%04u-%02u-%02uT%02u:%02u:%02u.%07lluZ", parts.wYear, parts.wMonth,
                    parts.wDay, parts.wHour, parts.wMinute, parts.wSecond, static_cast<unsigned long long>(fraction));
  return written < 0 || static_cast<size_t>(written) >= sizeof(buffer)
             ? std::string()
             : std::string(buffer, static_cast<size_t>(written));
}

bool dword_value(napi_env env, napi_value value, DWORD* output) {
  double raw = 0;
  if (napi_get_value_double(env, value, &raw) != napi_ok || std::floor(raw) != raw || raw < 1 || raw > 4294967295.0)
    return false;
  *output = static_cast<DWORD>(raw);
  return true;
}

bool exact_process_parent(napi_env env, DWORD pid, DWORD expected_parent) {
  WindowsHandle snapshot(CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0));
  if (snapshot.get() == INVALID_HANDLE_VALUE) {
    throw_windows_error(env, kOfficeSandboxUnavailable, std::to_string(pid), GetLastError());
    return false;
  }
  PROCESSENTRY32W entry{};
  entry.dwSize = sizeof(entry);
  if (Process32FirstW(snapshot.get(), &entry)) {
    do {
      if (entry.th32ProcessID == pid) {
        if (entry.th32ParentProcessID == expected_parent)
          return true;
        throw_error(env, kOfficeSandboxInvalid,
                    "Windows Office sandbox launcher parent identity changed before pinning");
        return false;
      }
    } while (Process32NextW(snapshot.get(), &entry));
  } else if (GetLastError() != ERROR_NO_MORE_FILES) {
    throw_windows_error(env, kOfficeSandboxUnavailable, std::to_string(pid), GetLastError());
    return false;
  }
  throw_error(env, kOfficeSandboxUnavailable, "Windows Office sandbox launcher ended before it could be pinned");
  return false;
}

bool exact_process_image(napi_env env, HANDLE process, DWORD pid, const std::wstring& expected_path) {
  std::wstring actual(32768, L'\0');
  DWORD actual_length = static_cast<DWORD>(actual.size());
  if (!QueryFullProcessImageNameW(process, 0, actual.data(), &actual_length)) {
    throw_windows_error(env, kOfficeSandboxUnavailable, std::to_string(pid), GetLastError());
    return false;
  }
  actual.resize(actual_length);
  const DWORD required = GetFullPathNameW(expected_path.c_str(), 0, nullptr, nullptr);
  if (required == 0) {
    throw_windows_error(env, kOfficeSandboxUnavailable, std::to_string(pid), GetLastError());
    return false;
  }
  std::wstring expected(required, L'\0');
  const DWORD written = GetFullPathNameW(expected_path.c_str(), required, expected.data(), nullptr);
  if (written == 0 || written >= required) {
    throw_windows_error(env, kOfficeSandboxUnavailable, std::to_string(pid), GetLastError());
    return false;
  }
  expected.resize(written);
  if (_wcsicmp(actual.c_str(), expected.c_str()) == 0)
    return true;
  throw_error(env, kOfficeSandboxInvalid, "Windows Office sandbox launcher executable changed before pinning");
  return false;
}

bool office_profile_workspace_arguments(napi_env env, napi_callback_info info, std::wstring* profile,
                                        std::string* workspace) {
  size_t count = 2;
  napi_value arguments[2];
  std::string name;
  if (napi_get_cb_info(env, info, &count, arguments, nullptr, nullptr) != napi_ok || count != 2 ||
      !string_argument(env, arguments[0], &name) || !office_profile_name(name) ||
      !string_argument(env, arguments[1], workspace)) {
    throw_error(env, kOfficeSandboxInvalid, "Windows Office sandbox arguments are invalid");
    return false;
  }
  return utf8_to_wide(env, name, profile);
}

napi_value office_workspace_value(napi_env env, const std::string& path) {
  napi_value result;
  return napi_create_string_utf8(env, path.data(), path.size(), &result) == napi_ok ? result : nullptr;
}

bool take_missing_office_path_exception(napi_env env) {
  bool pending = false;
  if (napi_is_exception_pending(env, &pending) != napi_ok || !pending)
    return false;
  napi_value failure = nullptr;
  if (napi_get_and_clear_last_exception(env, &failure) != napi_ok || failure == nullptr)
    return false;
  napi_value code = nullptr;
  char value[7]{};
  size_t length = 0;
  const bool missing = napi_get_named_property(env, failure, "code", &code) == napi_ok &&
                       napi_get_value_string_utf8(env, code, value, sizeof(value), &length) == napi_ok && length == 6 &&
                       std::string(value, length) == "ENOENT";
  if (!missing)
    napi_throw(env, failure);
  return missing;
}

bool office_profile_delete_succeeded(HRESULT result) {
  return SUCCEEDED(result) || result == HRESULT_FROM_WIN32(ERROR_FILE_NOT_FOUND) ||
         result == HRESULT_FROM_WIN32(ERROR_NOT_FOUND);
}

bool discard_office_root(napi_env env, HANDLE entry, const std::string& workspace_path) {
  FILE_BASIC_INFO basic{};
  if (!GetFileInformationByHandleEx(entry, FileBasicInfo, &basic, sizeof(basic))) {
    const DWORD error = GetLastError();
    if (office_path_missing(error))
      return true;
    throw_windows_error(env, kOfficeSandboxCleanupFailed, workspace_path, error);
    return false;
  }
  if ((basic.FileAttributes & FILE_ATTRIBUTE_READONLY) != 0) {
    basic.FileAttributes &= ~FILE_ATTRIBUTE_READONLY;
    if (basic.FileAttributes == 0)
      basic.FileAttributes = FILE_ATTRIBUTE_NORMAL;
    if (!SetFileInformationByHandle(entry, FileBasicInfo, &basic, sizeof(basic))) {
      const DWORD error = GetLastError();
      if (office_path_missing(error))
        return true;
      throw_windows_error(env, kOfficeSandboxCleanupFailed, workspace_path, error);
      return false;
    }
  }
  FILE_DISPOSITION_INFO_EX disposition{
      FILE_DISPOSITION_FLAG_DELETE | FILE_DISPOSITION_FLAG_POSIX_SEMANTICS |
          FILE_DISPOSITION_FLAG_IGNORE_READONLY_ATTRIBUTE,
  };
  if (!SetFileInformationByHandle(entry, FileDispositionInfoEx, &disposition, sizeof(disposition))) {
    const DWORD error = GetLastError();
    if (office_path_missing(error))
      return true;
    throw_windows_error(env, kOfficeSandboxCleanupFailed, workspace_path, error);
    return false;
  }
  return true;
}

bool discard_office_tree(napi_env env, HANDLE directory, const std::string& workspace_path, size_t depth,
                         size_t* entries) {
  if (depth > kOfficeCleanupMaxDepth) {
    throw_error(env, kOfficeSandboxCleanupFailed, "Office sandbox workspace exceeds the cleanup depth limit");
    return false;
  }
  std::vector<BYTE> storage(64 * 1024);
  while (true) {
    if (!GetFileInformationByHandleEx(directory, FileIdBothDirectoryRestartInfo, storage.data(),
                                      static_cast<DWORD>(storage.size()))) {
      const DWORD error = GetLastError();
      if (error == ERROR_NO_MORE_FILES || office_path_missing(error))
        break;
      throw_windows_error(env, kOfficeSandboxCleanupFailed, workspace_path + " [enumerate]", error);
      return false;
    }
    const FILE_ID_BOTH_DIR_INFO* selected = nullptr;
    size_t offset = 0;
    while (offset < storage.size()) {
      const auto* candidate = reinterpret_cast<const FILE_ID_BOTH_DIR_INFO*>(storage.data() + offset);
      const size_t header = offsetof(FILE_ID_BOTH_DIR_INFO, FileName);
      const size_t remaining = storage.size() - offset;
      if ((candidate->FileNameLength % sizeof(wchar_t)) != 0 || header + candidate->FileNameLength > remaining) {
        throw_error(env, kOfficeSandboxCleanupFailed, "Office sandbox workspace enumeration is invalid");
        return false;
      }
      const size_t name_length = candidate->FileNameLength / sizeof(wchar_t);
      const bool dot = name_length == 1 && candidate->FileName[0] == L'.';
      const bool dot_dot = name_length == 2 && candidate->FileName[0] == L'.' && candidate->FileName[1] == L'.';
      if (!dot && !dot_dot) {
        selected = candidate;
        break;
      }
      if (candidate->NextEntryOffset == 0)
        break;
      if (candidate->NextEntryOffset < header || candidate->NextEntryOffset > remaining) {
        throw_error(env, kOfficeSandboxCleanupFailed, "Office sandbox workspace enumeration is invalid");
        return false;
      }
      offset += candidate->NextEntryOffset;
    }
    if (selected == nullptr)
      break;
    if (++*entries > kOfficeCleanupMaxEntries) {
      throw_error(env, kOfficeSandboxCleanupFailed, "Office sandbox workspace exceeds the cleanup entry limit");
      return false;
    }
    const std::wstring name(selected->FileName, selected->FileNameLength / sizeof(wchar_t));
    const bool reparse_entry = (selected->FileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) != 0;
    const bool directory_entry = (selected->FileAttributes & FILE_ATTRIBUTE_DIRECTORY) != 0;
    if (directory_entry && !reparse_entry) {
      WindowsHandle child;
      if (!nt_open(env, nt_create_file(), directory, name,
                   FILE_LIST_DIRECTORY | FILE_TRAVERSE | FILE_READ_ATTRIBUTES | SYNCHRONIZE, kFileOpen,
                   kFileDirectoryFile, workspace_path, kOfficeSandboxCleanupFailed, &child)) {
        if (take_missing_office_path_exception(env))
          continue;
        return false;
      }
      if (!reparse_free(env, child.get(), workspace_path, kOfficeSandboxCleanupFailed) ||
          !discard_office_tree(env, child.get(), workspace_path, depth + 1, entries))
        return false;
      child = WindowsHandle();
    }
    if (!discard_office_relative(env, directory, name, workspace_path))
      return false;
  }
  return true;
}

} // namespace sapilume::secure_files

#endif
