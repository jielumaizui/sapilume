#include "secure_files_windows_internal.h"

#ifdef _WIN32

#include <cmath>
#include <psapi.h>
#include <tlhelp32.h>

namespace sapilume::secure_files {

namespace {

bool process_id_argument(napi_env env, napi_callback_info info, DWORD* output) {
  napi_value args[1];
  size_t count = 1;
  napi_get_cb_info(env, info, &count, args, nullptr, nullptr);
  double value = 0;
  if (count != 1 || napi_get_value_double(env, args[0], &value) != napi_ok || std::floor(value) != value || value < 1 ||
      value > 4294967295.0) {
    throw_error(env, "CONNECTOR_PATH_INVALID", "expected a DWORD process id");
    return false;
  }
  *output = static_cast<DWORD>(value);
  return true;
}

enum class ProcessOpenResult { live, absent, failed };

ProcessOpenResult open_live_process(napi_env env, DWORD pid, WindowsHandle* output) {
  const HANDLE raw = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | SYNCHRONIZE, FALSE, pid);
  if (raw == nullptr) {
    const DWORD error = GetLastError();
    if (error == ERROR_INVALID_PARAMETER)
      return ProcessOpenResult::absent;
    throw_windows_error(env, "WINDOWS_PROCESS_IDENTITY_UNAVAILABLE", std::to_string(pid), error);
    return ProcessOpenResult::failed;
  }
  WindowsHandle process(raw);
  // A waitable process handle is the liveness owner. Exit code 259 is also a
  // legitimate real exit code, so an exit-code sentinel cannot replace this.
  const DWORD wait = WaitForSingleObject(process.get(), 0);
  if (wait == WAIT_OBJECT_0)
    return ProcessOpenResult::absent;
  if (wait != WAIT_TIMEOUT) {
    throw_windows_error(env, "WINDOWS_PROCESS_IDENTITY_UNAVAILABLE", std::to_string(pid),
                        wait == WAIT_FAILED ? GetLastError() : ERROR_INVALID_DATA);
    return ProcessOpenResult::failed;
  }
  *output = std::move(process);
  return ProcessOpenResult::live;
}

bool process_start_identity(napi_env env, HANDLE process, DWORD pid, std::string* output) {
  FILETIME created{};
  FILETIME exit_time{};
  FILETIME kernel_time{};
  FILETIME user_time{};
  if (!GetProcessTimes(process, &created, &exit_time, &kernel_time, &user_time)) {
    throw_windows_error(env, "WINDOWS_PROCESS_IDENTITY_UNAVAILABLE", std::to_string(pid), GetLastError());
    return false;
  }
  *output = format_filetime_utc(created);
  if (!output->empty())
    return true;
  throw_error(env, "WINDOWS_PROCESS_IDENTITY_UNAVAILABLE", "Windows process creation time is not representable");
  return false;
}

bool process_parent_pid(napi_env env, DWORD pid, DWORD* output) {
  WindowsHandle snapshot(CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0));
  if (snapshot.get() == INVALID_HANDLE_VALUE) {
    throw_windows_error(env, "WINDOWS_PROCESS_IDENTITY_UNAVAILABLE", std::to_string(pid), GetLastError());
    return false;
  }
  PROCESSENTRY32W entry{};
  entry.dwSize = sizeof(entry);
  if (!Process32FirstW(snapshot.get(), &entry)) {
    throw_windows_error(env, "WINDOWS_PROCESS_IDENTITY_UNAVAILABLE", std::to_string(pid), GetLastError());
    return false;
  }
  do {
    if (entry.th32ProcessID == pid) {
      *output = entry.th32ParentProcessID;
      return true;
    }
  } while (Process32NextW(snapshot.get(), &entry));
  const DWORD error = GetLastError();
  if (error == ERROR_NO_MORE_FILES) {
    throw_error(env, "WINDOWS_PROCESS_IDENTITY_UNAVAILABLE",
                "live Windows process is absent from the process snapshot");
    return false;
  }
  throw_windows_error(env, "WINDOWS_PROCESS_IDENTITY_UNAVAILABLE", std::to_string(pid), error);
  return false;
}

bool process_image_name(napi_env env, HANDLE process, DWORD pid, std::string* output) {
  std::wstring image(32768, L'\0');
  DWORD length = static_cast<DWORD>(image.size());
  if (!QueryFullProcessImageNameW(process, 0, image.data(), &length)) {
    throw_windows_error(env, "WINDOWS_PROCESS_IDENTITY_UNAVAILABLE", std::to_string(pid), GetLastError());
    return false;
  }
  image.resize(length);
  const int bytes = WideCharToMultiByte(CP_UTF8, WC_ERR_INVALID_CHARS, image.data(), static_cast<int>(image.size()),
                                        nullptr, 0, nullptr, nullptr);
  if (bytes <= 0) {
    throw_error(env, "WINDOWS_PROCESS_IDENTITY_UNAVAILABLE", "Windows process image name is not valid Unicode");
    return false;
  }
  output->resize(static_cast<size_t>(bytes));
  if (WideCharToMultiByte(CP_UTF8, WC_ERR_INVALID_CHARS, image.data(), static_cast<int>(image.size()), output->data(),
                          bytes, nullptr, nullptr) == bytes)
    return true;
  throw_error(env, "WINDOWS_PROCESS_IDENTITY_UNAVAILABLE", "Windows process image name is not valid Unicode");
  return false;
}

napi_value absent_value(napi_env env) {
  napi_value value;
  napi_get_null(env, &value);
  return value;
}

} // namespace

napi_value windows_process_working_set(napi_env env, napi_callback_info info) {
  DWORD pid = 0;
  if (!process_id_argument(env, info, &pid))
    return nullptr;
  WindowsHandle process;
  const ProcessOpenResult opened = open_live_process(env, pid, &process);
  if (opened == ProcessOpenResult::absent)
    return absent_value(env);
  if (opened == ProcessOpenResult::failed)
    return nullptr;
  PROCESS_MEMORY_COUNTERS memory{};
  memory.cb = sizeof(memory);
  if (!K32GetProcessMemoryInfo(process.get(), &memory, sizeof(memory))) {
    throw_windows_error(env, "WINDOWS_PROCESS_MEMORY_UNAVAILABLE", std::to_string(pid), GetLastError());
    return nullptr;
  }
  napi_value result;
  napi_create_double(env, static_cast<double>(memory.WorkingSetSize), &result);
  return result;
}

napi_value windows_process_identity(napi_env env, napi_callback_info info) {
  // Only an exact DWORD process id is accepted; napi_get_value_uint32 would
  // silently truncate a fractional or out-of-range input into another pid.
  DWORD pid = 0;
  if (!process_id_argument(env, info, &pid))
    return nullptr;
  WindowsHandle process;
  const ProcessOpenResult opened = open_live_process(env, pid, &process);
  if (opened == ProcessOpenResult::absent)
    return absent_value(env);
  if (opened == ProcessOpenResult::failed)
    return nullptr;
  std::string identity;
  if (!process_start_identity(env, process.get(), pid, &identity))
    return nullptr;
  napi_value result;
  if (napi_create_string_utf8(env, identity.data(), identity.size(), &result) != napi_ok)
    return absent_value(env);
  return result;
}

napi_value windows_process_record(napi_env env, napi_callback_info info) {
  DWORD pid = 0;
  if (!process_id_argument(env, info, &pid))
    return nullptr;
  WindowsHandle process;
  const ProcessOpenResult opened = open_live_process(env, pid, &process);
  if (opened == ProcessOpenResult::absent)
    return absent_value(env);
  if (opened == ProcessOpenResult::failed)
    return nullptr;
  DWORD parent_pid = 0;
  std::string identity;
  std::string image;
  if (!process_parent_pid(env, pid, &parent_pid) || !process_start_identity(env, process.get(), pid, &identity) ||
      !process_image_name(env, process.get(), pid, &image))
    return nullptr;
  const DWORD final_wait = WaitForSingleObject(process.get(), 0);
  if (final_wait == WAIT_OBJECT_0)
    return absent_value(env);
  if (final_wait != WAIT_TIMEOUT) {
    throw_windows_error(env, "WINDOWS_PROCESS_IDENTITY_UNAVAILABLE", std::to_string(pid),
                        final_wait == WAIT_FAILED ? GetLastError() : ERROR_INVALID_DATA);
    return nullptr;
  }

  napi_value result;
  napi_value value;
  napi_create_object(env, &result);
  napi_create_uint32(env, pid, &value);
  napi_set_named_property(env, result, "pid", value);
  napi_create_uint32(env, parent_pid, &value);
  napi_set_named_property(env, result, "parentPid", value);
  napi_create_string_utf8(env, identity.data(), identity.size(), &value);
  napi_set_named_property(env, result, "startedAt", value);
  napi_create_string_utf8(env, image.data(), image.size(), &value);
  napi_set_named_property(env, result, "commandName", value);
  return result;
}

} // namespace sapilume::secure_files

#endif
