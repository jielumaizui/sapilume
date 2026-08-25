#include "secure_files_windows_internal.h"

#ifdef _WIN32

#include <cmath>
#include <cstdio>

namespace sapilume::secure_files {

namespace {

// FILETIME is a 100ns tick count since 1601-01-01T00:00:00Z. The process lock
// owner contract stores the PowerShell 'O' round-trip format of the UTC
// creation time: yyyy-MM-ddTHH:mm:ss.fffffffZ, exactly seven fraction digits.
// The retired CIM owner only had microsecond precision: Win32_Process.CreationDate
// is a CIM DATETIME with a six-digit fraction, so its seventh 'O'-format digit
// was always '0'. Match that exact precision (truncate the 100ns digit) so an
// identity written by the retired owner still compares equal for the same live
// process. The calendar fields come from FileTimeToSystemTime; the fraction is
// computed from the raw tick count so no microsecond precision is lost through
// the SYSTEMTIME millisecond field.
std::string format_filetime_utc(const FILETIME& value) {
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
  if (written < 0 || static_cast<size_t>(written) >= sizeof(buffer))
    return {};
  return std::string(buffer, static_cast<size_t>(written));
}

} // namespace

napi_value windows_process_identity(napi_env env, napi_callback_info info) {
  napi_value args[1];
  size_t count = 1;
  napi_get_cb_info(env, info, &count, args, nullptr, nullptr);
  // Only an exact DWORD process id is accepted; napi_get_value_uint32 would
  // silently truncate a fractional or out-of-range input into another pid.
  double pid_value = 0;
  if (count != 1 || napi_get_value_double(env, args[0], &pid_value) != napi_ok || std::floor(pid_value) != pid_value ||
      pid_value < 1 || pid_value > 4294967295.0) {
    throw_error(env, "CONNECTOR_PATH_INVALID", "expected a DWORD process id");
    return nullptr;
  }
  const DWORD pid = static_cast<DWORD>(pid_value);
  napi_value absent;
  napi_get_null(env, &absent);
  const HANDLE raw = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | SYNCHRONIZE, FALSE, pid);
  if (raw == nullptr) {
    const DWORD open_error = GetLastError();
    if (open_error == ERROR_INVALID_PARAMETER)
      return absent;
    throw_windows_error(env, "WINDOWS_PROCESS_IDENTITY_UNAVAILABLE", std::to_string(pid), open_error);
    return nullptr;
  }
  WindowsHandle process(raw);
  // WaitForSingleObject is the only liveness owner. An exit code of 259 is a
  // real exit code, so reading the exit code can never substitute for the
  // wait: WAIT_TIMEOUT means alive, WAIT_OBJECT_0 means exited, anything else
  // fails closed.
  const DWORD wait = WaitForSingleObject(process.get(), 0);
  if (wait == WAIT_OBJECT_0)
    return absent;
  if (wait != WAIT_TIMEOUT) {
    throw_windows_error(env, "WINDOWS_PROCESS_IDENTITY_UNAVAILABLE", std::to_string(pid),
                        wait == WAIT_FAILED ? GetLastError() : ERROR_INVALID_DATA);
    return nullptr;
  }
  // GetProcessTimes only owns the creation time, never the liveness verdict.
  FILETIME created{};
  FILETIME exit_time{};
  FILETIME kernel_time{};
  FILETIME user_time{};
  if (!GetProcessTimes(process.get(), &created, &exit_time, &kernel_time, &user_time)) {
    throw_windows_error(env, "WINDOWS_PROCESS_IDENTITY_UNAVAILABLE", std::to_string(pid), GetLastError());
    return nullptr;
  }
  const std::string identity = format_filetime_utc(created);
  if (identity.empty()) {
    throw_error(env, "WINDOWS_PROCESS_IDENTITY_UNAVAILABLE", "Windows process creation time is not representable");
    return nullptr;
  }
  napi_value result;
  if (napi_create_string_utf8(env, identity.data(), identity.size(), &result) != napi_ok)
    return absent;
  return result;
}

} // namespace sapilume::secure_files

#endif
