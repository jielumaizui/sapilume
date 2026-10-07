#include "secure_files_windows_internal.h"

#ifdef _WIN32

namespace sapilume::secure_files {

namespace {

constexpr size_t kDirectoryEnumerationBufferBytes = 64 * 1024;

bool directory_entry_leaf(napi_env env, const FILE_ID_BOTH_DIR_INFO& entry, const std::string& path,
                          std::string* output) {
  const size_t name_bytes = entry.FileNameLength;
  if ((name_bytes % sizeof(wchar_t)) != 0) {
    throw_error(env, "CONNECTOR_PATH_INVALID", "directory contains an invalid leaf: " + path);
    return false;
  }
  const size_t name_length = name_bytes / sizeof(wchar_t);
  const std::wstring leaf(entry.FileName, name_length);
  const int bytes = WideCharToMultiByte(CP_UTF8, WC_ERR_INVALID_CHARS, leaf.data(), static_cast<int>(leaf.size()),
                                        nullptr, 0, nullptr, nullptr);
  if (bytes <= 0 || static_cast<size_t>(bytes) > kMaximumPathBytes) {
    throw_error(env, "CONNECTOR_PATH_INVALID", "directory contains a non-UTF-8 leaf: " + path);
    return false;
  }
  output->resize(static_cast<size_t>(bytes));
  if (WideCharToMultiByte(CP_UTF8, WC_ERR_INVALID_CHARS, leaf.data(), static_cast<int>(leaf.size()), output->data(),
                          bytes, nullptr, nullptr) != bytes) {
    throw_error(env, "CONNECTOR_PATH_INVALID", "directory contains a non-UTF-8 leaf: " + path);
    return false;
  }
  return true;
}

bool append_directory_entry(napi_env env, napi_value result, const FILE_ID_BOTH_DIR_INFO& entry,
                            const std::string& path, uint32_t max_entries, uint32_t* index, bool strict_utf8) {
  const size_t name_length = entry.FileNameLength / sizeof(wchar_t);
  const bool dot = name_length == 1 && entry.FileName[0] == L'.';
  const bool dot_dot = name_length == 2 && entry.FileName[0] == L'.' && entry.FileName[1] == L'.';
  if (dot || dot_dot)
    return true;
  if (*index >= max_entries) {
    throw_error(env, "CONNECTOR_PATH_LIMIT_EXCEEDED", "directory entry limit exceeded: " + path);
    return false;
  }
  napi_value value;
  napi_status status;
  if (strict_utf8) {
    std::string utf8;
    if (!directory_entry_leaf(env, entry, path, &utf8))
      return false;
    status = napi_create_string_utf8(env, utf8.data(), utf8.size(), &value);
  } else {
    status = napi_create_string_utf16(env, reinterpret_cast<const char16_t*>(entry.FileName), name_length, &value);
  }
  if (status != napi_ok || napi_set_element(env, result, *index, value) != napi_ok) {
    throw_error(env, "CONNECTOR_PATH_INVALID", "directory entry result allocation failed: " + path);
    return false;
  }
  *index += 1;
  return true;
}

bool append_directory_page(napi_env env, napi_value result, const std::vector<BYTE>& storage, const std::string& path,
                           uint32_t max_entries, uint32_t* index, bool strict_utf8) {
  size_t offset = 0;
  while (offset < storage.size()) {
    const auto* entry = reinterpret_cast<const FILE_ID_BOTH_DIR_INFO*>(storage.data() + offset);
    const size_t header = offsetof(FILE_ID_BOTH_DIR_INFO, FileName);
    const size_t remaining = storage.size() - offset;
    if (remaining < header || (entry->FileNameLength % sizeof(wchar_t)) != 0 ||
        header + entry->FileNameLength > remaining) {
      throw_error(env, "CONNECTOR_PATH_INVALID", "directory enumeration returned an invalid entry: " + path);
      return false;
    }
    if (!append_directory_entry(env, result, *entry, path, max_entries, index, strict_utf8))
      return false;
    if (entry->NextEntryOffset == 0)
      return true;
    if (entry->NextEntryOffset < header || entry->NextEntryOffset > remaining) {
      throw_error(env, "CONNECTOR_PATH_INVALID", "directory enumeration returned an invalid offset: " + path);
      return false;
    }
    offset += entry->NextEntryOffset;
  }
  throw_error(env, "CONNECTOR_PATH_INVALID", "directory enumeration returned an unterminated page: " + path);
  return false;
}

bool append_directory_entries(napi_env env, napi_value result, HANDLE directory, const std::string& path,
                              uint32_t max_entries) {
  std::vector<BYTE> storage(kDirectoryEnumerationBufferBytes);
  uint32_t index = 0;
  bool restart = true;
  bool complete = false;
  while (true) {
    if (!append_windows_directory_page(env, result, directory, restart, &storage, path, max_entries, &index, true,
                                       &complete))
      return false;
    if (complete)
      return true;
    restart = false;
  }
}

} // namespace

bool append_windows_directory_page(napi_env env, napi_value result, HANDLE directory, bool restart,
                                   std::vector<BYTE>* storage, const std::string& path, uint32_t max_entries,
                                   uint32_t* index, bool strict_utf8, bool* complete) {
  if (storage->empty())
    storage->resize(kDirectoryEnumerationBufferBytes);
  const auto information_class = restart ? FileIdBothDirectoryRestartInfo : FileIdBothDirectoryInfo;
  if (!GetFileInformationByHandleEx(directory, information_class, storage->data(),
                                    static_cast<DWORD>(storage->size()))) {
    const DWORD error = GetLastError();
    if (error == ERROR_NO_MORE_FILES) {
      *complete = true;
      return true;
    }
    throw_windows_error(env, "CONNECTOR_PATH_NOT_DIRECTORY", path, error);
    return false;
  }
  *complete = false;
  return append_directory_page(env, result, *storage, path, max_entries, index, strict_utf8);
}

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
  napi_value result;
  if (napi_create_array(env, &result) != napi_ok ||
      !append_directory_entries(env, result, directory.get(), path, max_entries))
    return nullptr;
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
