#include "secure_files_windows_office_internal.h"

#ifdef _WIN32

#include <tlhelp32.h>

#include <cmath>
#include <cstdio>
#include <cwchar>

namespace sapilume::secure_files {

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

} // namespace sapilume::secure_files

#endif
