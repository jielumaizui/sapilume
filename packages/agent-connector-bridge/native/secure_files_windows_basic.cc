#include "secure_files_windows_internal.h"

#ifdef _WIN32

namespace sapilume::secure_files {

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
               kFileOpen, kFileNonDirectoryFile, path, "CONNECTOR_PATH_NOT_REGULAR_FILE", &file) ||
      !reparse_free(env, file.get(), path, "CONNECTOR_PATH_NOT_REGULAR_FILE"))
    return nullptr;
  std::string content;
  WindowsFileSnapshot snapshot{};
  if (!read_windows_file(env, file.get(), path, limit, &content, &snapshot))
    return nullptr;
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
  napi_value args[7];
  size_t count = 7;
  napi_get_cb_info(env, info, &count, args, nullptr, nullptr);
  std::string path;
  bool require_single_link = false;
  if (count != 7 || !string_argument(env, args[0], &path) || !bool_argument(env, args[6], &require_single_link))
    return nullptr;
  WindowsHandle parent;
  std::wstring leaf;
  if (!open_windows_parent(env, path, &parent, &leaf))
    return nullptr;
  WindowsHandle file;
  if (!nt_open(env, nt_create_file(), parent.get(), leaf, FILE_READ_DATA | FILE_READ_ATTRIBUTES | SYNCHRONIZE,
               kFileOpen, kFileNonDirectoryFile, path, "CONNECTOR_PATH_NOT_REGULAR_FILE", &file) ||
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
  WindowsHandle file;
  if (!nt_open(env, nt_create_file(), parent.get(), leaf,
               FILE_READ_DATA | FILE_WRITE_DATA | FILE_READ_ATTRIBUTES | SYNCHRONIZE, kFileOpenIf,
               kFileNonDirectoryFile, path, "CONNECTOR_PATH_NOT_REGULAR_FILE", &file) ||
      !reparse_free(env, file.get(), path, "CONNECTOR_PATH_NOT_REGULAR_FILE"))
    return nullptr;
  if (!lock_windows_regular_file(env, file.get(), path))
    return nullptr;
  if (!seek_windows_file(env, file.get(), path, 0, FILE_END))
    return nullptr;
  if (!write_windows_file(env, file.get(), path, content))
    return nullptr;
  WindowsFileSnapshot snapshot{};
  if (!windows_snapshot(env, file.get(), path, &snapshot))
    return nullptr;
  if (snapshot.size > max_bytes) {
    if (!seek_windows_file(env, file.get(), path, 0, FILE_BEGIN))
      return nullptr;
    std::string existing;
    WindowsFileSnapshot read_snapshot{};
    if (!read_windows_file(env, file.get(), path, max_bytes + static_cast<uint32_t>(content.size()), &existing,
                           &read_snapshot))
      return nullptr;
    const std::string retained = retained_complete_lines(existing, retained_bytes);
    if (!seek_windows_file(env, file.get(), path, 0, FILE_BEGIN))
      return nullptr;
    if (!SetEndOfFile(file.get())) {
      throw_windows_error(env, "CONNECTOR_PATH_WRITE_FAILED", path, GetLastError());
      return nullptr;
    }
    if (!write_windows_file(env, file.get(), path, retained))
      return nullptr;
  }
  if (!FlushFileBuffers(file.get())) {
    throw_windows_error(env, "CONNECTOR_PATH_WRITE_FAILED", path, GetLastError());
    return nullptr;
  }
  napi_value result;
  napi_get_undefined(env, &result);
  return result;
}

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
  const std::wstring temporary = L"." + leaf + L".sapilume-" + std::to_wstring(GetCurrentProcessId()) + L"-" +
                                 std::to_wstring(windows_temporary_file_nonce.fetch_add(1, std::memory_order_relaxed)) +
                                 L".tmp";
  const ACCESS_MASK security_access = owner_only ? READ_CONTROL | WRITE_DAC : 0;
  WindowsHandle file;
  if (!nt_open(env, nt_create_file(), parent.get(), temporary,
               FILE_WRITE_DATA | FILE_READ_ATTRIBUTES | SYNCHRONIZE | DELETE | security_access, kFileCreate,
               kFileNonDirectoryFile, path, "CONNECTOR_PATH_WRITE_FAILED", &file) ||
      !reparse_free(env, file.get(), path, "CONNECTOR_PATH_WRITE_FAILED"))
    return nullptr;
  if (!write_windows_file(env, file.get(), path, content) || !FlushFileBuffers(file.get())) {
    FILE_DISPOSITION_INFO discard{TRUE};
    SetFileInformationByHandle(file.get(), FileDispositionInfo, &discard, sizeof(discard));
    return nullptr;
  }
  // The replacement is a stable Sapilume artifact. Seal the temporary file
  // before publication so no crash-visible destination ever inherits a weaker
  // dynamic-child DACL from its parent.
  if (owner_only && !seal_windows_owner_only_dacl(env, file.get(), path)) {
    FILE_DISPOSITION_INFO discard{TRUE};
    SetFileInformationByHandle(file.get(), FileDispositionInfo, &discard, sizeof(discard));
    return nullptr;
  }
  if (!windows_regular_or_missing_at(env, parent.get(), leaf, path)) {
    FILE_DISPOSITION_INFO discard{TRUE};
    SetFileInformationByHandle(file.get(), FileDispositionInfo, &discard, sizeof(discard));
    return nullptr;
  }
  if (!nt_set_relative_name(env, file.get(), parent.get(), leaf, true, kNtFileRenameInformation, path,
                            "CONNECTOR_PATH_WRITE_FAILED")) {
    FILE_DISPOSITION_INFO discard{TRUE};
    SetFileInformationByHandle(file.get(), FileDispositionInfo, &discard, sizeof(discard));
    return nullptr;
  }
  napi_value result;
  napi_get_undefined(env, &result);
  return result;
}

napi_value windows_replace_file(napi_env env, napi_callback_info info) {
  return windows_replace_file_impl(env, info, false);
}

napi_value windows_replace_owner_only_file(napi_env env, napi_callback_info info) {
  return windows_replace_file_impl(env, info, true);
}

napi_value windows_create_file_if_missing_or_exact(napi_env env, napi_callback_info info) {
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
  WindowsHandle file;
  ULONG_PTR creation_information = 0;
  if (!nt_open(env, nt_create_file(), parent.get(), leaf,
               FILE_READ_DATA | FILE_WRITE_DATA | FILE_READ_ATTRIBUTES | SYNCHRONIZE, kFileOpenIf,
               kFileNonDirectoryFile, path, "CONNECTOR_PATH_NOT_REGULAR_FILE", &file, &creation_information) ||
      !reparse_free(env, file.get(), path, "CONNECTOR_PATH_NOT_REGULAR_FILE"))
    return nullptr;
  if (creation_information == kFileCreated) {
    if (!write_windows_file(env, file.get(), path, content))
      return nullptr;
    if (!FlushFileBuffers(file.get())) {
      throw_windows_error(env, "CONNECTOR_PATH_WRITE_FAILED", path, GetLastError());
      return nullptr;
    }
    napi_value result;
    napi_get_boolean(env, true, &result);
    return result;
  }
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
  WindowsHandle file;
  if (!nt_open(env, nt_create_file(), parent.get(), leaf, DELETE | FILE_READ_DATA | FILE_READ_ATTRIBUTES | SYNCHRONIZE,
               kFileOpen, kFileNonDirectoryFile, path, "CONNECTOR_PATH_NOT_REGULAR_FILE", &file) ||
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
