#include "secure_files_windows_internal.h"

#ifdef _WIN32

namespace sapilume::secure_files {

napi_value windows_directory_is_within(napi_env env, napi_callback_info info) {
  napi_value args[7];
  size_t count = 7;
  napi_get_cb_info(env, info, &count, args, nullptr, nullptr);
  if (count != 6) {
    throw_error(env, "CONNECTOR_PATH_INVALID", "directory ancestry requires two paths and their identities");
    return nullptr;
  }
  std::string path;
  std::string ancestor_path;
  if (!string_argument(env, args[0], &path) || !string_argument(env, args[3], &ancestor_path))
    return nullptr;
  WindowsHandle directory;
  WindowsHandle ancestor;
  WindowsFileSnapshot expected{};
  WindowsFileSnapshot ancestor_snapshot{};
  if (!open_windows_directory(env, path, false, &directory) ||
      !open_windows_directory(env, ancestor_path, false, &ancestor) ||
      !windows_expected_directory(env, directory.get(), path, args[1], args[2], &expected) ||
      !windows_expected_directory(env, ancestor.get(), ancestor_path, args[4], args[5], &ancestor_snapshot))
    return nullptr;

  const DWORD flags = FILE_NAME_NORMALIZED | VOLUME_NAME_NT;
  const DWORD length = GetFinalPathNameByHandleW(directory.get(), nullptr, 0, flags);
  if (length == 0) {
    throw_windows_error(env, "CONNECTOR_PATH_NOT_DIRECTORY", path, GetLastError());
    return nullptr;
  }
  if (length > 32 * 1024) {
    throw_error(env, "CONNECTOR_PATH_INVALID", "directory ancestry path is too long");
    return nullptr;
  }
  std::vector<wchar_t> buffer(length + 1);
  const DWORD written =
      GetFinalPathNameByHandleW(directory.get(), buffer.data(), static_cast<DWORD>(buffer.size()), flags);
  if (written == 0) {
    throw_windows_error(env, "CONNECTOR_PATH_NOT_DIRECTORY", path, GetLastError());
    return nullptr;
  }
  if (written >= buffer.size()) {
    throw_error(env, "CONNECTOR_PATH_CHANGED", "directory ancestry path changed while reading");
    return nullptr;
  }
  const std::wstring canonical(buffer.data(), written);
  const size_t volume_end = canonical.find(L'\\', 8);
  if (canonical.compare(0, 8, L"\\Device\\") != 0 || volume_end == std::wstring::npos || volume_end == 8) {
    throw_error(env, "CONNECTOR_PATH_INVALID", "directory ancestry has no local NT volume root");
    return nullptr;
  }

  // Hold the whole ancestry without delete sharing until the final identity is
  // checked. Names locate handles; only volume/file identities decide containment.
  std::vector<WindowsHandle> chain;
  const NtCreateFileFunction create_file = nt_create_file();
  size_t start = 0;
  size_t end = volume_end + 1;
  bool within = false;
  WindowsFileSnapshot current{};
  for (;;) {
    WindowsHandle next;
    if (!nt_open(env, create_file, chain.empty() ? nullptr : chain.back().get(), canonical.substr(start, end - start),
                 FILE_TRAVERSE | FILE_READ_ATTRIBUTES | SYNCHRONIZE, kFileOpen, kFileDirectoryFile, path,
                 "CONNECTOR_PATH_NOT_DIRECTORY", &next, nullptr, FILE_SHARE_READ | FILE_SHARE_WRITE, 0) ||
        !reparse_free(env, next.get(), path, "CONNECTOR_PATH_NOT_DIRECTORY") ||
        !windows_directory_snapshot(env, next.get(), path, &current))
      return nullptr;
    within = within || (current.dev == ancestor_snapshot.dev && current.ino == ancestor_snapshot.ino);
    chain.push_back(std::move(next));
    if (end == canonical.size())
      break;
    start = chain.size() == 1 ? end : end + 1;
    end = canonical.find(L'\\', start);
    if (end == std::wstring::npos)
      end = canonical.size();
    if (start == end) {
      throw_error(env, "CONNECTOR_PATH_INVALID", "directory ancestry contains an empty component");
      return nullptr;
    }
  }
  if (current.dev != expected.dev || current.ino != expected.ino) {
    throw_error(env, "CONNECTOR_PATH_CHANGED", "directory ancestry no longer names the expected directory");
    return nullptr;
  }
  napi_value result;
  napi_get_boolean(env, within, &result);
  return result;
}

napi_value windows_available_bytes(napi_env env, napi_callback_info info) {
  napi_value args[1];
  size_t count = 1;
  napi_get_cb_info(env, info, &count, args, nullptr, nullptr);
  std::string path;
  if (count != 1 || !string_argument(env, args[0], &path))
    return nullptr;
  WindowsHandle directory;
  if (!open_windows_directory(env, path, false, &directory))
    return nullptr;
  DWORD length = GetFinalPathNameByHandleW(directory.get(), nullptr, 0, FILE_NAME_NORMALIZED | VOLUME_NAME_DOS);
  if (length == 0 || length > 32 * 1024) {
    throw_windows_error(env, "CONNECTOR_PATH_NOT_DIRECTORY", path, GetLastError());
    return nullptr;
  }
  std::vector<wchar_t> final_path(length + 1);
  const DWORD written =
      GetFinalPathNameByHandleW(directory.get(), final_path.data(), static_cast<DWORD>(final_path.size()),
                                FILE_NAME_NORMALIZED | VOLUME_NAME_DOS);
  if (written == 0 || written >= final_path.size()) {
    throw_windows_error(env, "CONNECTOR_PATH_NOT_DIRECTORY", path, GetLastError());
    return nullptr;
  }
  ULARGE_INTEGER available{};
  if (!GetDiskFreeSpaceExW(final_path.data(), &available, nullptr, nullptr)) {
    throw_windows_error(env, "CONNECTOR_PATH_NOT_DIRECTORY", path, GetLastError());
    return nullptr;
  }
  napi_value result;
  napi_create_bigint_uint64(env, available.QuadPart, &result);
  return result;
}

napi_value windows_sync_directory(napi_env env, napi_callback_info info) {
  napi_value args[1];
  size_t count = 1;
  napi_get_cb_info(env, info, &count, args, nullptr, nullptr);
  std::string path;
  if (count != 1 || !string_argument(env, args[0], &path))
    return nullptr;
  WindowsHandle directory;
  if (!open_windows_directory(env, path, false, &directory, FILE_WRITE_DATA) ||
      !flush_windows_handle(env, directory.get(), path, true))
    return nullptr;
  napi_value result;
  napi_get_undefined(env, &result);
  return result;
}

napi_value windows_sync_regular_file(napi_env env, napi_callback_info info) {
  napi_value args[1];
  size_t count = 1;
  napi_get_cb_info(env, info, &count, args, nullptr, nullptr);
  std::string path;
  if (count != 1 || !string_argument(env, args[0], &path))
    return nullptr;
  WindowsHandle parent;
  std::wstring leaf;
  if (!open_windows_parent(env, path, &parent, &leaf))
    return nullptr;
  WindowsHandle file;
  if (!nt_open(env, nt_create_file(), parent.get(), leaf, FILE_READ_ATTRIBUTES | FILE_WRITE_DATA | SYNCHRONIZE,
               kFileOpen, kFileNonDirectoryFile, path, "CONNECTOR_PATH_NOT_REGULAR_FILE", &file) ||
      !reparse_free(env, file.get(), path, "CONNECTOR_PATH_NOT_REGULAR_FILE") ||
      !flush_windows_handle(env, file.get(), path, false))
    return nullptr;
  napi_value result;
  napi_get_undefined(env, &result);
  return result;
}

enum class WindowsDirectoryRemovalPolicy { OwnerOnly, Scratch, Identity };

napi_value windows_remove_directory_profile(napi_env env, napi_callback_info info,
                                            WindowsDirectoryRemovalPolicy policy) {
  napi_value args[5];
  size_t count = 0;
  napi_get_cb_info(env, info, &count, nullptr, nullptr, nullptr);
  if (count != 5) {
    throw_error(env, "CONNECTOR_PATH_ARGUMENT_INVALID", "directory removal requires a path and two identities");
    return nullptr;
  }
  napi_get_cb_info(env, info, &count, args, nullptr, nullptr);
  std::string path;
  if (count != 5 || !string_argument(env, args[0], &path))
    return nullptr;
  WindowsHandle parent;
  std::wstring leaf;
  if (!open_windows_parent(env, path, &parent, &leaf, FILE_WRITE_DATA))
    return nullptr;
  WindowsFileSnapshot parent_snapshot{};
  if (!windows_expected_directory(env, parent.get(), path, args[3], args[4], &parent_snapshot))
    return nullptr;
  {
    WindowsHandle directory;
    if (!nt_open(env, nt_create_file(), parent.get(), leaf,
                 DELETE | FILE_LIST_DIRECTORY | FILE_TRAVERSE | FILE_READ_ATTRIBUTES | SYNCHRONIZE | READ_CONTROL,
                 kFileOpen, kFileDirectoryFile, path, "CONNECTOR_PATH_NOT_DIRECTORY", &directory) ||
        !reparse_free(env, directory.get(), path, "CONNECTOR_PATH_NOT_DIRECTORY") ||
        (policy == WindowsDirectoryRemovalPolicy::Scratch &&
         !verify_windows_scratch_directory_dacl(env, directory.get(), path)) ||
        (policy == WindowsDirectoryRemovalPolicy::OwnerOnly &&
         !verify_windows_owner_only_dacl(env, directory.get(), path)))
      return nullptr;
    WindowsFileSnapshot snapshot{};
    if (!windows_expected_directory(env, directory.get(), path, args[1], args[2], &snapshot))
      return nullptr;
    FILE_DISPOSITION_INFO disposition{TRUE};
    if (!SetFileInformationByHandle(directory.get(), FileDispositionInfo, &disposition, sizeof(disposition))) {
      throw_windows_error(env, "CONNECTOR_PATH_DELETE_FAILED", path, GetLastError());
      return nullptr;
    }
  }
  if (!flush_windows_handle(env, parent.get(), path, true))
    return nullptr;
  napi_value result;
  napi_get_undefined(env, &result);
  return result;
}

napi_value windows_remove_owner_only_directory(napi_env env, napi_callback_info info) {
  return windows_remove_directory_profile(env, info, WindowsDirectoryRemovalPolicy::OwnerOnly);
}

napi_value windows_remove_owner_only_scratch_directory(napi_env env, napi_callback_info info) {
  return windows_remove_directory_profile(env, info, WindowsDirectoryRemovalPolicy::Scratch);
}

napi_value windows_remove_directory_if_identity(napi_env env, napi_callback_info info) {
  return windows_remove_directory_profile(env, info, WindowsDirectoryRemovalPolicy::Identity);
}

} // namespace sapilume::secure_files

#endif
