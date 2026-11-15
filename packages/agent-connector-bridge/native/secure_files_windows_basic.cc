#include "secure_files_directory_scan.h"
#include "secure_files_windows_internal.h"

#include <climits>
#include <cstdio>
#include <mutex>

#ifdef _WIN32

namespace sapilume::secure_files {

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

bool windows_string_arguments(napi_env env, napi_callback_info info, size_t expected, const char* code,
                              std::vector<std::string>* values) {
  std::vector<napi_value> args(expected + 1);
  size_t count = args.size();
  if (napi_get_cb_info(env, info, &count, args.data(), nullptr, nullptr) != napi_ok || count != expected) {
    throw_error(env, code, std::string(code) + ": invalid argument count");
    return false;
  }
  values->clear();
  values->reserve(expected);
  for (size_t index = 0; index < expected; ++index) {
    std::string value;
    if (!string_argument(env, args[index], &value))
      return false;
    values->push_back(std::move(value));
  }
  return true;
}

namespace {

struct CachedAppendFile {
  CachedAppendFile() : file(INVALID_HANDLE_VALUE) {}

  std::string path;
  uint64_t dev = 0;
  uint64_t ino = 0;
  WindowsHandle file;
};

std::mutex cached_append_mutex;
CachedAppendFile cached_append;
constexpr ULONG kStableBytesShareAccess = FILE_SHARE_READ | FILE_SHARE_DELETE;

void discard_cached_append() { cached_append = CachedAppendFile{}; }

bool cached_windows_append_file(napi_env env, HANDLE parent, const std::wstring& leaf, const std::string& path,
                                HANDLE* output) {
  WindowsHandle observed;
  if (!nt_open(env, nt_create_file(), parent, leaf, FILE_READ_ATTRIBUTES | SYNCHRONIZE, kFileOpenIf,
               kFileNonDirectoryFile, path, "CONNECTOR_PATH_NOT_REGULAR_FILE", &observed) ||
      !reparse_free(env, observed.get(), path, "CONNECTOR_PATH_NOT_REGULAR_FILE"))
    return false;
  WindowsFileSnapshot observed_snapshot{};
  if (!windows_snapshot(env, observed.get(), path, &observed_snapshot))
    return false;

  if (cached_append.path != path || cached_append.file.get() == INVALID_HANDLE_VALUE ||
      cached_append.dev != observed_snapshot.dev || cached_append.ino != observed_snapshot.ino) {
    WindowsHandle writable;
    if (!nt_open(env, nt_create_file(), parent, leaf,
                 FILE_READ_DATA | FILE_WRITE_DATA | FILE_READ_ATTRIBUTES | SYNCHRONIZE, kFileOpen,
                 kFileNonDirectoryFile, path, "CONNECTOR_PATH_NOT_REGULAR_FILE", &writable) ||
        !reparse_free(env, writable.get(), path, "CONNECTOR_PATH_NOT_REGULAR_FILE"))
      return false;
    WindowsFileSnapshot writable_snapshot{};
    if (!windows_snapshot(env, writable.get(), path, &writable_snapshot))
      return false;
    if (writable_snapshot.dev != observed_snapshot.dev || writable_snapshot.ino != observed_snapshot.ino) {
      throw_error(env, "CONNECTOR_PATH_CHANGED", "CONNECTOR_PATH_CHANGED: " + path);
      return false;
    }
    cached_append.path = path;
    cached_append.dev = writable_snapshot.dev;
    cached_append.ino = writable_snapshot.ino;
    cached_append.file = std::move(writable);
  }
  *output = cached_append.file.get();
  return true;
}

bool unlock_windows_regular_file(napi_env env, HANDLE file, const std::string& path) {
  OVERLAPPED range{};
  if (UnlockFileEx(file, 0, MAXDWORD, MAXDWORD, &range))
    return true;
  throw_windows_error(env, "CONNECTOR_PATH_LOCK_FAILED", path, GetLastError());
  return false;
}

} // namespace

bool read_windows_file(napi_env env, HANDLE file, const std::string& path, uint32_t limit, std::string* content,
                       WindowsFileSnapshot* snapshot) {
  if (!windows_snapshot(env, file, path, snapshot))
    return false;
  if (snapshot->size > limit) {
    throw_error(env, "CONNECTOR_PATH_TOO_LARGE", "CONNECTOR_PATH_TOO_LARGE: " + path);
    return false;
  }
  content->resize(static_cast<size_t>(snapshot->size));
  size_t offset = 0;
  while (offset < content->size()) {
    DWORD read_bytes = 0;
    const DWORD requested = static_cast<DWORD>(std::min<size_t>(content->size() - offset, 1 << 20));
    if (!ReadFile(file, content->data() + offset, requested, &read_bytes, nullptr) || read_bytes == 0) {
      throw_windows_error(env, "CONNECTOR_PATH_CHANGED", path, GetLastError());
      return false;
    }
    offset += read_bytes;
  }
  WindowsFileSnapshot after{};
  if (!windows_snapshot(env, file, path, &after) || after.dev != snapshot->dev || after.ino != snapshot->ino ||
      after.size != snapshot->size) {
    throw_error(env, "CONNECTOR_PATH_CHANGED", "CONNECTOR_PATH_CHANGED: " + path);
    return false;
  }
  *snapshot = after;
  return true;
}

bool write_windows_file(napi_env env, HANDLE file, const std::string& path, const std::string& content) {
  size_t offset = 0;
  while (offset < content.size()) {
    DWORD written = 0;
    const DWORD requested = static_cast<DWORD>(std::min<size_t>(content.size() - offset, 1 << 20));
    if (!WriteFile(file, content.data() + offset, requested, &written, nullptr) || written == 0) {
      throw_windows_error(env, "CONNECTOR_PATH_WRITE_FAILED", path, GetLastError());
      return false;
    }
    offset += written;
  }
  return true;
}

bool seek_windows_file(napi_env env, HANDLE file, const std::string& path, LONGLONG distance, DWORD origin) {
  LARGE_INTEGER offset{};
  offset.QuadPart = distance;
  if (!SetFilePointerEx(file, offset, nullptr, origin)) {
    throw_windows_error(env, "CONNECTOR_PATH_WRITE_FAILED", path, GetLastError());
    return false;
  }
  return true;
}

bool lock_windows_regular_file(napi_env env, HANDLE file, const std::string& path) {
  WindowsFileSnapshot snapshot{};
  if (!windows_snapshot(env, file, path, &snapshot))
    return false;
  OVERLAPPED range{};
  if (!LockFileEx(file, LOCKFILE_EXCLUSIVE_LOCK | LOCKFILE_FAIL_IMMEDIATELY, 0, MAXDWORD, MAXDWORD, &range)) {
    const DWORD error = GetLastError();
    if (error == ERROR_LOCK_VIOLATION) {
      throw_error(env, "CONNECTOR_PATH_BUSY", "CONNECTOR_PATH_BUSY: " + path);
      return false;
    }
    throw_windows_error(env, "CONNECTOR_PATH_LOCK_FAILED", path, error);
    return false;
  }
  return true;
}

napi_value windows_acquire_process_fence(napi_env env, napi_callback_info info) {
  std::vector<std::string> values;
  if (!windows_string_arguments(env, info, 1, "CONNECTOR_PATH_INVALID", &values))
    return nullptr;
  const std::string& path = values[0];
  WindowsHandle parent;
  std::wstring leaf;
  if (!open_windows_parent(env, path, &parent, &leaf))
    return nullptr;
  WindowsHandle file;
  bool busy = false;
  // Share denial belongs to the file object, unlike a process-owned LockFileEx lock.
  // Node/libuv duplicates this same handle into the child; the last close releases it.
  if (!nt_open(env, nt_create_file(), parent.get(), leaf, FILE_READ_DATA | FILE_READ_ATTRIBUTES | SYNCHRONIZE,
               kFileOpenIf, kFileNonDirectoryFile, path, "CONNECTOR_PROCESS_FENCE_UNAVAILABLE", &file, nullptr, 0,
               OBJ_CASE_INSENSITIVE, &busy)) {
    if (!busy)
      return nullptr;
    napi_value result;
    napi_get_null(env, &result);
    return result;
  }
  if (!reparse_free(env, file.get(), path, "CONNECTOR_PROCESS_FENCE_INVALID"))
    return nullptr;
  WindowsFileSnapshot snapshot{};
  if (!windows_snapshot(env, file.get(), path, &snapshot))
    return nullptr;
  BY_HANDLE_FILE_INFORMATION identity{};
  if (!GetFileInformationByHandle(file.get(), &identity)) {
    throw_windows_error(env, "CONNECTOR_PROCESS_FENCE_UNAVAILABLE", path, GetLastError());
    return nullptr;
  }
  if (snapshot.size != 0 || identity.nNumberOfLinks != 1) {
    throw_error(env, "CONNECTOR_PROCESS_FENCE_INVALID", "process fence must be an empty, single-link regular file");
    return nullptr;
  }
  napi_value result;
  if (!windows_native_descriptor(env, &file, path, &result))
    return nullptr;
  return result;
}

napi_value windows_lock_regular_file_no_follow(napi_env env, napi_callback_info info) {
  napi_value args[2];
  size_t count = 2;
  napi_get_cb_info(env, info, &count, args, nullptr, nullptr);
  std::string path;
  std::string expected_content;
  if (count != 2 || !string_argument(env, args[0], &path) || !content_argument(env, args[1], &expected_content))
    return nullptr;
  WindowsHandle parent;
  std::wstring leaf;
  if (!open_windows_parent(env, path, &parent, &leaf))
    return nullptr;
  WindowsHandle file;
  if (!nt_open(env, nt_create_file(), parent.get(), leaf, FILE_READ_DATA | FILE_READ_ATTRIBUTES | SYNCHRONIZE,
               kFileOpen, kFileNonDirectoryFile, path, "CONNECTOR_PATH_NOT_REGULAR_FILE", &file, nullptr,
               kStableBytesShareAccess) ||
      !reparse_free(env, file.get(), path, "CONNECTOR_PATH_NO_FOLLOW_INVALID") ||
      !lock_windows_regular_file(env, file.get(), path))
    return nullptr;
  std::string actual;
  WindowsFileSnapshot snapshot{};
  if (!read_windows_file(env, file.get(), path, static_cast<uint32_t>(expected_content.size()), &actual, &snapshot))
    return nullptr;
  if (actual != expected_content) {
    throw_error(env, "CONNECTOR_PATH_CONTENT_MISMATCH", "CONNECTOR_PATH_CONTENT_MISMATCH: " + path);
    return nullptr;
  }
  napi_value result;
  if (!windows_native_descriptor(env, &file, path, &result))
    return nullptr;
  return result;
}

namespace {

bool append_bounded_windows_file(napi_env env, HANDLE file, const std::string& path, const std::string& content,
                                 uint32_t max_bytes, uint32_t retained_bytes) {
  if (!seek_windows_file(env, file, path, 0, FILE_END) || !write_windows_file(env, file, path, content))
    return false;
  WindowsFileSnapshot snapshot{};
  if (!windows_snapshot(env, file, path, &snapshot))
    return false;
  if (snapshot.size > max_bytes) {
    if (!seek_windows_file(env, file, path, 0, FILE_BEGIN))
      return false;
    std::string existing;
    WindowsFileSnapshot read_snapshot{};
    if (!read_windows_file(env, file, path, max_bytes + static_cast<uint32_t>(content.size()), &existing,
                           &read_snapshot))
      return false;
    const std::string retained = retained_complete_lines(existing, retained_bytes);
    if (!seek_windows_file(env, file, path, 0, FILE_BEGIN))
      return false;
    if (!SetEndOfFile(file)) {
      throw_windows_error(env, "CONNECTOR_PATH_WRITE_FAILED", path, GetLastError());
      return false;
    }
    if (!write_windows_file(env, file, path, retained))
      return false;
  }
  if (!FlushFileBuffers(file)) {
    throw_windows_error(env, "CONNECTOR_PATH_WRITE_FAILED", path, GetLastError());
    return false;
  }
  return true;
}

} // namespace

napi_value windows_assert_directory(napi_env env, napi_callback_info info) {
  napi_value args[1];
  size_t count = 1;
  napi_get_cb_info(env, info, &count, args, nullptr, nullptr);
  std::string path;
  if (count != 1 || !string_argument(env, args[0], &path))
    return nullptr;
  WindowsHandle directory;
  if (!open_windows_directory(env, path, false, &directory))
    return nullptr;
  napi_value result;
  napi_get_undefined(env, &result);
  return result;
}

napi_value windows_ensure_directory(napi_env env, napi_callback_info info) {
  napi_value args[1];
  size_t count = 1;
  napi_get_cb_info(env, info, &count, args, nullptr, nullptr);
  std::string path;
  if (count != 1 || !string_argument(env, args[0], &path))
    return nullptr;
  WindowsHandle directory;
  if (!open_windows_directory(env, path, true, &directory))
    return nullptr;
  napi_value result;
  napi_get_undefined(env, &result);
  return result;
}

napi_value windows_read_file(napi_env env, napi_callback_info info) {
  napi_value args[2];
  size_t count = 2;
  napi_get_cb_info(env, info, &count, args, nullptr, nullptr);
  std::string path;
  uint32_t limit = 0;
  if (count != 2 || !string_argument(env, args[0], &path) || !uint_argument(env, args[1], &limit))
    return nullptr;
  WindowsHandle parent;
  std::wstring leaf;
  if (!open_windows_parent(env, path, &parent, &leaf))
    return nullptr;
  WindowsHandle file;
  if (!nt_open(env, nt_create_file(), parent.get(), leaf, FILE_READ_DATA | FILE_READ_ATTRIBUTES | SYNCHRONIZE,
               kFileOpen, kFileNonDirectoryFile, path, "CONNECTOR_PATH_NOT_REGULAR_FILE", &file, nullptr,
               kStableBytesShareAccess) ||
      !reparse_free(env, file.get(), path, "CONNECTOR_PATH_NOT_REGULAR_FILE"))
    return nullptr;
  std::string content;
  WindowsFileSnapshot snapshot{};
  if (!read_windows_file(env, file.get(), path, std::min<uint32_t>(limit, INT_MAX), &content, &snapshot))
    return nullptr;
  if (!valid_utf8_bytes(content)) {
    throw_error(env, "CONNECTOR_PATH_INVALID_UTF8", "file is not valid UTF-8");
    return nullptr;
  }
  napi_value result;
  napi_create_object(env, &result);
  napi_value value;
  napi_create_string_utf8(env, content.data(), content.size(), &value);
  napi_set_named_property(env, result, "content", value);
  napi_create_bigint_uint64(env, snapshot.dev, &value);
  napi_set_named_property(env, result, "dev", value);
  napi_create_bigint_uint64(env, snapshot.ino, &value);
  napi_set_named_property(env, result, "ino", value);
  napi_create_uint32(env, static_cast<uint32_t>(snapshot.size), &value);
  napi_set_named_property(env, result, "size", value);
  napi_create_double(env, static_cast<double>(snapshot.mtime_ms), &value);
  napi_set_named_property(env, result, "mtimeMs", value);
  return result;
}

napi_value windows_open_regular_file_no_follow(napi_env env, napi_callback_info info) {
  napi_value args[8];
  size_t count = 8;
  napi_get_cb_info(env, info, &count, args, nullptr, nullptr);
  std::string path;
  bool require_single_link = false;
  if ((count != 7 && count != 8) || !string_argument(env, args[0], &path) ||
      !bool_argument(env, args[6], &require_single_link))
    return nullptr;
  WindowsHandle parent;
  std::wstring leaf;
  DirectoryScanHandle* scan = nullptr;
  if (count == 8) {
    scan = directory_scan_handle(env, args[7]);
    if (scan == nullptr || !directory_scan_windows_leaf(env, args[0], &leaf))
      return nullptr;
    path = scan->path + "/" + path;
  } else if (!open_windows_parent(env, path, &parent, &leaf)) {
    return nullptr;
  }
  WindowsHandle file;
  if (!nt_open(env, nt_create_file(), scan == nullptr ? parent.get() : scan->directory.get(), leaf,
               FILE_READ_DATA | FILE_READ_ATTRIBUTES | SYNCHRONIZE, kFileOpen, kFileNonDirectoryFile, path,
               "CONNECTOR_PATH_NOT_REGULAR_FILE", &file) ||
      !reparse_free(env, file.get(), path, "CONNECTOR_PATH_NO_FOLLOW_INVALID"))
    return nullptr;
  WindowsFileSnapshot snapshot{};
  if (!windows_snapshot(env, file.get(), path, &snapshot))
    return nullptr;
  if (require_single_link && snapshot.links != 1) {
    throw_error(env, "CONNECTOR_PATH_NOT_REGULAR_FILE", "regular file has an unexpected hard link: " + path);
    return nullptr;
  }
  if (!expected_windows_regular_identity(env, snapshot, args[1], args[2], args[3], args[4], args[5], path))
    return nullptr;
  napi_value result;
  if (!windows_native_descriptor(env, &file, path, &result))
    return nullptr;
  return result;
}

napi_value windows_append_bounded_file(napi_env env, napi_callback_info info) {
  napi_value args[4];
  size_t count = 4;
  napi_get_cb_info(env, info, &count, args, nullptr, nullptr);
  std::string path;
  std::string content;
  uint32_t max_bytes = 0;
  uint32_t retained_bytes = 0;
  if (count != 4 || !string_argument(env, args[0], &path) || !content_argument(env, args[1], &content) ||
      !uint_argument(env, args[2], &max_bytes) || !uint_argument(env, args[3], &retained_bytes) || max_bytes == 0 ||
      retained_bytes == 0 || retained_bytes > max_bytes || content.size() > UINT32_MAX - max_bytes) {
    throw_error(env, "CONNECTOR_PATH_INVALID", "expected a bounded diagnostics append");
    return nullptr;
  }
  WindowsHandle parent;
  std::wstring leaf;
  if (!open_windows_parent(env, path, &parent, &leaf))
    return nullptr;
  std::lock_guard<std::mutex> append_guard(cached_append_mutex);
  HANDLE file = INVALID_HANDLE_VALUE;
  if (!cached_windows_append_file(env, parent.get(), leaf, path, &file) || !lock_windows_regular_file(env, file, path))
    return nullptr;
  if (!append_bounded_windows_file(env, file, path, content, max_bytes, retained_bytes)) {
    discard_cached_append();
    return nullptr;
  }
  if (!unlock_windows_regular_file(env, file, path)) {
    discard_cached_append();
    return nullptr;
  }
  napi_value result;
  napi_get_undefined(env, &result);
  return result;
}

namespace {

std::wstring windows_replace_temporary_name(const std::wstring& leaf) { return L"." + leaf + L".sapilume-replace.tmp"; }

bool discard_windows_replace_temporary(napi_env env, HANDLE file, const std::string& path) {
  FILE_DISPOSITION_INFO discard{TRUE};
  if (SetFileInformationByHandle(file, FileDispositionInfo, &discard, sizeof(discard)))
    return true;
  const DWORD error = GetLastError();
  bool pending = false;
  napi_value primary = nullptr;
  if (napi_is_exception_pending(env, &pending) == napi_ok && pending)
    napi_get_and_clear_last_exception(env, &primary);
  throw_windows_error(env, "CONNECTOR_PATH_TEMPORARY_CLEANUP_FAILED", path, error);
  if (primary != nullptr) {
    napi_value cleanup = nullptr;
    if (napi_get_and_clear_last_exception(env, &cleanup) == napi_ok) {
      napi_set_named_property(env, primary, "cleanupError", cleanup);
      napi_throw(env, primary);
    }
  }
  return false;
}

bool recover_windows_replace_temporary(napi_env env, HANDLE parent, const std::wstring& temporary,
                                       const std::string& path) {
  bool absent = false;
  if (!windows_leaf_is_absent(env, parent, temporary, path, &absent))
    return false;
  if (absent)
    return true;
  WindowsHandle stale;
  if (!nt_open(env, nt_create_file(), parent, temporary, FILE_READ_ATTRIBUTES | SYNCHRONIZE | DELETE | READ_CONTROL,
               kFileOpen, kFileNonDirectoryFile, path, "CONNECTOR_PATH_TEMPORARY_RECOVERY_INVALID", &stale, nullptr,
               0) ||
      !reparse_free(env, stale.get(), path, "CONNECTOR_PATH_TEMPORARY_RECOVERY_INVALID"))
    return false;
  WindowsFileSnapshot snapshot{};
  if (!windows_snapshot(env, stale.get(), path, &snapshot))
    return false;
  if (snapshot.links != 1) {
    throw_error(env, "CONNECTOR_PATH_TEMPORARY_RECOVERY_INVALID",
                "replacement temporary has an unexpected hard link: " + path);
    return false;
  }
  std::vector<BYTE> user;
  std::vector<BYTE> system;
  std::vector<BYTE> administrators;
  if (!windows_security_context_owns_path(env, stale.get(), path, &user, &system, &administrators,
                                          "CONNECTOR_PATH_TEMPORARY_RECOVERY_INVALID",
                                          "CONNECTOR_PATH_TEMPORARY_RECOVERY_INVALID") ||
      !discard_windows_replace_temporary(env, stale.get(), path))
    return false;
  stale = WindowsHandle();
  return true;
}

bool open_windows_replace_temporary(napi_env env, HANDLE parent, const std::wstring& leaf, const std::string& path,
                                    ACCESS_MASK access, WindowsHandle* output) {
  const std::wstring temporary = windows_replace_temporary_name(leaf);
  if (!recover_windows_replace_temporary(env, parent, temporary, path))
    return false;
  WindowsHandle file;
  if (!nt_open(env, nt_create_file(), parent, temporary, access, kFileCreate, kFileNonDirectoryFile, path,
               "CONNECTOR_PATH_WRITE_FAILED", &file, nullptr, 0))
    return false;
  if (!reparse_free(env, file.get(), path, "CONNECTOR_PATH_WRITE_FAILED")) {
    if (!discard_windows_replace_temporary(env, file.get(), path))
      return false;
    return false;
  }
  *output = std::move(file);
  return true;
}

} // namespace

napi_value windows_replace_file_impl(napi_env env, napi_callback_info info, bool owner_only) {
  napi_value args[2];
  size_t count = 2;
  napi_get_cb_info(env, info, &count, args, nullptr, nullptr);
  std::string path;
  std::string content;
  if (count != 2 || !string_argument(env, args[0], &path) || !content_argument(env, args[1], &content))
    return nullptr;
  WindowsHandle parent;
  std::wstring leaf;
  if (!open_windows_parent(env, path, &parent, &leaf))
    return nullptr;
  const ACCESS_MASK security_access = owner_only ? READ_CONTROL | WRITE_DAC : 0;
  WindowsHandle file;
  if (!open_windows_replace_temporary(env, parent.get(), leaf, path,
                                      FILE_WRITE_DATA | FILE_READ_ATTRIBUTES | SYNCHRONIZE | DELETE | security_access,
                                      &file))
    return nullptr;
  if (!write_windows_file(env, file.get(), path, content)) {
    if (!discard_windows_replace_temporary(env, file.get(), path))
      return nullptr;
    return nullptr;
  }
  if (!FlushFileBuffers(file.get())) {
    throw_windows_error(env, "CONNECTOR_PATH_WRITE_FAILED", path, GetLastError());
    if (!discard_windows_replace_temporary(env, file.get(), path))
      return nullptr;
    return nullptr;
  }
  // The replacement is a stable Sapilume artifact. Seal the temporary file
  // before publication so no crash-visible destination ever inherits a weaker
  // dynamic-child DACL from its parent.
  if (owner_only && !seal_windows_owner_only_dacl(env, file.get(), path)) {
    if (!discard_windows_replace_temporary(env, file.get(), path))
      return nullptr;
    return nullptr;
  }
  if (!windows_regular_or_missing_at(env, parent.get(), leaf, path)) {
    if (!discard_windows_replace_temporary(env, file.get(), path))
      return nullptr;
    return nullptr;
  }
  if (!nt_set_relative_name(env, file.get(), parent.get(), leaf, true, kNtFileRenameInformation, path,
                            "CONNECTOR_PATH_WRITE_FAILED")) {
    if (!discard_windows_replace_temporary(env, file.get(), path))
      return nullptr;
    return nullptr;
  }
  napi_value result;
  napi_get_undefined(env, &result);
  return result;
}

napi_value windows_replace_file(napi_env env, napi_callback_info info) {
  return windows_replace_file_impl(env, info, false);
}

napi_value windows_replace_file_if_exact(napi_env env, napi_callback_info info) {
  napi_value args[3];
  size_t count = 3;
  napi_get_cb_info(env, info, &count, args, nullptr, nullptr);
  std::string path;
  std::string expected_content;
  std::string content;
  if (count != 3 || !string_argument(env, args[0], &path) || !content_argument(env, args[1], &expected_content) ||
      !content_argument(env, args[2], &content))
    return nullptr;
  WindowsHandle parent;
  std::wstring leaf;
  if (!open_windows_parent(env, path, &parent, &leaf))
    return nullptr;
  WindowsHandle expected;
  if (!nt_open(env, nt_create_file(), parent.get(), leaf, FILE_READ_DATA | FILE_READ_ATTRIBUTES | SYNCHRONIZE,
               kFileOpen, kFileNonDirectoryFile, path, "CONNECTOR_PATH_CHANGED", &expected, nullptr, FILE_SHARE_READ) ||
      !reparse_free(env, expected.get(), path, "CONNECTOR_PATH_CHANGED"))
    return nullptr;
  std::string actual;
  WindowsFileSnapshot expected_snapshot{};
  if (!read_windows_file(env, expected.get(), path, static_cast<uint32_t>(expected_content.size()), &actual,
                         &expected_snapshot))
    return nullptr;
  if (actual != expected_content) {
    throw_error(env, "CONNECTOR_PATH_CHANGED", "CONNECTOR_PATH_CHANGED: " + path);
    return nullptr;
  }
  WindowsHandle replacement;
  if (!open_windows_replace_temporary(env, parent.get(), leaf, path,
                                      FILE_WRITE_DATA | FILE_READ_ATTRIBUTES | SYNCHRONIZE | DELETE, &replacement))
    return nullptr;
  if (!write_windows_file(env, replacement.get(), path, content)) {
    if (!discard_windows_replace_temporary(env, replacement.get(), path))
      return nullptr;
    return nullptr;
  }
  if (!FlushFileBuffers(replacement.get())) {
    throw_windows_error(env, "CONNECTOR_PATH_WRITE_FAILED", path, GetLastError());
    if (!discard_windows_replace_temporary(env, replacement.get(), path))
      return nullptr;
    return nullptr;
  }
  WindowsFileSnapshot current{};
  if (!windows_snapshot(env, expected.get(), path, &current)) {
    if (!discard_windows_replace_temporary(env, replacement.get(), path))
      return nullptr;
    return nullptr;
  }
  if (current.dev != expected_snapshot.dev || current.ino != expected_snapshot.ino ||
      current.size != expected_snapshot.size || current.mtime_ns != expected_snapshot.mtime_ns ||
      current.change_ns != expected_snapshot.change_ns) {
    throw_error(env, "CONNECTOR_PATH_CHANGED", "CONNECTOR_PATH_CHANGED: " + path);
    if (!discard_windows_replace_temporary(env, replacement.get(), path))
      return nullptr;
    return nullptr;
  }
  expected = WindowsHandle();
  if (!nt_set_relative_name(env, replacement.get(), parent.get(), leaf, true, kNtFileRenameInformation, path,
                            "CONNECTOR_PATH_CHANGED")) {
    if (!discard_windows_replace_temporary(env, replacement.get(), path))
      return nullptr;
    return nullptr;
  }
  napi_value result;
  napi_get_undefined(env, &result);
  return result;
}

napi_value windows_replace_owner_only_file(napi_env env, napi_callback_info info) {
  return windows_replace_file_impl(env, info, true);
}

napi_value windows_create_file_if_missing_or_exact(napi_env env, napi_callback_info info) {
  napi_value args[4];
  size_t count = 0;
  napi_get_cb_info(env, info, &count, nullptr, nullptr, nullptr);
  if (count != 2 && count != 4) {
    throw_error(env, "CONNECTOR_PATH_ARGUMENT_INVALID",
                "exact file operation requires content and optionally a parent identity");
    return nullptr;
  }
  napi_get_cb_info(env, info, &count, args, nullptr, nullptr);
  std::string path;
  std::string content;
  if (!string_argument(env, args[0], &path) || !content_argument(env, args[1], &content))
    return nullptr;
  WindowsHandle parent;
  std::wstring leaf;
  if (!open_windows_parent(env, path, &parent, &leaf))
    return nullptr;
  WindowsFileSnapshot parent_snapshot{};
  if (count == 4 && !windows_expected_directory(env, parent.get(), path, args[2], args[3], &parent_snapshot))
    return nullptr;
  bool absent = false;
  if (!windows_leaf_is_absent(env, parent.get(), leaf, path, &absent))
    return nullptr;
  WindowsHandle file;
  if (absent) {
    if (!open_windows_replace_temporary(env, parent.get(), leaf, path,
                                        FILE_WRITE_DATA | FILE_READ_ATTRIBUTES | SYNCHRONIZE | DELETE, &file))
      return nullptr;
    if (!write_windows_file(env, file.get(), path, content)) {
      discard_windows_replace_temporary(env, file.get(), path);
      return nullptr;
    }
    if (!FlushFileBuffers(file.get())) {
      throw_windows_error(env, "CONNECTOR_PATH_WRITE_FAILED", path, GetLastError());
      discard_windows_replace_temporary(env, file.get(), path);
      return nullptr;
    }
    if (!nt_set_relative_name(env, file.get(), parent.get(), leaf, false, kNtFileRenameInformation, path,
                              "CONNECTOR_PATH_CONTENT_MISMATCH")) {
      discard_windows_replace_temporary(env, file.get(), path);
      return nullptr;
    }
    napi_value result;
    napi_get_boolean(env, true, &result);
    return result;
  }
  if (!nt_open(env, nt_create_file(), parent.get(), leaf, FILE_READ_DATA | FILE_READ_ATTRIBUTES | SYNCHRONIZE,
               kFileOpen, kFileNonDirectoryFile, path, "CONNECTOR_PATH_NOT_REGULAR_FILE", &file, nullptr,
               kStableBytesShareAccess) ||
      !reparse_free(env, file.get(), path, "CONNECTOR_PATH_NOT_REGULAR_FILE"))
    return nullptr;
  std::string actual;
  WindowsFileSnapshot snapshot{};
  if (!read_windows_file(env, file.get(), path, static_cast<uint32_t>(content.size()), &actual, &snapshot))
    return nullptr;
  if (actual != content) {
    throw_error(env, "CONNECTOR_PATH_CONTENT_MISMATCH", "CONNECTOR_PATH_CONTENT_MISMATCH: " + path);
    return nullptr;
  }
  napi_value result;
  napi_get_boolean(env, false, &result);
  return result;
}

napi_value windows_remove_file_if_exact(napi_env env, napi_callback_info info) {
  napi_value args[4];
  size_t count = 0;
  napi_get_cb_info(env, info, &count, nullptr, nullptr, nullptr);
  if (count != 2 && count != 4) {
    throw_error(env, "CONNECTOR_PATH_ARGUMENT_INVALID",
                "exact file removal requires content and optionally a parent identity");
    return nullptr;
  }
  napi_get_cb_info(env, info, &count, args, nullptr, nullptr);
  std::string path;
  std::string content;
  if (!string_argument(env, args[0], &path) || !content_argument(env, args[1], &content))
    return nullptr;
  WindowsHandle parent;
  std::wstring leaf;
  if (!open_windows_parent(env, path, &parent, &leaf))
    return nullptr;
  WindowsFileSnapshot parent_snapshot{};
  if (count == 4 && !windows_expected_directory(env, parent.get(), path, args[2], args[3], &parent_snapshot))
    return nullptr;
  WindowsHandle file;
  if (!nt_open(env, nt_create_file(), parent.get(), leaf, DELETE | FILE_READ_DATA | FILE_READ_ATTRIBUTES | SYNCHRONIZE,
               kFileOpen, kFileNonDirectoryFile, path, "CONNECTOR_PATH_NOT_REGULAR_FILE", &file, nullptr,
               kStableBytesShareAccess) ||
      !reparse_free(env, file.get(), path, "CONNECTOR_PATH_NOT_REGULAR_FILE"))
    return nullptr;
  std::string actual;
  WindowsFileSnapshot snapshot{};
  if (!read_windows_file(env, file.get(), path, static_cast<uint32_t>(content.size()), &actual, &snapshot))
    return nullptr;
  if (actual != content) {
    throw_error(env, "CONNECTOR_PATH_CONTENT_MISMATCH", "CONNECTOR_PATH_CONTENT_MISMATCH: " + path);
    return nullptr;
  }
  FILE_DISPOSITION_INFO disposition{TRUE};
  if (!SetFileInformationByHandle(file.get(), FileDispositionInfo, &disposition, sizeof(disposition))) {
    throw_windows_error(env, "CONNECTOR_PATH_DELETE_FAILED", path, GetLastError());
    return nullptr;
  }
  napi_value result;
  napi_get_undefined(env, &result);
  return result;
}

} // namespace sapilume::secure_files

#endif
