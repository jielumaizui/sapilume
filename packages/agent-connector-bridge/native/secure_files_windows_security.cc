#include "secure_files_windows_internal.h"

#ifdef _WIN32

namespace sapilume::secure_files {

std::atomic<uint64_t> windows_temporary_file_nonce{0};

void throw_windows_error(napi_env env, const char* code, const std::string& path, DWORD error) {
  if (error == ERROR_FILE_NOT_FOUND || error == ERROR_PATH_NOT_FOUND) {
    throw_error(env, "ENOENT", "ENOENT: " + path);
    return;
  }
  throw_error(env, code, std::string(code) + ": " + path + " (Windows error " + std::to_string(error) + ")");
}

bool utf8_to_wide(napi_env env, const std::string& input, std::wstring* output) {
  const int length =
      MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, input.data(), static_cast<int>(input.size()), nullptr, 0);
  if (length <= 0) {
    throw_error(env, "CONNECTOR_PATH_INVALID", "path must be valid UTF-8");
    return false;
  }
  output->resize(static_cast<size_t>(length));
  if (MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, input.data(), static_cast<int>(input.size()), output->data(),
                          length) != length) {
    throw_error(env, "CONNECTOR_PATH_INVALID", "path must be valid UTF-8");
    return false;
  }
  return true;
}

bool windows_leaf_name(napi_env env, const std::string& leaf, std::wstring* output);

bool windows_segments(napi_env env, const std::string& path, std::wstring* root, std::vector<std::wstring>* output) {
  std::wstring wide;
  if (!utf8_to_wide(env, path, &wide))
    return false;
  if (wide.size() < 3 || !iswalpha(wide[0]) || wide[1] != L':' || (wide[2] != L'\\' && wide[2] != L'/')) {
    throw_error(env, "CONNECTOR_PATH_NOT_DIRECTORY", "path must be absolute on a local Windows volume");
    return false;
  }
  *root = L"\\??\\";
  root->push_back(wide[0]);
  root->append(L":\\");
  size_t start = 3;
  while (start <= wide.size()) {
    const size_t end = wide.find_first_of(L"\\\\/", start);
    const std::wstring segment = wide.substr(start, end == std::wstring::npos ? std::wstring::npos : end - start);
    if (!segment.empty()) {
      if (segment == L"." || segment == L"..") {
        throw_error(env, "CONNECTOR_PATH_INVALID", "path must be normalized");
        return false;
      }
      output->push_back(segment);
    }
    if (end == std::wstring::npos)
      break;
    start = end + 1;
  }
  return true;
}

NtCreateFileFunction nt_create_file() {
  const HMODULE module = GetModuleHandleW(L"ntdll.dll");
  return module == nullptr ? nullptr : reinterpret_cast<NtCreateFileFunction>(GetProcAddress(module, "NtCreateFile"));
}

NtSetInformationFileFunction nt_set_information_file() {
  const HMODULE module = GetModuleHandleW(L"ntdll.dll");
  return module == nullptr
             ? nullptr
             : reinterpret_cast<NtSetInformationFileFunction>(GetProcAddress(module, "NtSetInformationFile"));
}

DWORD nt_status_to_windows_error(NTSTATUS status) {
  const HMODULE module = GetModuleHandleW(L"ntdll.dll");
  const auto convert =
      module == nullptr
          ? nullptr
          : reinterpret_cast<RtlNtStatusToDosErrorFunction>(GetProcAddress(module, "RtlNtStatusToDosError"));
  return convert == nullptr ? ERROR_GEN_FAILURE : convert(status);
}

bool nt_set_relative_name(napi_env env, HANDLE file, HANDLE parent, const std::wstring& leaf, bool replace_if_exists,
                          ULONG information_class, const std::string& path, const char* code) {
  if (leaf.empty() || leaf.size() > (ULONG_MAX / sizeof(wchar_t))) {
    throw_error(env, "CONNECTOR_PATH_INVALID", "relative Windows name is invalid");
    return false;
  }
  const NtSetInformationFileFunction set_information = nt_set_information_file();
  if (set_information == nullptr) {
    throw_error(env, "CONNECTOR_PATH_PLATFORM_UNAVAILABLE", "NtSetInformationFile is unavailable");
    return false;
  }
  const ULONG name_bytes = static_cast<ULONG>(leaf.size() * sizeof(wchar_t));
  const size_t information_bytes = offsetof(NtRelativeNameInformation, file_name) + name_bytes;
  if (information_bytes > ULONG_MAX) {
    throw_error(env, "CONNECTOR_PATH_INVALID", "relative Windows name is too long");
    return false;
  }
  std::vector<BYTE> bytes(information_bytes, 0);
  auto* information = reinterpret_cast<NtRelativeNameInformation*>(bytes.data());
  information->replace_if_exists = replace_if_exists ? TRUE : FALSE;
  information->root_directory = parent;
  information->file_name_length = name_bytes;
  std::memcpy(information->file_name, leaf.data(), name_bytes);
  IO_STATUS_BLOCK status_block{};
  const NTSTATUS status =
      set_information(file, &status_block, information, static_cast<ULONG>(bytes.size()), information_class);
  if (status < 0) {
    throw_windows_error(env, code, path, nt_status_to_windows_error(status));
    return false;
  }
  return true;
}

bool reparse_free(napi_env env, HANDLE handle, const std::string& path, const char* code) {
  FILE_ATTRIBUTE_TAG_INFO attributes{};
  if (!GetFileInformationByHandleEx(handle, FileAttributeTagInfo, &attributes, sizeof(attributes))) {
    throw_windows_error(env, code, path, GetLastError());
    return false;
  }
  if ((attributes.FileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) != 0) {
    throw_error(env, code, std::string(code) + ": " + path);
    return false;
  }
  return true;
}

bool nt_open(napi_env env, NtCreateFileFunction create_file, HANDLE root, const std::wstring& name, ACCESS_MASK access,
             ULONG disposition, ULONG options, const std::string& display_path, const char* code, WindowsHandle* output,
             ULONG_PTR* creation_information) {
  if (create_file == nullptr) {
    throw_error(env, "CONNECTOR_PATH_PLATFORM_UNAVAILABLE", "NtCreateFile is unavailable");
    return false;
  }
  if (name.size() * sizeof(wchar_t) > USHRT_MAX) {
    throw_error(env, "CONNECTOR_PATH_INVALID", "path is too long");
    return false;
  }
  UNICODE_STRING object_name{};
  object_name.Buffer = const_cast<PWSTR>(name.data());
  object_name.Length = static_cast<USHORT>(name.size() * sizeof(wchar_t));
  object_name.MaximumLength = object_name.Length;
  OBJECT_ATTRIBUTES attributes{};
  attributes.Length = sizeof(attributes);
  attributes.RootDirectory = root;
  attributes.ObjectName = &object_name;
  attributes.Attributes = OBJ_CASE_INSENSITIVE;
  IO_STATUS_BLOCK status_block{};
  HANDLE handle = INVALID_HANDLE_VALUE;
  const NTSTATUS status = create_file(&handle, access, &attributes, &status_block, nullptr, FILE_ATTRIBUTE_NORMAL,
                                      FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, disposition,
                                      options | kFileOpenReparsePoint | kFileSynchronousIoNonAlert, nullptr, 0);
  if (status < 0 || handle == INVALID_HANDLE_VALUE) {
    throw_windows_error(env, code, display_path, nt_status_to_windows_error(status));
    return false;
  }
  *output = WindowsHandle(handle);
  if (creation_information != nullptr)
    *creation_information = status_block.Information;
  return true;
}

bool windows_regular_or_missing_at(napi_env env, HANDLE parent, const std::wstring& leaf, const std::string& path) {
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
  HANDLE handle = INVALID_HANDLE_VALUE;
  const NTSTATUS status =
      create_file(&handle, FILE_READ_ATTRIBUTES | SYNCHRONIZE, &attributes, &status_block, nullptr,
                  FILE_ATTRIBUTE_NORMAL, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, kFileOpen,
                  kFileNonDirectoryFile | kFileOpenReparsePoint | kFileSynchronousIoNonAlert, nullptr, 0);
  if (status < 0 || handle == INVALID_HANDLE_VALUE) {
    const DWORD error = nt_status_to_windows_error(status);
    if (error == ERROR_FILE_NOT_FOUND || error == ERROR_PATH_NOT_FOUND)
      return true;
    throw_windows_error(env, "CONNECTOR_PATH_NOT_REGULAR_FILE", path, error);
    return false;
  }
  WindowsHandle file(handle);
  return reparse_free(env, file.get(), path, "CONNECTOR_PATH_NOT_REGULAR_FILE");
}

bool open_windows_directory(napi_env env, const std::string& path, bool create, WindowsHandle* output,
                            ACCESS_MASK extra_access) {
  std::wstring root_name;
  std::vector<std::wstring> segments;
  if (!windows_segments(env, path, &root_name, &segments))
    return false;
  const NtCreateFileFunction create_file = nt_create_file();
  WindowsHandle current;
  if (!nt_open(env, create_file, nullptr, root_name,
               FILE_LIST_DIRECTORY | FILE_TRAVERSE | FILE_READ_ATTRIBUTES | SYNCHRONIZE | extra_access, kFileOpen,
               kFileDirectoryFile, path, "CONNECTOR_PATH_NOT_DIRECTORY", &current) ||
      !reparse_free(env, current.get(), path, "CONNECTOR_PATH_NOT_DIRECTORY"))
    return false;
  for (const std::wstring& segment : segments) {
    WindowsHandle next;
    const ACCESS_MASK access = FILE_LIST_DIRECTORY | FILE_TRAVERSE | FILE_READ_ATTRIBUTES | SYNCHRONIZE | extra_access |
                               (create ? FILE_ADD_SUBDIRECTORY : 0);
    if (!nt_open(env, create_file, current.get(), segment, access, create ? kFileOpenIf : kFileOpen, kFileDirectoryFile,
                 path, "CONNECTOR_PATH_NOT_DIRECTORY", &next) ||
        !reparse_free(env, next.get(), path, "CONNECTOR_PATH_NOT_DIRECTORY"))
      return false;
    current = std::move(next);
  }
  *output = std::move(current);
  return true;
}

bool open_windows_parent(napi_env env, const std::string& path, WindowsHandle* parent, std::wstring* leaf) {
  std::wstring root_name;
  std::vector<std::wstring> segments;
  if (!windows_segments(env, path, &root_name, &segments))
    return false;
  if (segments.empty()) {
    throw_error(env, "CONNECTOR_PATH_INVALID", "path must name a file beneath an absolute directory");
    return false;
  }
  *leaf = segments.back();
  const size_t separator = path.find_last_of("\\\\/");
  std::wstring checked_leaf;
  if (separator == std::string::npos || !windows_leaf_name(env, path.substr(separator + 1), &checked_leaf) ||
      checked_leaf != *leaf)
    return false;
  segments.pop_back();
  const NtCreateFileFunction create_file = nt_create_file();
  WindowsHandle current;
  if (!nt_open(env, create_file, nullptr, root_name,
               FILE_LIST_DIRECTORY | FILE_TRAVERSE | FILE_READ_ATTRIBUTES | SYNCHRONIZE, kFileOpen, kFileDirectoryFile,
               path, "CONNECTOR_PATH_NOT_DIRECTORY", &current) ||
      !reparse_free(env, current.get(), path, "CONNECTOR_PATH_NOT_DIRECTORY"))
    return false;
  for (const std::wstring& segment : segments) {
    WindowsHandle next;
    if (!nt_open(env, create_file, current.get(), segment,
                 FILE_LIST_DIRECTORY | FILE_TRAVERSE | FILE_READ_ATTRIBUTES | SYNCHRONIZE, kFileOpen,
                 kFileDirectoryFile, path, "CONNECTOR_PATH_NOT_DIRECTORY", &next) ||
        !reparse_free(env, next.get(), path, "CONNECTOR_PATH_NOT_DIRECTORY"))
      return false;
    current = std::move(next);
  }
  *parent = std::move(current);
  return true;
}

bool windows_snapshot(napi_env env, HANDLE file, const std::string& path, WindowsFileSnapshot* output) {
  BY_HANDLE_FILE_INFORMATION information{};
  if (!GetFileInformationByHandle(file, &information)) {
    throw_windows_error(env, "CONNECTOR_PATH_NOT_REGULAR_FILE", path, GetLastError());
    return false;
  }
  if ((information.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) != 0) {
    throw_error(env, "CONNECTOR_PATH_NOT_REGULAR_FILE", "CONNECTOR_PATH_NOT_REGULAR_FILE: " + path);
    return false;
  }
  ULARGE_INTEGER size{};
  size.HighPart = information.nFileSizeHigh;
  size.LowPart = information.nFileSizeLow;
  ULARGE_INTEGER index{};
  index.HighPart = information.nFileIndexHigh;
  index.LowPart = information.nFileIndexLow;
  ULARGE_INTEGER write_time{};
  write_time.HighPart = information.ftLastWriteTime.dwHighDateTime;
  write_time.LowPart = information.ftLastWriteTime.dwLowDateTime;
  constexpr uint64_t kWindowsToUnixEpochHundredNanoseconds = 116444736000000000ULL;
  output->dev = information.dwVolumeSerialNumber;
  output->ino = index.QuadPart;
  output->size = size.QuadPart;
  output->mtime_ms = write_time.QuadPart < kWindowsToUnixEpochHundredNanoseconds
                         ? 0
                         : (write_time.QuadPart - kWindowsToUnixEpochHundredNanoseconds) / 10000;
  output->mtime_ns = write_time.QuadPart < kWindowsToUnixEpochHundredNanoseconds
                         ? 0
                         : (write_time.QuadPart - kWindowsToUnixEpochHundredNanoseconds) * 100;
  output->links = information.nNumberOfLinks;
  return true;
}

bool bool_argument(napi_env env, napi_value value, bool* output) {
  if (napi_get_value_bool(env, value, output) != napi_ok) {
    throw_error(env, "CONNECTOR_PATH_INVALID", "expected a path kind");
    return false;
  }
  return true;
}

bool bigint_argument(napi_env env, napi_value value, uint64_t* output) {
  bool lossless = false;
  if (napi_get_value_bigint_uint64(env, value, output, &lossless) != napi_ok || !lossless) {
    throw_error(env, "CONNECTOR_PATH_INVALID", "expected an unsigned path identity field");
    return false;
  }
  return true;
}

bool windows_directory_snapshot(napi_env env, HANDLE directory, const std::string& path, WindowsFileSnapshot* output) {
  FILE_ATTRIBUTE_TAG_INFO attributes{};
  if (!GetFileInformationByHandleEx(directory, FileAttributeTagInfo, &attributes, sizeof(attributes))) {
    throw_windows_error(env, "CONNECTOR_PATH_NOT_DIRECTORY", path, GetLastError());
    return false;
  }
  if ((attributes.FileAttributes & FILE_ATTRIBUTE_DIRECTORY) == 0 ||
      (attributes.FileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) != 0) {
    throw_error(env, "CONNECTOR_PATH_NOT_DIRECTORY", "CONNECTOR_PATH_NOT_DIRECTORY: " + path);
    return false;
  }
  return windows_snapshot(env, directory, path, output);
}

napi_value windows_directory_identity_value(napi_env env, const std::string& path,
                                            const WindowsFileSnapshot& snapshot) {
  napi_value result;
  napi_create_object(env, &result);
  napi_value value;
  napi_create_string_utf8(env, path.data(), path.size(), &value);
  napi_set_named_property(env, result, "path", value);
  napi_create_bigint_uint64(env, snapshot.dev, &value);
  napi_set_named_property(env, result, "dev", value);
  napi_create_bigint_uint64(env, snapshot.ino, &value);
  napi_set_named_property(env, result, "ino", value);
  return result;
}

napi_value windows_regular_file_identity_value(napi_env env, const std::string& path,
                                               const WindowsFileSnapshot& snapshot) {
  napi_value result = windows_directory_identity_value(env, path, snapshot);
  napi_value value;
  napi_create_double(env, static_cast<double>(snapshot.size), &value);
  napi_set_named_property(env, result, "size", value);
  napi_create_bigint_uint64(env, snapshot.mtime_ns, &value);
  napi_set_named_property(env, result, "mtimeNs", value);
  return result;
}

bool expected_windows_regular_identity(napi_env env, const WindowsFileSnapshot& snapshot, napi_value dev,
                                       napi_value ino, napi_value size, napi_value mtime, const std::string& path) {
  uint64_t expected_dev = 0;
  uint64_t expected_ino = 0;
  uint64_t expected_mtime = 0;
  double expected_size = 0;
  if (!bigint_argument(env, dev, &expected_dev) || !bigint_argument(env, ino, &expected_ino) ||
      napi_get_value_double(env, size, &expected_size) != napi_ok || !bigint_argument(env, mtime, &expected_mtime) ||
      expected_size < 0 || expected_size > static_cast<double>(INT64_MAX) ||
      std::floor(expected_size) != expected_size) {
    throw_error(env, "CONNECTOR_PATH_INVALID", "invalid regular file identity");
    return false;
  }
  if (snapshot.dev != expected_dev || snapshot.ino != expected_ino ||
      snapshot.size != static_cast<uint64_t>(expected_size) || snapshot.mtime_ns != expected_mtime) {
    throw_error(env, "CONNECTOR_PATH_CHANGED", "CONNECTOR_PATH_CHANGED: " + path);
    return false;
  }
  return true;
}

bool windows_native_descriptor(napi_env env, WindowsHandle* handle, bool writable, const std::string& path,
                               napi_value* output) {
  const HANDLE raw = handle->release();
  const intptr_t descriptor =
      _open_osfhandle(reinterpret_cast<intptr_t>(raw), _O_BINARY | (writable ? _O_RDWR : _O_RDONLY));
  if (descriptor == -1) {
    CloseHandle(raw);
    throw_windows_error(env, "CONNECTOR_PATH_OPEN_FAILED", path, GetLastError());
    return false;
  }
  napi_create_int32(env, static_cast<int32_t>(descriptor), output);
  return true;
}

bool flush_windows_handle(napi_env env, HANDLE handle, const std::string& path, bool directory) {
  if (FlushFileBuffers(handle))
    return true;
  const DWORD error = GetLastError();
  (void)directory;
  throw_windows_error(env, "CONNECTOR_PATH_WRITE_FAILED", path, error);
  return false;
}

bool current_windows_user_sid(napi_env env, const std::string& subject, const char* code, std::vector<BYTE>* output) {
  WindowsHandle token;
  HANDLE raw_token = INVALID_HANDLE_VALUE;
  if (!OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &raw_token)) {
    throw_windows_error(env, code, subject, GetLastError());
    return false;
  }
  token = WindowsHandle(raw_token);
  DWORD bytes = 0;
  GetTokenInformation(token.get(), TokenUser, nullptr, 0, &bytes);
  if (GetLastError() != ERROR_INSUFFICIENT_BUFFER || bytes < sizeof(TOKEN_USER)) {
    throw_windows_error(env, code, subject, GetLastError());
    return false;
  }
  std::vector<BYTE> token_bytes(bytes);
  if (!GetTokenInformation(token.get(), TokenUser, token_bytes.data(), bytes, &bytes)) {
    throw_windows_error(env, code, subject, GetLastError());
    return false;
  }
  const auto* user = reinterpret_cast<const TOKEN_USER*>(token_bytes.data());
  if (!IsValidSid(user->User.Sid)) {
    throw_error(env, code, std::string(code) + ": current Windows user SID is invalid");
    return false;
  }
  output->resize(GetLengthSid(user->User.Sid));
  if (!CopySid(static_cast<DWORD>(output->size()), output->data(), user->User.Sid)) {
    throw_windows_error(env, code, subject, GetLastError());
    return false;
  }
  return true;
}

bool current_windows_default_owner_sid(napi_env env, const std::string& subject, const char* code,
                                       std::vector<BYTE>* output) {
  WindowsHandle token;
  HANDLE raw_token = INVALID_HANDLE_VALUE;
  if (!OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &raw_token)) {
    throw_windows_error(env, code, subject, GetLastError());
    return false;
  }
  token = WindowsHandle(raw_token);
  DWORD bytes = 0;
  GetTokenInformation(token.get(), TokenOwner, nullptr, 0, &bytes);
  if (GetLastError() != ERROR_INSUFFICIENT_BUFFER || bytes < sizeof(TOKEN_OWNER)) {
    throw_windows_error(env, code, subject, GetLastError());
    return false;
  }
  std::vector<BYTE> token_bytes(bytes);
  if (!GetTokenInformation(token.get(), TokenOwner, token_bytes.data(), bytes, &bytes)) {
    throw_windows_error(env, code, subject, GetLastError());
    return false;
  }
  const auto* owner = reinterpret_cast<const TOKEN_OWNER*>(token_bytes.data());
  if (!IsValidSid(owner->Owner)) {
    throw_error(env, code, std::string(code) + ": current Windows default owner SID is invalid");
    return false;
  }
  output->resize(GetLengthSid(owner->Owner));
  if (!CopySid(static_cast<DWORD>(output->size()), output->data(), owner->Owner)) {
    throw_windows_error(env, code, subject, GetLastError());
    return false;
  }
  return true;
}

bool well_known_sid(napi_env env, const std::string& path, WELL_KNOWN_SID_TYPE type, std::vector<BYTE>* output) {
  DWORD bytes = SECURITY_MAX_SID_SIZE;
  output->resize(bytes);
  if (!CreateWellKnownSid(type, nullptr, output->data(), &bytes)) {
    throw_windows_error(env, "WINDOWS_OWNER_ONLY_DACL_UNAVAILABLE", path, GetLastError());
    return false;
  }
  output->resize(bytes);
  return true;
}

bool windows_dacl_ace_flags(napi_env env, HANDLE file, const std::string& path, BYTE* output) {
  FILE_ATTRIBUTE_TAG_INFO attributes{};
  if (!GetFileInformationByHandleEx(file, FileAttributeTagInfo, &attributes, sizeof(attributes))) {
    throw_windows_error(env, "WINDOWS_OWNER_ONLY_DACL_UNAVAILABLE", path, GetLastError());
    return false;
  }
  if ((attributes.FileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) != 0) {
    throw_error(env, "WINDOWS_OWNER_ONLY_DACL_INVALID", "refusing to manage a reparse-point DACL");
    return false;
  }
  *output = (attributes.FileAttributes & FILE_ATTRIBUTE_DIRECTORY) == 0
                ? 0
                : static_cast<BYTE>(OBJECT_INHERIT_ACE | CONTAINER_INHERIT_ACE);
  return true;
}

bool verify_windows_owner_only_dacl(napi_env env, HANDLE file, const std::string& path) {
  std::vector<BYTE> user;
  std::vector<BYTE> system;
  std::vector<BYTE> administrators;
  if (!current_windows_user_sid(env, path, "WINDOWS_OWNER_ONLY_DACL_UNAVAILABLE", &user) ||
      !well_known_sid(env, path, WinLocalSystemSid, &system) ||
      !well_known_sid(env, path, WinBuiltinAdministratorsSid, &administrators))
    return false;
  PSECURITY_DESCRIPTOR descriptor = nullptr;
  PSID owner = nullptr;
  PACL dacl = nullptr;
  const DWORD result = GetSecurityInfo(file, SE_FILE_OBJECT, OWNER_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION,
                                       &owner, nullptr, &dacl, nullptr, &descriptor);
  if (result != ERROR_SUCCESS) {
    throw_windows_error(env, "WINDOWS_OWNER_ONLY_DACL_INVALID", path, result);
    return false;
  }
  const auto release_descriptor = [&descriptor]() {
    if (descriptor != nullptr)
      LocalFree(descriptor);
  };
  SECURITY_DESCRIPTOR_CONTROL control = 0;
  DWORD revision = 0;
  if (owner == nullptr || !EqualSid(owner, user.data()) || dacl == nullptr ||
      !GetSecurityDescriptorControl(descriptor, &control, &revision) || (control & SE_DACL_PROTECTED) == 0) {
    release_descriptor();
    throw_error(env, "WINDOWS_OWNER_ONLY_DACL_INVALID", "path does not have the protected Sapilume DACL");
    return false;
  }
  ACL_SIZE_INFORMATION size{};
  if (!GetAclInformation(dacl, &size, sizeof(size), AclSizeInformation) || size.AceCount != 3) {
    release_descriptor();
    throw_error(env, "WINDOWS_OWNER_ONLY_DACL_INVALID", "path has an unexpected DACL entry count");
    return false;
  }
  bool seen_user = false;
  bool seen_system = false;
  bool seen_administrators = false;
  BYTE expected_ace_flags = 0;
  if (!windows_dacl_ace_flags(env, file, path, &expected_ace_flags)) {
    release_descriptor();
    return false;
  }
  for (DWORD index = 0; index < size.AceCount; index += 1) {
    void* raw = nullptr;
    if (!GetAce(dacl, index, &raw)) {
      release_descriptor();
      throw_windows_error(env, "WINDOWS_OWNER_ONLY_DACL_INVALID", path, GetLastError());
      return false;
    }
    const auto* header = reinterpret_cast<const ACE_HEADER*>(raw);
    if (header->AceType != ACCESS_ALLOWED_ACE_TYPE || header->AceFlags != expected_ace_flags) {
      release_descriptor();
      throw_error(env, "WINDOWS_OWNER_ONLY_DACL_INVALID", "path DACL contains inheritance or a non-allow ACE");
      return false;
    }
    const auto* allowed = reinterpret_cast<const ACCESS_ALLOWED_ACE*>(raw);
    const PSID sid = reinterpret_cast<PSID>(const_cast<DWORD*>(&allowed->SidStart));
    bool* matched = nullptr;
    if (EqualSid(sid, user.data()))
      matched = &seen_user;
    else if (EqualSid(sid, system.data()))
      matched = &seen_system;
    else if (EqualSid(sid, administrators.data()))
      matched = &seen_administrators;
    if (matched == nullptr || *matched || allowed->Mask != FILE_ALL_ACCESS) {
      release_descriptor();
      throw_error(env, "WINDOWS_OWNER_ONLY_DACL_INVALID", "path DACL grants an unexpected principal or access mask");
      return false;
    }
    *matched = true;
  }
  release_descriptor();
  if (!seen_user || !seen_system || !seen_administrators) {
    throw_error(env, "WINDOWS_OWNER_ONLY_DACL_INVALID", "path DACL is missing a required principal");
    return false;
  }
  return true;
}

bool seal_windows_owner_only_dacl(napi_env env, HANDLE file, const std::string& path) {
  std::vector<BYTE> user;
  std::vector<BYTE> system;
  std::vector<BYTE> administrators;
  if (!current_windows_user_sid(env, path, "WINDOWS_OWNER_ONLY_DACL_UNAVAILABLE", &user) ||
      !well_known_sid(env, path, WinLocalSystemSid, &system) ||
      !well_known_sid(env, path, WinBuiltinAdministratorsSid, &administrators))
    return false;
  PSECURITY_DESCRIPTOR descriptor = nullptr;
  PSID owner = nullptr;
  const DWORD owner_result =
      GetSecurityInfo(file, SE_FILE_OBJECT, OWNER_SECURITY_INFORMATION, &owner, nullptr, nullptr, nullptr, &descriptor);
  if (owner_result != ERROR_SUCCESS) {
    throw_windows_error(env, "WINDOWS_OWNER_ONLY_DACL_UNAVAILABLE", path, owner_result);
    return false;
  }
  const bool owned = owner != nullptr && EqualSid(owner, user.data());
  if (descriptor != nullptr)
    LocalFree(descriptor);
  if (!owned) {
    throw_error(env, "WINDOWS_OWNER_ONLY_DACL_INVALID",
                "refusing to seal a path not owned by the current Windows user");
    return false;
  }
  const DWORD acl_bytes = sizeof(ACL) + (sizeof(ACCESS_ALLOWED_ACE) - sizeof(DWORD) + GetLengthSid(user.data())) +
                          (sizeof(ACCESS_ALLOWED_ACE) - sizeof(DWORD) + GetLengthSid(system.data())) +
                          (sizeof(ACCESS_ALLOWED_ACE) - sizeof(DWORD) + GetLengthSid(administrators.data()));
  std::vector<BYTE> bytes(acl_bytes);
  PACL dacl = reinterpret_cast<PACL>(bytes.data());
  BYTE ace_flags = 0;
  if (!windows_dacl_ace_flags(env, file, path, &ace_flags))
    return false;
  if (!InitializeAcl(dacl, acl_bytes, ACL_REVISION) ||
      !AddAccessAllowedAceEx(dacl, ACL_REVISION, ace_flags, FILE_ALL_ACCESS, user.data()) ||
      !AddAccessAllowedAceEx(dacl, ACL_REVISION, ace_flags, FILE_ALL_ACCESS, system.data()) ||
      !AddAccessAllowedAceEx(dacl, ACL_REVISION, ace_flags, FILE_ALL_ACCESS, administrators.data())) {
    throw_windows_error(env, "WINDOWS_OWNER_ONLY_DACL_UNAVAILABLE", path, GetLastError());
    return false;
  }
  const DWORD result =
      SetSecurityInfo(file, SE_FILE_OBJECT, DACL_SECURITY_INFORMATION | PROTECTED_DACL_SECURITY_INFORMATION, nullptr,
                      nullptr, dacl, nullptr);
  if (result != ERROR_SUCCESS) {
    throw_windows_error(env, "WINDOWS_OWNER_ONLY_DACL_UNAVAILABLE", path, result);
    return false;
  }
  return verify_windows_owner_only_dacl(env, file, path);
}

bool current_security_context_owns_windows_path(napi_env env, HANDLE file, const std::string& path,
                                                std::vector<BYTE>* user, std::vector<BYTE>* system,
                                                std::vector<BYTE>* administrators) {
  std::vector<BYTE> default_owner;
  if (!current_windows_user_sid(env, path, "WINDOWS_OWNER_ONLY_DACL_UNAVAILABLE", user) ||
      !current_windows_default_owner_sid(env, path, "WINDOWS_OWNER_ONLY_DACL_UNAVAILABLE", &default_owner) ||
      !well_known_sid(env, path, WinLocalSystemSid, system) ||
      !well_known_sid(env, path, WinBuiltinAdministratorsSid, administrators))
    return false;
  PSECURITY_DESCRIPTOR descriptor = nullptr;
  PSID owner = nullptr;
  const DWORD result =
      GetSecurityInfo(file, SE_FILE_OBJECT, OWNER_SECURITY_INFORMATION, &owner, nullptr, nullptr, nullptr, &descriptor);
  if (result != ERROR_SUCCESS) {
    throw_windows_error(env, "WINDOWS_OWNER_ONLY_DACL_UNAVAILABLE", path, result);
    return false;
  }
  const bool owned = owner != nullptr && (EqualSid(owner, user->data()) || EqualSid(owner, default_owner.data()));
  if (descriptor != nullptr)
    LocalFree(descriptor);
  if (!owned) {
    throw_error(env, "WINDOWS_OWNER_ONLY_DACL_INVALID",
                "refusing to change a path not owned by the current Windows security context");
    return false;
  }
  return true;
}

bool verify_windows_scratch_directory_dacl(napi_env env, HANDLE file, const std::string& path) {
  std::vector<BYTE> user;
  std::vector<BYTE> system;
  std::vector<BYTE> administrators;
  if (!current_security_context_owns_windows_path(env, file, path, &user, &system, &administrators))
    return false;
  PSECURITY_DESCRIPTOR descriptor = nullptr;
  PACL dacl = nullptr;
  const DWORD result =
      GetSecurityInfo(file, SE_FILE_OBJECT, DACL_SECURITY_INFORMATION, nullptr, nullptr, &dacl, nullptr, &descriptor);
  if (result != ERROR_SUCCESS) {
    throw_windows_error(env, "WINDOWS_OWNER_ONLY_DACL_INVALID", path, result);
    return false;
  }
  const auto release_descriptor = [&descriptor]() {
    if (descriptor != nullptr)
      LocalFree(descriptor);
  };
  SECURITY_DESCRIPTOR_CONTROL control = 0;
  DWORD revision = 0;
  if (dacl == nullptr || !GetSecurityDescriptorControl(descriptor, &control, &revision) ||
      (control & SE_DACL_PROTECTED) == 0) {
    release_descriptor();
    throw_error(env, "WINDOWS_OWNER_ONLY_DACL_INVALID", "scratch directory DACL is not protected");
    return false;
  }
  ACL_SIZE_INFORMATION size{};
  if (!GetAclInformation(dacl, &size, sizeof(size), AclSizeInformation) || size.AceCount != 3) {
    release_descriptor();
    throw_error(env, "WINDOWS_OWNER_ONLY_DACL_INVALID", "scratch directory has an unexpected DACL entry count");
    return false;
  }
  bool seen_user = false;
  bool seen_system = false;
  bool seen_administrators = false;
  constexpr BYTE kScratchInheritance = OBJECT_INHERIT_ACE | CONTAINER_INHERIT_ACE;
  for (DWORD index = 0; index < size.AceCount; index += 1) {
    void* raw = nullptr;
    if (!GetAce(dacl, index, &raw)) {
      release_descriptor();
      throw_windows_error(env, "WINDOWS_OWNER_ONLY_DACL_INVALID", path, GetLastError());
      return false;
    }
    const auto* header = reinterpret_cast<const ACE_HEADER*>(raw);
    if (header->AceType != ACCESS_ALLOWED_ACE_TYPE || header->AceFlags != kScratchInheritance) {
      release_descriptor();
      throw_error(env, "WINDOWS_OWNER_ONLY_DACL_INVALID", "scratch directory DACL has an unexpected ACE profile");
      return false;
    }
    const auto* allowed = reinterpret_cast<const ACCESS_ALLOWED_ACE*>(raw);
    const PSID sid = reinterpret_cast<PSID>(const_cast<DWORD*>(&allowed->SidStart));
    bool* matched = nullptr;
    if (EqualSid(sid, user.data()))
      matched = &seen_user;
    else if (EqualSid(sid, system.data()))
      matched = &seen_system;
    else if (EqualSid(sid, administrators.data()))
      matched = &seen_administrators;
    if (matched == nullptr || *matched || allowed->Mask != FILE_ALL_ACCESS) {
      release_descriptor();
      throw_error(env, "WINDOWS_OWNER_ONLY_DACL_INVALID",
                  "scratch directory DACL grants an unexpected principal or access mask");
      return false;
    }
    *matched = true;
  }
  release_descriptor();
  if (!seen_user || !seen_system || !seen_administrators) {
    throw_error(env, "WINDOWS_OWNER_ONLY_DACL_INVALID", "scratch directory DACL is missing a required principal");
    return false;
  }
  return true;
}

bool seal_windows_scratch_directory_dacl(napi_env env, HANDLE file, const std::string& path) {
  std::vector<BYTE> user;
  std::vector<BYTE> system;
  std::vector<BYTE> administrators;
  if (!current_security_context_owns_windows_path(env, file, path, &user, &system, &administrators))
    return false;
  const DWORD acl_bytes = sizeof(ACL) + (sizeof(ACCESS_ALLOWED_ACE) - sizeof(DWORD) + GetLengthSid(user.data())) +
                          (sizeof(ACCESS_ALLOWED_ACE) - sizeof(DWORD) + GetLengthSid(system.data())) +
                          (sizeof(ACCESS_ALLOWED_ACE) - sizeof(DWORD) + GetLengthSid(administrators.data()));
  std::vector<BYTE> bytes(acl_bytes);
  PACL dacl = reinterpret_cast<PACL>(bytes.data());
  constexpr DWORD kScratchInheritance = OBJECT_INHERIT_ACE | CONTAINER_INHERIT_ACE;
  if (!InitializeAcl(dacl, acl_bytes, ACL_REVISION) ||
      !AddAccessAllowedAceEx(dacl, ACL_REVISION, kScratchInheritance, FILE_ALL_ACCESS, user.data()) ||
      !AddAccessAllowedAceEx(dacl, ACL_REVISION, kScratchInheritance, FILE_ALL_ACCESS, system.data()) ||
      !AddAccessAllowedAceEx(dacl, ACL_REVISION, kScratchInheritance, FILE_ALL_ACCESS, administrators.data())) {
    throw_windows_error(env, "WINDOWS_OWNER_ONLY_DACL_UNAVAILABLE", path, GetLastError());
    return false;
  }
  const DWORD result =
      SetSecurityInfo(file, SE_FILE_OBJECT, DACL_SECURITY_INFORMATION | PROTECTED_DACL_SECURITY_INFORMATION, nullptr,
                      nullptr, dacl, nullptr);
  if (result != ERROR_SUCCESS) {
    throw_windows_error(env, "WINDOWS_OWNER_ONLY_DACL_UNAVAILABLE", path, result);
    return false;
  }
  return verify_windows_scratch_directory_dacl(env, file, path);
}

bool verify_windows_inherited_scratch_file_dacl(napi_env env, HANDLE file, const std::string& path) {
  std::vector<BYTE> user;
  std::vector<BYTE> system;
  std::vector<BYTE> administrators;
  if (!current_security_context_owns_windows_path(env, file, path, &user, &system, &administrators))
    return false;
  PSECURITY_DESCRIPTOR descriptor = nullptr;
  PACL dacl = nullptr;
  const DWORD result =
      GetSecurityInfo(file, SE_FILE_OBJECT, DACL_SECURITY_INFORMATION, nullptr, nullptr, &dacl, nullptr, &descriptor);
  if (result != ERROR_SUCCESS) {
    throw_windows_error(env, "WINDOWS_OWNER_ONLY_DACL_INVALID", path, result);
    return false;
  }
  const auto release_descriptor = [&descriptor]() {
    if (descriptor != nullptr)
      LocalFree(descriptor);
  };
  SECURITY_DESCRIPTOR_CONTROL control = 0;
  DWORD revision = 0;
  if (dacl == nullptr || !GetSecurityDescriptorControl(descriptor, &control, &revision) ||
      (control & SE_DACL_PROTECTED) != 0) {
    release_descriptor();
    throw_error(env, "WINDOWS_OWNER_ONLY_DACL_INVALID", "scratch file does not have the inherited DACL profile");
    return false;
  }
  ACL_SIZE_INFORMATION size{};
  if (!GetAclInformation(dacl, &size, sizeof(size), AclSizeInformation) || size.AceCount != 3) {
    release_descriptor();
    throw_error(env, "WINDOWS_OWNER_ONLY_DACL_INVALID", "scratch file has an unexpected DACL entry count");
    return false;
  }
  bool seen_user = false;
  bool seen_system = false;
  bool seen_administrators = false;
  constexpr BYTE kAllowedInheritedFlags = INHERITED_ACE | OBJECT_INHERIT_ACE | CONTAINER_INHERIT_ACE;
  for (DWORD index = 0; index < size.AceCount; index += 1) {
    void* raw = nullptr;
    if (!GetAce(dacl, index, &raw)) {
      release_descriptor();
      throw_windows_error(env, "WINDOWS_OWNER_ONLY_DACL_INVALID", path, GetLastError());
      return false;
    }
    const auto* header = reinterpret_cast<const ACE_HEADER*>(raw);
    if (header->AceType != ACCESS_ALLOWED_ACE_TYPE || (header->AceFlags & INHERITED_ACE) == 0 ||
        (header->AceFlags & ~kAllowedInheritedFlags) != 0) {
      release_descriptor();
      throw_error(env, "WINDOWS_OWNER_ONLY_DACL_INVALID", "scratch file DACL has an unexpected inherited ACE profile");
      return false;
    }
    const auto* allowed = reinterpret_cast<const ACCESS_ALLOWED_ACE*>(raw);
    const PSID sid = reinterpret_cast<PSID>(const_cast<DWORD*>(&allowed->SidStart));
    bool* matched = nullptr;
    if (EqualSid(sid, user.data()))
      matched = &seen_user;
    else if (EqualSid(sid, system.data()))
      matched = &seen_system;
    else if (EqualSid(sid, administrators.data()))
      matched = &seen_administrators;
    if (matched == nullptr || *matched || allowed->Mask != FILE_ALL_ACCESS) {
      release_descriptor();
      throw_error(env, "WINDOWS_OWNER_ONLY_DACL_INVALID",
                  "scratch file DACL grants an unexpected principal or access mask");
      return false;
    }
    *matched = true;
  }
  release_descriptor();
  if (!seen_user || !seen_system || !seen_administrators) {
    throw_error(env, "WINDOWS_OWNER_ONLY_DACL_INVALID", "scratch file DACL is missing a required principal");
    return false;
  }
  return true;
}

} // namespace sapilume::secure_files

#endif
