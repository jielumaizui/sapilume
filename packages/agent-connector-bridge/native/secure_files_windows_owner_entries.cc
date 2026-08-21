#include "secure_files_windows_internal.h"

#ifdef _WIN32

namespace sapilume::secure_files {

napi_value windows_owner_only_directory_entries_profile(napi_env env, napi_callback_info info, bool scratch) {
  napi_value args[2];
  size_t count = 2;
  napi_get_cb_info(env, info, &count, args, nullptr, nullptr);
  std::string path;
  uint32_t max_entries = 0;
  if (count != 2 || !string_argument(env, args[0], &path) ||
      napi_get_value_uint32(env, args[1], &max_entries) != napi_ok || max_entries == 0) {
    throw_error(env, "CONNECTOR_PATH_INVALID", "expected a positive directory entry limit");
    return nullptr;
  }
  WindowsHandle directory;
  if (!open_windows_directory(env, path, false, &directory, READ_CONTROL) ||
      !(scratch ? verify_windows_scratch_directory_dacl(env, directory.get(), path)
                : verify_windows_owner_only_dacl(env, directory.get(), path)))
    return nullptr;
  DWORD length = GetFinalPathNameByHandleW(directory.get(), nullptr, 0, FILE_NAME_NORMALIZED | VOLUME_NAME_DOS);
  if (length == 0 || length > 32 * 1024) {
    throw_windows_error(env, "CONNECTOR_PATH_NOT_DIRECTORY", path, GetLastError());
    return nullptr;
  }
  std::vector<wchar_t> directory_path(length + 1);
  const DWORD written =
      GetFinalPathNameByHandleW(directory.get(), directory_path.data(), static_cast<DWORD>(directory_path.size()),
                                FILE_NAME_NORMALIZED | VOLUME_NAME_DOS);
  if (written == 0 || written >= directory_path.size()) {
    throw_windows_error(env, "CONNECTOR_PATH_NOT_DIRECTORY", path, GetLastError());
    return nullptr;
  }
  std::wstring pattern(directory_path.data(), written);
  if (!pattern.empty() && pattern.back() != L'\\')
    pattern.push_back(L'\\');
  pattern.push_back(L'*');
  WIN32_FIND_DATAW entry{};
  HANDLE search = FindFirstFileW(pattern.c_str(), &entry);
  if (search == INVALID_HANDLE_VALUE) {
    const DWORD error = GetLastError();
    if (error == ERROR_FILE_NOT_FOUND) {
      napi_value empty;
      napi_create_array(env, &empty);
      return empty;
    }
    throw_windows_error(env, "CONNECTOR_PATH_NOT_DIRECTORY", path, error);
    return nullptr;
  }
  napi_value result;
  napi_create_array(env, &result);
  uint32_t index = 0;
  do {
    const std::wstring leaf(entry.cFileName);
    if (leaf == L"." || leaf == L"..")
      continue;
    const int bytes = WideCharToMultiByte(CP_UTF8, WC_ERR_INVALID_CHARS, leaf.data(), static_cast<int>(leaf.size()),
                                          nullptr, 0, nullptr, nullptr);
    if (bytes <= 0 || static_cast<size_t>(bytes) > kMaximumPathBytes) {
      FindClose(search);
      throw_error(env, "CONNECTOR_PATH_INVALID", "directory contains a non-UTF-8 leaf: " + path);
      return nullptr;
    }
    std::string utf8(static_cast<size_t>(bytes), '\0');
    if (WideCharToMultiByte(CP_UTF8, WC_ERR_INVALID_CHARS, leaf.data(), static_cast<int>(leaf.size()), utf8.data(),
                            bytes, nullptr, nullptr) != bytes) {
      FindClose(search);
      throw_error(env, "CONNECTOR_PATH_INVALID", "directory contains a non-UTF-8 leaf: " + path);
      return nullptr;
    }
    if (index >= max_entries) {
      FindClose(search);
      throw_error(env, "CONNECTOR_PATH_LIMIT_EXCEEDED", "directory entry limit exceeded: " + path);
      return nullptr;
    }
    napi_value value;
    napi_create_string_utf8(env, utf8.data(), utf8.size(), &value);
    napi_set_element(env, result, index, value);
    index += 1;
  } while (FindNextFileW(search, &entry));
  const DWORD final_error = GetLastError();
  FindClose(search);
  if (final_error != ERROR_NO_MORE_FILES) {
    throw_windows_error(env, "CONNECTOR_PATH_NOT_DIRECTORY", path, final_error);
    return nullptr;
  }
  return result;
}

napi_value windows_owner_only_directory_entries(napi_env env, napi_callback_info info) {
  return windows_owner_only_directory_entries_profile(env, info, false);
}

napi_value windows_owner_only_scratch_directory_entries(napi_env env, napi_callback_info info) {
  return windows_owner_only_directory_entries_profile(env, info, true);
}

} // namespace sapilume::secure_files

#endif
