#include "secure_files_windows_internal.h"

#ifdef _WIN32

namespace sapilume::secure_files {

bool open_windows_owner_only_path(napi_env env, const std::string& path, bool directory, ACCESS_MASK access,
                                  WindowsHandle* output,
                                  ULONG share_access = FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE) {
  WindowsHandle parent;
  std::wstring leaf;
  if (!open_windows_parent(env, path, &parent, &leaf))
    return false;
  if (!nt_open(env, nt_create_file(), parent.get(), leaf, access | FILE_READ_ATTRIBUTES | SYNCHRONIZE, kFileOpen,
               directory ? kFileDirectoryFile : kFileNonDirectoryFile, path, "WINDOWS_OWNER_ONLY_DACL_INVALID", output,
               nullptr, share_access) ||
      !reparse_free(env, output->get(), path, "WINDOWS_OWNER_ONLY_DACL_INVALID"))
    return false;
  return true;
}

napi_value windows_owner_only_path(napi_env env, napi_callback_info info, bool seal) {
  napi_value args[2];
  size_t count = 2;
  napi_get_cb_info(env, info, &count, args, nullptr, nullptr);
  std::string path;
  bool directory = false;
  if (count != 2 || !string_argument(env, args[0], &path) || !bool_argument(env, args[1], &directory))
    return nullptr;
  WindowsHandle file;
  const ACCESS_MASK access = READ_CONTROL | (seal ? WRITE_DAC : 0);
  if (!open_windows_owner_only_path(env, path, directory, access, &file))
    return nullptr;
  if (seal && !directory) {
    WindowsFileSnapshot snapshot{};
    if (!windows_snapshot(env, file.get(), path, &snapshot))
      return nullptr;
    if (snapshot.links != 1) {
      throw_error(env, "WINDOWS_OWNER_ONLY_DACL_INVALID", "owner-only file must have exactly one link: " + path);
      return nullptr;
    }
  }
  if (!(seal ? seal_windows_owner_only_dacl(env, file.get(), path)
             : verify_windows_owner_only_dacl(env, file.get(), path)))
    return nullptr;
  napi_value result;
  napi_get_undefined(env, &result);
  return result;
}

napi_value windows_seal_owner_only_path(napi_env env, napi_callback_info info) {
  return windows_owner_only_path(env, info, true);
}

napi_value windows_assert_owner_only_path(napi_env env, napi_callback_info info) {
  return windows_owner_only_path(env, info, false);
}

napi_value windows_describe_directory(napi_env env, napi_callback_info info) {
  napi_value args[2];
  size_t count = 2;
  napi_get_cb_info(env, info, &count, args, nullptr, nullptr);
  std::string path;
  bool owner_only = false;
  if (count != 2 || !string_argument(env, args[0], &path) || !bool_argument(env, args[1], &owner_only))
    return nullptr;
  WindowsHandle directory;
  if (!open_windows_directory(env, path, false, &directory, owner_only ? READ_CONTROL : 0))
    return nullptr;
  if (owner_only && !verify_windows_owner_only_dacl(env, directory.get(), path))
    return nullptr;
  WindowsFileSnapshot snapshot{};
  if (!windows_directory_snapshot(env, directory.get(), path, &snapshot))
    return nullptr;
  return windows_directory_identity_value(env, path, snapshot);
}

napi_value windows_describe_publish_directory(napi_env env, napi_callback_info info) {
  napi_value args[1];
  size_t count = 1;
  napi_get_cb_info(env, info, &count, args, nullptr, nullptr);
  std::string path;
  if (count != 1 || !string_argument(env, args[0], &path))
    return nullptr;
  WindowsHandle directory;
  if (!open_windows_directory(env, path, false, &directory))
    return nullptr;
  WindowsFileSnapshot snapshot{};
  if (!windows_directory_snapshot(env, directory.get(), path, &snapshot))
    return nullptr;
  return windows_directory_identity_value(env, path, snapshot);
}

napi_value windows_describe_owner_only_scratch_directory(napi_env env, napi_callback_info info) {
  napi_value args[1];
  size_t count = 1;
  napi_get_cb_info(env, info, &count, args, nullptr, nullptr);
  std::string path;
  if (count != 1 || !string_argument(env, args[0], &path))
    return nullptr;
  WindowsHandle directory;
  if (!open_windows_directory(env, path, false, &directory, READ_CONTROL) ||
      !verify_windows_scratch_directory_dacl(env, directory.get(), path))
    return nullptr;
  WindowsFileSnapshot snapshot{};
  if (!windows_directory_snapshot(env, directory.get(), path, &snapshot))
    return nullptr;
  return windows_directory_identity_value(env, path, snapshot);
}

napi_value windows_ensure_owner_only_directory(napi_env env, napi_callback_info info) {
  napi_value args[1];
  size_t count = 1;
  napi_get_cb_info(env, info, &count, args, nullptr, nullptr);
  std::string path;
  if (count != 1 || !string_argument(env, args[0], &path))
    return nullptr;
  WindowsHandle directory;
  if (!open_windows_directory(env, path, true, &directory, READ_CONTROL | WRITE_DAC))
    return nullptr;
  if (!seal_windows_owner_only_dacl(env, directory.get(), path))
    return nullptr;
  WindowsFileSnapshot snapshot{};
  if (!windows_directory_snapshot(env, directory.get(), path, &snapshot))
    return nullptr;
  return windows_directory_identity_value(env, path, snapshot);
}

napi_value windows_ensure_owner_only_scratch_directory(napi_env env, napi_callback_info info) {
  napi_value args[1];
  size_t count = 1;
  napi_get_cb_info(env, info, &count, args, nullptr, nullptr);
  std::string path;
  if (count != 1 || !string_argument(env, args[0], &path))
    return nullptr;
  WindowsHandle directory;
  if (!open_windows_directory(env, path, true, &directory, READ_CONTROL | WRITE_DAC))
    return nullptr;
  if (!seal_windows_scratch_directory_dacl(env, directory.get(), path))
    return nullptr;
  WindowsFileSnapshot snapshot{};
  if (!windows_directory_snapshot(env, directory.get(), path, &snapshot))
    return nullptr;
  return windows_directory_identity_value(env, path, snapshot);
}

bool windows_leaf_name(napi_env env, const std::string& leaf, std::wstring* output) {
  if (!leaf_name(leaf) || !utf8_to_wide(env, leaf, output) || output->empty() || *output == L"." || *output == L".." ||
      output->find_first_of(L"\\\\/:*?\"<>|") != std::wstring::npos || output->find(L'\0') != std::wstring::npos) {
    throw_error(env, "CONNECTOR_PATH_INVALID", "expected one canonical path leaf");
    return false;
  }
  return true;
}

bool windows_expected_directory(napi_env env, HANDLE directory, const std::string& path, napi_value dev, napi_value ino,
                                WindowsFileSnapshot* output) {
  uint64_t expected_dev = 0;
  uint64_t expected_ino = 0;
  if (!bigint_argument(env, dev, &expected_dev) || !bigint_argument(env, ino, &expected_ino) ||
      !windows_directory_snapshot(env, directory, path, output))
    return false;
  if (output->dev != expected_dev || output->ino != expected_ino) {
    throw_error(env, "CONNECTOR_PATH_CHANGED", "CONNECTOR_PATH_CHANGED: " + path);
    return false;
  }
  return true;
}

napi_value windows_create_owner_only_directory(napi_env env, napi_callback_info info) {
  napi_value args[4];
  size_t count = 4;
  napi_get_cb_info(env, info, &count, args, nullptr, nullptr);
  std::string parent_path;
  std::string leaf_text;
  std::wstring leaf;
  if (count != 4 || !string_argument(env, args[0], &parent_path) || !string_argument(env, args[3], &leaf_text) ||
      !windows_leaf_name(env, leaf_text, &leaf))
    return nullptr;
  WindowsHandle parent;
  if (!open_windows_directory(env, parent_path, false, &parent, READ_CONTROL | FILE_WRITE_DATA) ||
      !verify_windows_owner_only_dacl(env, parent.get(), parent_path))
    return nullptr;
  WindowsFileSnapshot parent_snapshot{};
  if (!windows_expected_directory(env, parent.get(), parent_path, args[1], args[2], &parent_snapshot))
    return nullptr;
  WindowsHandle directory;
  if (!nt_open(env, nt_create_file(), parent.get(), leaf,
               FILE_LIST_DIRECTORY | FILE_TRAVERSE | FILE_READ_ATTRIBUTES | SYNCHRONIZE | READ_CONTROL | WRITE_DAC,
               kFileCreate, kFileDirectoryFile, parent_path + "\\" + leaf_text, "CONNECTOR_PATH_CREATE_FAILED",
               &directory) ||
      !reparse_free(env, directory.get(), parent_path + "\\" + leaf_text, "CONNECTOR_PATH_CREATE_FAILED") ||
      !seal_windows_owner_only_dacl(env, directory.get(), parent_path + "\\" + leaf_text))
    return nullptr;
  WindowsFileSnapshot snapshot{};
  if (!windows_directory_snapshot(env, directory.get(), parent_path + "\\" + leaf_text, &snapshot) ||
      !flush_windows_handle(env, parent.get(), parent_path, true))
    return nullptr;
  return windows_directory_identity_value(env, parent_path + "\\" + leaf_text, snapshot);
}

napi_value windows_publish_owner_only_directory(napi_env env, napi_callback_info info) {
  napi_value args[6];
  size_t count = 6;
  napi_get_cb_info(env, info, &count, args, nullptr, nullptr);
  std::string staging_path;
  std::string destination_path;
  if (count != 6 || !string_argument(env, args[0], &staging_path) || !string_argument(env, args[1], &destination_path))
    return nullptr;
  WindowsHandle staging_parent;
  WindowsHandle destination_parent;
  std::wstring staging_leaf;
  std::wstring destination_leaf;
  if (!open_windows_parent(env, staging_path, &staging_parent, &staging_leaf) ||
      !open_windows_parent(env, destination_path, &destination_parent, &destination_leaf,
                           FILE_WRITE_DATA | READ_CONTROL))
    return nullptr;
  WindowsFileSnapshot staging_parent_snapshot{};
  WindowsFileSnapshot destination_parent_snapshot{};
  if (!windows_expected_directory(env, staging_parent.get(), staging_path, args[4], args[5],
                                  &staging_parent_snapshot) ||
      !windows_expected_directory(env, destination_parent.get(), destination_path, args[4], args[5],
                                  &destination_parent_snapshot) ||
      staging_parent_snapshot.dev != destination_parent_snapshot.dev ||
      staging_parent_snapshot.ino != destination_parent_snapshot.ino ||
      !verify_windows_owner_only_dacl(env, destination_parent.get(), destination_path))
    return nullptr;
  WindowsHandle staging;
  if (!nt_open(env, nt_create_file(), staging_parent.get(), staging_leaf,
               DELETE | FILE_LIST_DIRECTORY | FILE_TRAVERSE | FILE_READ_ATTRIBUTES | SYNCHRONIZE | READ_CONTROL,
               kFileOpen, kFileDirectoryFile, staging_path, "CONNECTOR_PATH_NOT_DIRECTORY", &staging) ||
      !reparse_free(env, staging.get(), staging_path, "CONNECTOR_PATH_NOT_DIRECTORY") ||
      !verify_windows_owner_only_dacl(env, staging.get(), staging_path))
    return nullptr;
  WindowsFileSnapshot staging_snapshot{};
  if (!windows_expected_directory(env, staging.get(), staging_path, args[2], args[3], &staging_snapshot))
    return nullptr;
  bool absent = false;
  if (!windows_leaf_is_absent(env, destination_parent.get(), destination_leaf, destination_path, &absent))
    return nullptr;
  if (!absent) {
    throw_error(env, "CONNECTOR_PATH_DESTINATION_EXISTS", "destination directory already exists: " + destination_path);
    return nullptr;
  }
  if (!nt_set_relative_name(env, staging.get(), destination_parent.get(), destination_leaf, false,
                            kNtFileRenameInformation, destination_path, "CONNECTOR_PATH_PUBLISH_FAILED")) {
    return nullptr;
  }
  WindowsHandle published;
  if (!nt_open(env, nt_create_file(), destination_parent.get(), destination_leaf,
               FILE_LIST_DIRECTORY | FILE_TRAVERSE | FILE_READ_ATTRIBUTES | SYNCHRONIZE | READ_CONTROL, kFileOpen,
               kFileDirectoryFile, destination_path, "CONNECTOR_PATH_PUBLISH_FAILED", &published) ||
      !reparse_free(env, published.get(), destination_path, "CONNECTOR_PATH_PUBLISH_FAILED") ||
      !verify_windows_owner_only_dacl(env, published.get(), destination_path))
    return nullptr;
  WindowsFileSnapshot published_snapshot{};
  if (!windows_directory_snapshot(env, published.get(), destination_path, &published_snapshot) ||
      published_snapshot.dev != staging_snapshot.dev || published_snapshot.ino != staging_snapshot.ino ||
      !flush_windows_handle(env, destination_parent.get(), destination_path, true))
    return nullptr;
  return windows_directory_identity_value(env, destination_path, published_snapshot);
}

napi_value windows_create_owner_only_scratch_directory(napi_env env, napi_callback_info info) {
  napi_value args[4];
  size_t count = 4;
  napi_get_cb_info(env, info, &count, args, nullptr, nullptr);
  std::string parent_path;
  std::string leaf_text;
  std::wstring leaf;
  if (count != 4 || !string_argument(env, args[0], &parent_path) || !string_argument(env, args[3], &leaf_text) ||
      !windows_leaf_name(env, leaf_text, &leaf))
    return nullptr;
  WindowsHandle parent;
  if (!open_windows_directory(env, parent_path, false, &parent, READ_CONTROL | FILE_WRITE_DATA) ||
      !verify_windows_scratch_directory_dacl(env, parent.get(), parent_path))
    return nullptr;
  WindowsFileSnapshot parent_snapshot{};
  if (!windows_expected_directory(env, parent.get(), parent_path, args[1], args[2], &parent_snapshot))
    return nullptr;
  const std::string path = parent_path + "\\" + leaf_text;
  WindowsHandle directory;
  if (!nt_open(env, nt_create_file(), parent.get(), leaf,
               FILE_LIST_DIRECTORY | FILE_TRAVERSE | FILE_READ_ATTRIBUTES | SYNCHRONIZE | READ_CONTROL | WRITE_DAC,
               kFileCreate, kFileDirectoryFile, path, "CONNECTOR_PATH_CREATE_FAILED", &directory) ||
      !reparse_free(env, directory.get(), path, "CONNECTOR_PATH_CREATE_FAILED") ||
      !seal_windows_scratch_directory_dacl(env, directory.get(), path))
    return nullptr;
  WindowsFileSnapshot snapshot{};
  if (!windows_directory_snapshot(env, directory.get(), path, &snapshot) ||
      !flush_windows_handle(env, parent.get(), parent_path, true))
    return nullptr;
  return windows_directory_identity_value(env, path, snapshot);
}

napi_value windows_describe_owner_only_regular_file(napi_env env, napi_callback_info info) {
  napi_value args[2];
  size_t count = 2;
  napi_get_cb_info(env, info, &count, args, nullptr, nullptr);
  std::string path;
  bool require_single_link = false;
  if (count != 2 || !string_argument(env, args[0], &path) || !bool_argument(env, args[1], &require_single_link))
    return nullptr;
  WindowsHandle file;
  if (!open_windows_owner_only_path(env, path, false, FILE_READ_DATA | READ_CONTROL, &file) ||
      !verify_windows_owner_only_dacl(env, file.get(), path))
    return nullptr;
  WindowsFileSnapshot snapshot{};
  if (!windows_snapshot(env, file.get(), path, &snapshot))
    return nullptr;
  if (require_single_link && snapshot.links != 1) {
    throw_error(env, "CONNECTOR_PATH_OWNER_ONLY_INVALID", "regular file has an unexpected hard link: " + path);
    return nullptr;
  }
  return windows_regular_file_identity_value(env, path, snapshot);
}

napi_value windows_create_owner_only_regular_file(napi_env env, napi_callback_info info) {
  napi_value args[4];
  size_t count = 4;
  napi_get_cb_info(env, info, &count, args, nullptr, nullptr);
  std::string parent_path;
  std::string leaf_text;
  std::wstring leaf;
  if (count != 4 || !string_argument(env, args[0], &parent_path) || !string_argument(env, args[3], &leaf_text) ||
      !windows_leaf_name(env, leaf_text, &leaf))
    return nullptr;
  WindowsHandle parent;
  if (!open_windows_directory(env, parent_path, false, &parent, 0))
    return nullptr;
  WindowsFileSnapshot parent_snapshot{};
  if (!windows_expected_directory(env, parent.get(), parent_path, args[1], args[2], &parent_snapshot))
    return nullptr;
  const std::string path = parent_path + "\\" + leaf_text;
  WindowsHandle file;
  if (!nt_open(env, nt_create_file(), parent.get(), leaf,
               FILE_READ_DATA | FILE_WRITE_DATA | FILE_READ_ATTRIBUTES | SYNCHRONIZE | READ_CONTROL | WRITE_DAC,
               kFileCreate, kFileNonDirectoryFile, path, "CONNECTOR_PATH_CREATE_FAILED", &file) ||
      !reparse_free(env, file.get(), path, "CONNECTOR_PATH_CREATE_FAILED") ||
      !seal_windows_owner_only_dacl(env, file.get(), path))
    return nullptr;
  napi_value result;
  if (!windows_native_descriptor(env, &file, path, &result))
    return nullptr;
  return result;
}

napi_value windows_create_owner_only_scratch_regular_file(napi_env env, napi_callback_info info) {
  napi_value args[4];
  size_t count = 4;
  napi_get_cb_info(env, info, &count, args, nullptr, nullptr);
  std::string parent_path;
  std::string leaf_text;
  std::wstring leaf;
  if (count != 4 || !string_argument(env, args[0], &parent_path) || !string_argument(env, args[3], &leaf_text) ||
      !windows_leaf_name(env, leaf_text, &leaf))
    return nullptr;
  WindowsHandle parent;
  if (!open_windows_directory(env, parent_path, false, &parent, READ_CONTROL) ||
      !verify_windows_scratch_directory_dacl(env, parent.get(), parent_path))
    return nullptr;
  WindowsFileSnapshot parent_snapshot{};
  if (!windows_expected_directory(env, parent.get(), parent_path, args[1], args[2], &parent_snapshot))
    return nullptr;
  const std::string path = parent_path + "\\" + leaf_text;
  WindowsHandle file;
  if (!nt_open(env, nt_create_file(), parent.get(), leaf,
               FILE_READ_DATA | FILE_WRITE_DATA | FILE_READ_ATTRIBUTES | SYNCHRONIZE | READ_CONTROL | WRITE_DAC,
               kFileCreate, kFileNonDirectoryFile, path, "CONNECTOR_PATH_CREATE_FAILED", &file) ||
      !reparse_free(env, file.get(), path, "CONNECTOR_PATH_CREATE_FAILED") ||
      !verify_windows_inherited_scratch_file_dacl(env, file.get(), path) ||
      !seal_windows_owner_only_dacl(env, file.get(), path))
    return nullptr;
  napi_value result;
  if (!windows_native_descriptor(env, &file, path, &result))
    return nullptr;
  return result;
}

bool windows_dacl_is_protected(napi_env env, HANDLE file, const std::string& path, bool* output) {
  PSECURITY_DESCRIPTOR descriptor = nullptr;
  const DWORD result =
      GetSecurityInfo(file, SE_FILE_OBJECT, DACL_SECURITY_INFORMATION, nullptr, nullptr, nullptr, nullptr, &descriptor);
  if (result != ERROR_SUCCESS) {
    throw_windows_error(env, "WINDOWS_OWNER_ONLY_DACL_INVALID", path, result);
    return false;
  }
  SECURITY_DESCRIPTOR_CONTROL control = 0;
  DWORD revision = 0;
  const bool described = GetSecurityDescriptorControl(descriptor, &control, &revision) != FALSE;
  if (descriptor != nullptr)
    LocalFree(descriptor);
  if (!described) {
    throw_windows_error(env, "WINDOWS_OWNER_ONLY_DACL_INVALID", path, GetLastError());
    return false;
  }
  *output = (control & SE_DACL_PROTECTED) != 0;
  return true;
}

napi_value windows_stabilize_owner_only_scratch_regular_file(napi_env env, napi_callback_info info) {
  napi_value args[2];
  size_t count = 2;
  napi_get_cb_info(env, info, &count, args, nullptr, nullptr);
  std::string path;
  bool require_single_link = false;
  if (count != 2 || !string_argument(env, args[0], &path) || !bool_argument(env, args[1], &require_single_link))
    return nullptr;
  WindowsHandle file;
  if (!open_windows_owner_only_path(env, path, false, FILE_READ_ATTRIBUTES | READ_CONTROL | WRITE_DAC, &file))
    return nullptr;
  bool protected_dacl = false;
  if (!windows_dacl_is_protected(env, file.get(), path, &protected_dacl))
    return nullptr;
  if (protected_dacl) {
    if (!verify_windows_owner_only_dacl(env, file.get(), path))
      return nullptr;
  } else if (!verify_windows_inherited_scratch_file_dacl(env, file.get(), path) ||
             !seal_windows_owner_only_dacl(env, file.get(), path))
    return nullptr;
  WindowsFileSnapshot snapshot{};
  if (!windows_snapshot(env, file.get(), path, &snapshot))
    return nullptr;
  if (require_single_link && snapshot.links != 1) {
    throw_error(env, "CONNECTOR_PATH_OWNER_ONLY_INVALID", "regular file has an unexpected hard link: " + path);
    return nullptr;
  }
  return windows_regular_file_identity_value(env, path, snapshot);
}

napi_value windows_open_owner_only_regular_file(napi_env env, napi_callback_info info) {
  napi_value args[7];
  size_t count = 7;
  napi_get_cb_info(env, info, &count, args, nullptr, nullptr);
  std::string path;
  bool require_single_link = false;
  if (count != 7 || !string_argument(env, args[0], &path) || !bool_argument(env, args[6], &require_single_link))
    return nullptr;
  WindowsHandle file;
  if (!open_windows_owner_only_path(env, path, false, FILE_READ_DATA | READ_CONTROL, &file,
                                    FILE_SHARE_READ | FILE_SHARE_DELETE) ||
      !verify_windows_owner_only_dacl(env, file.get(), path))
    return nullptr;
  WindowsFileSnapshot snapshot{};
  if (!windows_snapshot(env, file.get(), path, &snapshot) ||
      !expected_windows_regular_identity(env, snapshot, args[1], args[2], args[3], args[4], args[5], path))
    return nullptr;
  if (require_single_link && snapshot.links != 1) {
    throw_error(env, "CONNECTOR_PATH_OWNER_ONLY_INVALID", "regular file has an unexpected hard link: " + path);
    return nullptr;
  }
  napi_value result;
  if (!windows_native_descriptor(env, &file, path, &result))
    return nullptr;
  return result;
}

napi_value windows_remove_owner_only_regular_file(napi_env env, napi_callback_info info) {
  napi_value args[6];
  size_t count = 6;
  napi_get_cb_info(env, info, &count, args, nullptr, nullptr);
  std::string path;
  if (count != 6 || !string_argument(env, args[0], &path))
    return nullptr;
  WindowsHandle parent;
  std::wstring leaf;
  if (!open_windows_parent(env, path, &parent, &leaf, FILE_WRITE_DATA))
    return nullptr;
  {
    WindowsHandle file;
    if (!nt_open(env, nt_create_file(), parent.get(), leaf, DELETE | FILE_READ_ATTRIBUTES | READ_CONTROL | SYNCHRONIZE,
                 kFileOpen, kFileNonDirectoryFile, path, "CONNECTOR_PATH_NOT_REGULAR_FILE", &file) ||
        !reparse_free(env, file.get(), path, "CONNECTOR_PATH_NOT_REGULAR_FILE") ||
        !verify_windows_owner_only_dacl(env, file.get(), path))
      return nullptr;
    WindowsFileSnapshot snapshot{};
    if (!windows_snapshot(env, file.get(), path, &snapshot) ||
        !expected_windows_regular_identity(env, snapshot, args[1], args[2], args[3], args[4], args[5], path))
      return nullptr;
    FILE_DISPOSITION_INFO disposition{TRUE};
    if (!SetFileInformationByHandle(file.get(), FileDispositionInfo, &disposition, sizeof(disposition))) {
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

napi_value windows_remove_owner_only_artifact_regular_file(napi_env env, napi_callback_info info) {
  napi_value args[7];
  size_t count = 7;
  napi_get_cb_info(env, info, &count, args, nullptr, nullptr);
  std::string path;
  bool executable = false;
  if (count != 7 || !string_argument(env, args[0], &path) || !bool_argument(env, args[6], &executable))
    return nullptr;
  (void)executable;
  WindowsHandle parent;
  std::wstring leaf;
  if (!open_windows_parent(env, path, &parent, &leaf, FILE_WRITE_DATA))
    return nullptr;
  {
    WindowsHandle file;
    if (!nt_open(env, nt_create_file(), parent.get(), leaf, DELETE | FILE_READ_ATTRIBUTES | READ_CONTROL | SYNCHRONIZE,
                 kFileOpen, kFileNonDirectoryFile, path, "CONNECTOR_PATH_NOT_REGULAR_FILE", &file) ||
        !reparse_free(env, file.get(), path, "CONNECTOR_PATH_NOT_REGULAR_FILE") ||
        !verify_windows_owner_only_dacl(env, file.get(), path))
      return nullptr;
    WindowsFileSnapshot snapshot{};
    if (!windows_snapshot(env, file.get(), path, &snapshot) || snapshot.links != 1 ||
        !expected_windows_regular_identity(env, snapshot, args[1], args[2], args[3], args[4], args[5], path)) {
      if (snapshot.links != 1) {
        throw_error(env, "CONNECTOR_PATH_OWNER_ONLY_INVALID", "artifact file has an unexpected hard link: " + path);
      }
      return nullptr;
    }
    FILE_DISPOSITION_INFO disposition{TRUE};
    if (!SetFileInformationByHandle(file.get(), FileDispositionInfo, &disposition, sizeof(disposition))) {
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

bool windows_leaf_is_absent(napi_env env, HANDLE parent, const std::wstring& leaf, const std::string& path,
                            bool* output) {
  const NtCreateFileFunction create_file = nt_create_file();
  if (create_file == nullptr) {
    throw_error(env, "CONNECTOR_PATH_PLATFORM_UNAVAILABLE", "NtCreateFile is unavailable");
    return false;
  }
  if (leaf.size() * sizeof(wchar_t) > USHRT_MAX) {
    throw_error(env, "CONNECTOR_PATH_INVALID", "path is too long");
    return false;
  }
  UNICODE_STRING object_name{};
  object_name.Buffer = const_cast<PWSTR>(leaf.data());
  object_name.Length = static_cast<USHORT>(leaf.size() * sizeof(wchar_t));
  object_name.MaximumLength = object_name.Length;
  OBJECT_ATTRIBUTES attributes{};
  attributes.Length = sizeof(attributes);
  attributes.RootDirectory = parent;
  attributes.ObjectName = &object_name;
  attributes.Attributes = OBJ_CASE_INSENSITIVE;
  IO_STATUS_BLOCK status_block{};
  HANDLE raw = INVALID_HANDLE_VALUE;
  const NTSTATUS status = create_file(&raw, FILE_READ_ATTRIBUTES | SYNCHRONIZE, &attributes, &status_block, nullptr,
                                      FILE_ATTRIBUTE_NORMAL, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
                                      kFileOpen, kFileOpenReparsePoint | kFileSynchronousIoNonAlert, nullptr, 0);
  if (status < 0 || raw == INVALID_HANDLE_VALUE) {
    const DWORD error = nt_status_to_windows_error(status);
    if (error == ERROR_FILE_NOT_FOUND || error == ERROR_PATH_NOT_FOUND) {
      *output = true;
      return true;
    }
    throw_windows_error(env, "CONNECTOR_PATH_NOT_REGULAR_FILE", path, error);
    return false;
  }
  WindowsHandle file(raw);
  *output = false;
  return true;
}

napi_value windows_owner_only_leaf_is_absent(napi_env env, napi_callback_info info) {
  napi_value args[3];
  size_t count = 3;
  napi_get_cb_info(env, info, &count, args, nullptr, nullptr);
  std::string path;
  if (count != 3 || !string_argument(env, args[0], &path))
    return nullptr;
  WindowsHandle parent;
  std::wstring leaf;
  if (!open_windows_parent(env, path, &parent, &leaf))
    return nullptr;
  WindowsFileSnapshot parent_snapshot{};
  if (!windows_expected_directory(env, parent.get(), path, args[1], args[2], &parent_snapshot))
    return nullptr;
  bool absent = false;
  if (!windows_leaf_is_absent(env, parent.get(), leaf, path, &absent))
    return nullptr;
  napi_value result;
  napi_get_boolean(env, absent, &result);
  return result;
}

napi_value windows_publish_owner_only_regular_file(napi_env env, napi_callback_info info) {
  napi_value args[9];
  size_t count = 9;
  napi_get_cb_info(env, info, &count, args, nullptr, nullptr);
  std::string staging_path;
  std::string destination_path;
  if (count != 9 || !string_argument(env, args[0], &staging_path) || !string_argument(env, args[1], &destination_path))
    return nullptr;
  WindowsHandle staging_parent;
  WindowsHandle destination_parent;
  std::wstring staging_leaf;
  std::wstring destination_leaf;
  if (!open_windows_parent(env, staging_path, &staging_parent, &staging_leaf) ||
      !open_windows_parent(env, destination_path, &destination_parent, &destination_leaf, FILE_WRITE_DATA))
    return nullptr;
  WindowsFileSnapshot staging_parent_snapshot{};
  WindowsFileSnapshot destination_parent_snapshot{};
  if (!windows_directory_snapshot(env, staging_parent.get(), staging_path, &staging_parent_snapshot) ||
      !windows_expected_directory(env, destination_parent.get(), destination_path, args[7], args[8],
                                  &destination_parent_snapshot) ||
      staging_parent_snapshot.dev != destination_parent_snapshot.dev ||
      staging_parent_snapshot.ino != destination_parent_snapshot.ino) {
    throw_error(env, "CONNECTOR_PATH_CHANGED", "staging and destination do not share one held parent");
    return nullptr;
  }
  WindowsHandle staging;
  if (!nt_open(env, nt_create_file(), staging_parent.get(), staging_leaf,
               FILE_READ_DATA | FILE_WRITE_DATA | FILE_READ_ATTRIBUTES | FILE_WRITE_ATTRIBUTES | SYNCHRONIZE |
                   READ_CONTROL,
               kFileOpen, kFileNonDirectoryFile, staging_path, "CONNECTOR_PATH_NOT_REGULAR_FILE", &staging) ||
      !reparse_free(env, staging.get(), staging_path, "CONNECTOR_PATH_NOT_REGULAR_FILE") ||
      !verify_windows_owner_only_dacl(env, staging.get(), staging_path))
    return nullptr;
  WindowsFileSnapshot staging_snapshot{};
  if (!windows_snapshot(env, staging.get(), staging_path, &staging_snapshot) || staging_snapshot.links != 1 ||
      !expected_windows_regular_identity(env, staging_snapshot, args[2], args[3], args[4], args[5], args[6],
                                         staging_path))
    return nullptr;
  bool absent = false;
  if (!windows_leaf_is_absent(env, destination_parent.get(), destination_leaf, destination_path, &absent))
    return nullptr;
  if (!absent) {
    throw_error(env, "CONNECTOR_PATH_DESTINATION_EXISTS", "destination leaf already exists: " + destination_path);
    return nullptr;
  }
  if (!nt_set_relative_name(env, staging.get(), destination_parent.get(), destination_leaf, false,
                            kNtFileLinkInformation, destination_path, "CONNECTOR_PATH_PUBLISH_FAILED")) {
    return nullptr;
  }
  WindowsHandle published;
  if (!nt_open(env, nt_create_file(), destination_parent.get(), destination_leaf,
               FILE_READ_DATA | FILE_READ_ATTRIBUTES | SYNCHRONIZE | READ_CONTROL, kFileOpen, kFileNonDirectoryFile,
               destination_path, "CONNECTOR_PATH_PUBLISH_FAILED", &published) ||
      !reparse_free(env, published.get(), destination_path, "CONNECTOR_PATH_PUBLISH_FAILED") ||
      !verify_windows_owner_only_dacl(env, published.get(), destination_path))
    return nullptr;
  WindowsFileSnapshot published_snapshot{};
  if (!windows_snapshot(env, published.get(), destination_path, &published_snapshot) ||
      published_snapshot.dev != staging_snapshot.dev || published_snapshot.ino != staging_snapshot.ino ||
      !flush_windows_handle(env, staging.get(), staging_path, false) ||
      !flush_windows_handle(env, destination_parent.get(), destination_path, true))
    return nullptr;
  return windows_regular_file_identity_value(env, destination_path, published_snapshot);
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

napi_value windows_remove_owner_only_directory_profile(napi_env env, napi_callback_info info, bool scratch) {
  napi_value args[5];
  size_t count = 5;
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
        !(scratch ? verify_windows_scratch_directory_dacl(env, directory.get(), path)
                  : verify_windows_owner_only_dacl(env, directory.get(), path)))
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
  return windows_remove_owner_only_directory_profile(env, info, false);
}

napi_value windows_remove_owner_only_scratch_directory(napi_env env, napi_callback_info info) {
  return windows_remove_owner_only_directory_profile(env, info, true);
}

} // namespace sapilume::secure_files

#endif
