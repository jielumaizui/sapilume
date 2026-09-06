#include "secure_files_windows_office_internal.h"

#ifdef _WIN32

#include <sddl.h>
#include <tlhelp32.h>
#include <userenv.h>

#include <cmath>
#include <new>

namespace sapilume::secure_files {

namespace {

constexpr BYTE kOfficeWorkspaceInheritance = OBJECT_INHERIT_ACE | CONTAINER_INHERIT_ACE;
constexpr ACCESS_MASK kOfficeContainerAccess =
    FILE_GENERIC_READ | FILE_GENERIC_WRITE | FILE_GENERIC_EXECUTE | DELETE | FILE_DELETE_CHILD;
constexpr size_t kOfficeCleanupMaxDepth = 64;
constexpr size_t kOfficeCleanupMaxEntries = 100'000;

using NtDeleteFileFunction = NTSTATUS(NTAPI*)(POBJECT_ATTRIBUTES);

struct OfficeProcessPin {
  OfficeProcessPin(WindowsHandle&& process_handle, DWORD process_id, FILETIME process_created)
      : process(std::move(process_handle)), pid(process_id), created(process_created) {}

  WindowsHandle process;
  DWORD pid;
  FILETIME created;
  DWORD exit_code = 0;
  bool settled = false;
};

void finalize_office_process_pin(napi_env, void* data, void*) { delete static_cast<OfficeProcessPin*>(data); }

bool office_process_pin_value(napi_env env, napi_value value, OfficeProcessPin** output) {
  void* raw = nullptr;
  if (napi_get_value_external(env, value, &raw) != napi_ok || raw == nullptr) {
    throw_error(env, kOfficeSandboxInvalid, "Windows Office sandbox process pin is invalid");
    return false;
  }
  *output = static_cast<OfficeProcessPin*>(raw);
  return true;
}

bool settle_office_process_pin(napi_env env, OfficeProcessPin* pin, const char* code) {
  DWORD exit_code = 0;
  if (!GetExitCodeProcess(pin->process.get(), &exit_code)) {
    throw_windows_error(env, code, std::to_string(pin->pid), GetLastError());
    return false;
  }
  const HANDLE raw = pin->process.release();
  if (raw == INVALID_HANDLE_VALUE || !CloseHandle(raw)) {
    if (raw != INVALID_HANDLE_VALUE)
      pin->process = WindowsHandle(raw);
    throw_windows_error(env, code, std::to_string(pin->pid),
                        raw == INVALID_HANDLE_VALUE ? ERROR_INVALID_HANDLE : GetLastError());
    return false;
  }
  pin->exit_code = exit_code;
  pin->settled = true;
  return true;
}

bool office_profile_value(napi_env env, napi_value value, std::wstring* output) {
  std::string name;
  if (!string_argument(env, value, &name) || !office_profile_name(name)) {
    throw_error(env, kOfficeSandboxInvalid, "Windows Office sandbox profile name is invalid");
    return false;
  }
  return utf8_to_wide(env, name, output);
}

bool exact_app_container_process(napi_env env, HANDLE process, DWORD pid, PSID expected) {
  HANDLE raw_token = nullptr;
  if (!OpenProcessToken(process, TOKEN_QUERY, &raw_token)) {
    throw_windows_error(env, kOfficeSandboxUnavailable, std::to_string(pid), GetLastError());
    return false;
  }
  WindowsHandle token(raw_token);
  DWORD app_container = 0;
  DWORD bytes = 0;
  if (!GetTokenInformation(token.get(), TokenIsAppContainer, &app_container, sizeof(app_container), &bytes) ||
      bytes != sizeof(app_container) || app_container == 0) {
    throw_error(env, kOfficeSandboxInvalid, "Windows Office sandbox child is not an AppContainer process");
    return false;
  }
  bytes = 0;
  if (GetTokenInformation(token.get(), TokenAppContainerSid, nullptr, 0, &bytes) != FALSE ||
      GetLastError() != ERROR_INSUFFICIENT_BUFFER || bytes < sizeof(TOKEN_APPCONTAINER_INFORMATION)) {
    throw_windows_error(env, kOfficeSandboxUnavailable, std::to_string(pid), GetLastError());
    return false;
  }
  std::vector<BYTE> storage(bytes);
  if (!GetTokenInformation(token.get(), TokenAppContainerSid, storage.data(), bytes, &bytes)) {
    throw_windows_error(env, kOfficeSandboxUnavailable, std::to_string(pid), GetLastError());
    return false;
  }
  const auto* value = reinterpret_cast<const TOKEN_APPCONTAINER_INFORMATION*>(storage.data());
  if (value->TokenAppContainer == nullptr || !EqualSid(value->TokenAppContainer, expected)) {
    throw_error(env, kOfficeSandboxInvalid, "Windows Office sandbox child belongs to another AppContainer profile");
    return false;
  }
  return true;
}

bool office_child_pid(napi_env env, DWORD launcher_pid, const FILETIME& launcher_created, DWORD* output, bool* found) {
  WindowsHandle snapshot(CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0));
  if (snapshot.get() == INVALID_HANDLE_VALUE) {
    throw_windows_error(env, kOfficeSandboxCleanupFailed, std::to_string(launcher_pid), GetLastError());
    return false;
  }
  std::vector<DWORD> children;
  PROCESSENTRY32W entry{};
  entry.dwSize = sizeof(entry);
  if (Process32FirstW(snapshot.get(), &entry)) {
    do {
      if (entry.th32ParentProcessID != launcher_pid)
        continue;
      const HANDLE raw = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, entry.th32ProcessID);
      if (raw == nullptr) {
        if (GetLastError() == ERROR_INVALID_PARAMETER)
          continue;
        throw_windows_error(env, kOfficeSandboxCleanupFailed, std::to_string(entry.th32ProcessID), GetLastError());
        return false;
      }
      WindowsHandle candidate(raw);
      FILETIME created{};
      FILETIME exited{};
      FILETIME kernel{};
      FILETIME user{};
      if (!GetProcessTimes(candidate.get(), &created, &exited, &kernel, &user)) {
        throw_windows_error(env, kOfficeSandboxCleanupFailed, std::to_string(entry.th32ProcessID), GetLastError());
        return false;
      }
      if (CompareFileTime(&created, &launcher_created) < 0)
        continue;
      children.push_back(entry.th32ProcessID);
    } while (Process32NextW(snapshot.get(), &entry));
  } else if (GetLastError() != ERROR_NO_MORE_FILES) {
    throw_windows_error(env, kOfficeSandboxCleanupFailed, std::to_string(launcher_pid), GetLastError());
    return false;
  }
  if (children.size() > 1) {
    throw_error(env, kOfficeSandboxInvalid, "Windows Office sandbox launcher has an unexpected process tree");
    return false;
  }
  *found = !children.empty();
  if (*found)
    *output = children.front();
  return true;
}

bool open_office_child(napi_env env, DWORD pid, PSID expected, WindowsHandle* output) {
  const HANDLE raw = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_TERMINATE | SYNCHRONIZE, FALSE, pid);
  if (raw == nullptr) {
    if (GetLastError() == ERROR_INVALID_PARAMETER)
      return true;
    throw_windows_error(env, kOfficeSandboxCleanupFailed, std::to_string(pid), GetLastError());
    return false;
  }
  WindowsHandle process(raw);
  const DWORD wait = WaitForSingleObject(process.get(), 0);
  if (wait != WAIT_OBJECT_0 && wait != WAIT_TIMEOUT) {
    throw_windows_error(env, kOfficeSandboxCleanupFailed, std::to_string(pid),
                        wait == WAIT_FAILED ? GetLastError() : ERROR_INVALID_DATA);
    return false;
  }
  if (wait == WAIT_TIMEOUT && !exact_app_container_process(env, process.get(), pid, expected))
    return false;
  *output = std::move(process);
  return true;
}

bool terminate_office_process(napi_env env, HANDLE process, DWORD pid) {
  if (!TerminateProcess(process, 78) && GetLastError() != ERROR_ACCESS_DENIED) {
    throw_windows_error(env, kOfficeSandboxCleanupFailed, std::to_string(pid), GetLastError());
    return false;
  }
  const DWORD waited = WaitForSingleObject(process, 5'000);
  if (waited != WAIT_OBJECT_0) {
    throw_windows_error(env, kOfficeSandboxCleanupFailed, std::to_string(pid),
                        waited == WAIT_FAILED ? GetLastError() : ERROR_TIMEOUT);
    return false;
  }
  return true;
}

bool office_path_owner(napi_env env, HANDLE directory, const std::string& path, std::vector<BYTE>* user,
                       std::vector<BYTE>* system, std::vector<BYTE>* administrators) {
  return windows_security_context_owns_path(env, directory, path, user, system, administrators,
                                            kOfficeSandboxUnavailable, kOfficeSandboxInvalid);
}

bool office_restricting_sids(napi_env env, const std::string& path, std::vector<std::vector<BYTE>>* output) {
  HANDLE raw_token = nullptr;
  if (!OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &raw_token)) {
    throw_windows_error(env, kOfficeSandboxUnavailable, path, GetLastError());
    return false;
  }
  WindowsHandle token(raw_token);
  DWORD bytes = 0;
  if (GetTokenInformation(token.get(), TokenRestrictedSids, nullptr, 0, &bytes) != FALSE ||
      GetLastError() != ERROR_INSUFFICIENT_BUFFER || bytes < sizeof(DWORD)) {
    throw_windows_error(env, kOfficeSandboxUnavailable, path, GetLastError());
    return false;
  }
  const DWORD capacity = std::max<DWORD>(bytes, sizeof(TOKEN_GROUPS));
  std::vector<BYTE> storage(capacity);
  if (!GetTokenInformation(token.get(), TokenRestrictedSids, storage.data(), capacity, &bytes)) {
    throw_windows_error(env, kOfficeSandboxUnavailable, path, GetLastError());
    return false;
  }
  const auto* groups = reinterpret_cast<const TOKEN_GROUPS*>(storage.data());
  for (DWORD index = 0; index < groups->GroupCount; ++index) {
    const SID_AND_ATTRIBUTES& group = groups->Groups[index];
    if ((group.Attributes & SE_GROUP_ENABLED) == 0)
      continue;
    if (!IsValidSid(group.Sid)) {
      throw_error(env, kOfficeSandboxUnavailable, "Windows restricting SID is invalid");
      return false;
    }
    const DWORD sid_bytes = GetLengthSid(group.Sid);
    output->emplace_back(sid_bytes);
    if (!CopySid(sid_bytes, output->back().data(), group.Sid)) {
      throw_windows_error(env, kOfficeSandboxUnavailable, path, GetLastError());
      return false;
    }
  }
  return true;
}

bool office_directory_security(napi_env env, HANDLE directory, const std::string& path, PSID app_container,
                               ACCESS_MASK app_container_access, BYTE inheritance, bool seal, const char* subject) {
  std::vector<BYTE> user;
  std::vector<BYTE> system;
  std::vector<BYTE> administrators;
  std::vector<std::vector<BYTE>> restricting_sids;
  if (!office_path_owner(env, directory, path, &user, &system, &administrators) ||
      !office_restricting_sids(env, path, &restricting_sids))
    return false;
  if (!(seal ? seal_windows_exact_owner(env, directory, path, user.data(), kOfficeSandboxUnavailable,
                                        kOfficeSandboxInvalid, subject)
             : verify_windows_exact_owner(env, directory, path, user.data(), kOfficeSandboxUnavailable,
                                          kOfficeSandboxInvalid, subject)))
    return false;
  std::vector<WindowsDaclEntry> expected = {
      {user.data(), FILE_ALL_ACCESS, inheritance},
      {system.data(), FILE_ALL_ACCESS, inheritance},
      {administrators.data(), FILE_ALL_ACCESS, inheritance},
      {app_container, app_container_access, inheritance},
  };
  for (std::vector<BYTE>& restricting_sid : restricting_sids) {
    if (!EqualSid(restricting_sid.data(), user.data()) && !EqualSid(restricting_sid.data(), system.data()) &&
        !EqualSid(restricting_sid.data(), administrators.data()) && !EqualSid(restricting_sid.data(), app_container))
      expected.push_back({restricting_sid.data(), FILE_ALL_ACCESS, inheritance});
  }
  return seal ? seal_windows_exact_protected_dacl(env, directory, path, expected, kOfficeSandboxUnavailable,
                                                  kOfficeSandboxInvalid, subject)
              : verify_windows_exact_protected_dacl(env, directory, path, expected, kOfficeSandboxInvalid, subject);
}

bool office_low_integrity_label(napi_env env, HANDLE directory, const std::string& path, bool seal) {
  PSECURITY_DESCRIPTOR expected_descriptor = nullptr;
  if (!ConvertStringSecurityDescriptorToSecurityDescriptorW(L"S:(ML;OICI;NW;;;LW)", SDDL_REVISION_1,
                                                            &expected_descriptor, nullptr)) {
    throw_windows_error(env, kOfficeSandboxUnavailable, path, GetLastError());
    return false;
  }
  BOOL present = FALSE;
  BOOL defaulted = FALSE;
  PACL expected = nullptr;
  if (!GetSecurityDescriptorSacl(expected_descriptor, &present, &expected, &defaulted) || !present ||
      expected == nullptr) {
    LocalFree(expected_descriptor);
    throw_error(env, kOfficeSandboxUnavailable, "Office sandbox low-integrity label is unavailable");
    return false;
  }
  if (seal) {
    const DWORD updated =
        SetSecurityInfo(directory, SE_FILE_OBJECT, LABEL_SECURITY_INFORMATION, nullptr, nullptr, nullptr, expected);
    if (updated != ERROR_SUCCESS) {
      LocalFree(expected_descriptor);
      throw_windows_error(env, kOfficeSandboxUnavailable, path, updated);
      return false;
    }
  }
  PSECURITY_DESCRIPTOR actual_descriptor = nullptr;
  PACL actual = nullptr;
  const DWORD read = GetSecurityInfo(directory, SE_FILE_OBJECT, LABEL_SECURITY_INFORMATION, nullptr, nullptr, nullptr,
                                     &actual, &actual_descriptor);
  if (read != ERROR_SUCCESS) {
    LocalFree(expected_descriptor);
    throw_windows_error(env, kOfficeSandboxUnavailable, path, read);
    return false;
  }
  ACL_SIZE_INFORMATION size{};
  void* raw = nullptr;
  const bool exact = actual != nullptr && GetAclInformation(actual, &size, sizeof(size), AclSizeInformation) &&
                     size.AceCount == 1 && GetAce(actual, 0, &raw) && raw != nullptr;
  bool matches = false;
  if (exact) {
    const auto* label = reinterpret_cast<const SYSTEM_MANDATORY_LABEL_ACE*>(raw);
    void* expected_raw = nullptr;
    GetAce(expected, 0, &expected_raw);
    const auto* expected_label = reinterpret_cast<const SYSTEM_MANDATORY_LABEL_ACE*>(expected_raw);
    matches = label->Header.AceType == SYSTEM_MANDATORY_LABEL_ACE_TYPE &&
              label->Header.AceFlags == expected_label->Header.AceFlags && label->Mask == expected_label->Mask &&
              EqualSid(const_cast<DWORD*>(&label->SidStart), const_cast<DWORD*>(&expected_label->SidStart));
  }
  LocalFree(actual_descriptor);
  LocalFree(expected_descriptor);
  if (!matches) {
    throw_error(env, kOfficeSandboxInvalid, "Office sandbox workspace does not have the exact low-integrity label");
    return false;
  }
  return true;
}

DWORD discard_empty_office_workspace(HANDLE directory) {
  FILE_DISPOSITION_INFO disposition{TRUE};
  return SetFileInformationByHandle(directory, FileDispositionInfo, &disposition, sizeof(disposition)) ? ERROR_SUCCESS
                                                                                                       : GetLastError();
}

bool open_office_workspace(napi_env env, const std::string& workspace_path, PSID app_container, bool create,
                           ACCESS_MASK extra_access, WindowsHandle* output, bool* missing = nullptr) {
  WindowsHandle parent;
  std::wstring leaf;
  if (!open_windows_parent(env, workspace_path, &parent, &leaf, create ? FILE_ADD_SUBDIRECTORY : 0))
    return false;
  if (missing != nullptr) {
    if (!windows_leaf_is_absent(env, parent.get(), leaf, workspace_path, missing))
      return false;
    if (*missing)
      return true;
  }
  WindowsHandle workspace;
  if (!nt_open(env, nt_create_file(), parent.get(), leaf,
               FILE_LIST_DIRECTORY | FILE_TRAVERSE | FILE_READ_ATTRIBUTES | READ_CONTROL |
                   (create ? WRITE_DAC | WRITE_OWNER | DELETE : 0) | extra_access | SYNCHRONIZE,
               create ? kFileCreate : kFileOpen, kFileDirectoryFile, workspace_path, kOfficeSandboxInvalid, &workspace))
    return false;
  if (!reparse_free(env, workspace.get(), workspace_path, kOfficeSandboxInvalid) ||
      !office_directory_security(env, workspace.get(), workspace_path, app_container, kOfficeContainerAccess,
                                 kOfficeWorkspaceInheritance, create, "Office sandbox workspace") ||
      !office_low_integrity_label(env, workspace.get(), workspace_path, create)) {
    if (create) {
      const DWORD discarded = discard_empty_office_workspace(workspace.get());
      if (discarded != ERROR_SUCCESS) {
        bool pending = false;
        napi_value ignored = nullptr;
        if (napi_is_exception_pending(env, &pending) == napi_ok && pending)
          napi_get_and_clear_last_exception(env, &ignored);
        throw_windows_error(env, kOfficeSandboxRollbackFailed, workspace_path, discarded);
      }
    }
    return false;
  }
  *output = std::move(workspace);
  return true;
}

bool office_profile_delete_succeeded(HRESULT result) {
  return SUCCEEDED(result) || result == HRESULT_FROM_WIN32(ERROR_FILE_NOT_FOUND) ||
         result == HRESULT_FROM_WIN32(ERROR_NOT_FOUND);
}

bool discard_office_root(napi_env env, HANDLE entry, const std::string& workspace_path) {
  FILE_BASIC_INFO basic{};
  if (!GetFileInformationByHandleEx(entry, FileBasicInfo, &basic, sizeof(basic))) {
    throw_windows_error(env, kOfficeSandboxCleanupFailed, workspace_path, GetLastError());
    return false;
  }
  if ((basic.FileAttributes & FILE_ATTRIBUTE_READONLY) != 0) {
    basic.FileAttributes &= ~FILE_ATTRIBUTE_READONLY;
    if (basic.FileAttributes == 0)
      basic.FileAttributes = FILE_ATTRIBUTE_NORMAL;
    if (!SetFileInformationByHandle(entry, FileBasicInfo, &basic, sizeof(basic))) {
      throw_windows_error(env, kOfficeSandboxCleanupFailed, workspace_path, GetLastError());
      return false;
    }
  }
  FILE_DISPOSITION_INFO_EX disposition{
      FILE_DISPOSITION_FLAG_DELETE | FILE_DISPOSITION_FLAG_POSIX_SEMANTICS |
          FILE_DISPOSITION_FLAG_IGNORE_READONLY_ATTRIBUTE,
  };
  if (!SetFileInformationByHandle(entry, FileDispositionInfoEx, &disposition, sizeof(disposition))) {
    throw_windows_error(env, kOfficeSandboxCleanupFailed, workspace_path, GetLastError());
    return false;
  }
  return true;
}

bool discard_office_relative(napi_env env, HANDLE parent, const std::wstring& name, const std::string& workspace_path) {
  const HMODULE ntdll = GetModuleHandleW(L"ntdll.dll");
  const auto delete_file =
      ntdll == nullptr ? nullptr : reinterpret_cast<NtDeleteFileFunction>(GetProcAddress(ntdll, "NtDeleteFile"));
  if (delete_file == nullptr) {
    throw_error(env, kOfficeSandboxCleanupFailed, "NtDeleteFile is unavailable");
    return false;
  }
  UNICODE_STRING object_name{};
  object_name.Buffer = const_cast<PWSTR>(name.data());
  object_name.Length = static_cast<USHORT>(name.size() * sizeof(wchar_t));
  object_name.MaximumLength = object_name.Length;
  OBJECT_ATTRIBUTES attributes{};
  attributes.Length = sizeof(attributes);
  attributes.RootDirectory = parent;
  attributes.ObjectName = &object_name;
  attributes.Attributes = OBJ_CASE_INSENSITIVE;
  const NTSTATUS status = delete_file(&attributes);
  if (status < 0) {
    throw_windows_error(env, kOfficeSandboxCleanupFailed, workspace_path, nt_status_to_windows_error(status));
    return false;
  }
  return true;
}

bool discard_office_tree(napi_env env, HANDLE directory, const std::string& workspace_path, size_t depth,
                         size_t* entries) {
  if (depth > kOfficeCleanupMaxDepth) {
    throw_error(env, kOfficeSandboxCleanupFailed, "Office sandbox workspace exceeds the cleanup depth limit");
    return false;
  }
  std::vector<BYTE> storage(64 * 1024);
  while (true) {
    if (!GetFileInformationByHandleEx(directory, FileIdBothDirectoryRestartInfo, storage.data(),
                                      static_cast<DWORD>(storage.size()))) {
      const DWORD error = GetLastError();
      if (error == ERROR_NO_MORE_FILES)
        break;
      throw_windows_error(env, kOfficeSandboxCleanupFailed, workspace_path + " [enumerate]", error);
      return false;
    }
    const FILE_ID_BOTH_DIR_INFO* selected = nullptr;
    size_t offset = 0;
    while (offset < storage.size()) {
      const auto* candidate = reinterpret_cast<const FILE_ID_BOTH_DIR_INFO*>(storage.data() + offset);
      const size_t header = offsetof(FILE_ID_BOTH_DIR_INFO, FileName);
      const size_t remaining = storage.size() - offset;
      if ((candidate->FileNameLength % sizeof(wchar_t)) != 0 || header + candidate->FileNameLength > remaining) {
        throw_error(env, kOfficeSandboxCleanupFailed, "Office sandbox workspace enumeration is invalid");
        return false;
      }
      const size_t name_length = candidate->FileNameLength / sizeof(wchar_t);
      const bool dot = name_length == 1 && candidate->FileName[0] == L'.';
      const bool dot_dot = name_length == 2 && candidate->FileName[0] == L'.' && candidate->FileName[1] == L'.';
      if (!dot && !dot_dot) {
        selected = candidate;
        break;
      }
      if (candidate->NextEntryOffset == 0)
        break;
      if (candidate->NextEntryOffset < header || candidate->NextEntryOffset > remaining) {
        throw_error(env, kOfficeSandboxCleanupFailed, "Office sandbox workspace enumeration is invalid");
        return false;
      }
      offset += candidate->NextEntryOffset;
    }
    if (selected == nullptr)
      break;
    if (++*entries > kOfficeCleanupMaxEntries) {
      throw_error(env, kOfficeSandboxCleanupFailed, "Office sandbox workspace exceeds the cleanup entry limit");
      return false;
    }
    const std::wstring name(selected->FileName, selected->FileNameLength / sizeof(wchar_t));
    const bool reparse_entry = (selected->FileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) != 0;
    const bool directory_entry = (selected->FileAttributes & FILE_ATTRIBUTE_DIRECTORY) != 0;
    if (directory_entry && !reparse_entry) {
      WindowsHandle child;
      if (!nt_open(env, nt_create_file(), directory, name,
                   FILE_LIST_DIRECTORY | FILE_TRAVERSE | FILE_READ_ATTRIBUTES | SYNCHRONIZE, kFileOpen,
                   kFileDirectoryFile, workspace_path, kOfficeSandboxCleanupFailed, &child))
        return false;
      if (!reparse_free(env, child.get(), workspace_path, kOfficeSandboxCleanupFailed) ||
          !discard_office_tree(env, child.get(), workspace_path, depth + 1, entries))
        return false;
      child = WindowsHandle();
    }
    if (!discard_office_relative(env, directory, name, workspace_path))
      return false;
  }
  return true;
}

void rollback_created_profile(napi_env env, const std::wstring& name, const char* fallback_detail) {
  bool pending = false;
  napi_value original = nullptr;
  if (napi_is_exception_pending(env, &pending) == napi_ok && pending)
    napi_get_and_clear_last_exception(env, &original);
  const HRESULT rollback = DeleteAppContainerProfile(name.c_str());
  if (!office_profile_delete_succeeded(rollback)) {
    throw_error(env, kOfficeSandboxRollbackFailed,
                "created AppContainer profile could not be deleted (HRESULT " +
                    std::to_string(static_cast<long>(rollback)) + ")");
    return;
  }
  if (original != nullptr) {
    napi_throw(env, original);
    return;
  }
  throw_error(env, kOfficeSandboxUnavailable, fallback_detail);
}

} // namespace

napi_value windows_create_office_sandbox_profile(napi_env env, napi_callback_info info) {
  std::wstring wide;
  std::string workspace_path;
  if (!office_profile_workspace_arguments(env, info, &wide, &workspace_path))
    return nullptr;
  PSID sid = nullptr;
  const HRESULT created = CreateAppContainerProfile(wide.c_str(), L"Sapilume Office Parser",
                                                    L"Sapilume isolated Office parser", nullptr, 0, &sid);
  if (FAILED(created) || sid == nullptr) {
    if (sid != nullptr)
      FreeSid(sid);
    if (SUCCEEDED(created)) {
      rollback_created_profile(env, wide, "AppContainer profile creation returned no SID");
      return nullptr;
    }
    throw_error(env,
                created == HRESULT_FROM_WIN32(ERROR_ALREADY_EXISTS) ? "WINDOWS_OFFICE_SANDBOX_PROFILE_EXISTS"
                                                                    : kOfficeSandboxUnavailable,
                created == HRESULT_FROM_WIN32(ERROR_ALREADY_EXISTS)
                    ? "AppContainer profile ownership is foreign or stale"
                    : "AppContainer profile creation failed");
    return nullptr;
  }
  WindowsHandle workspace;
  if (!open_office_workspace(env, workspace_path, sid, true, 0, &workspace)) {
    FreeSid(sid);
    rollback_created_profile(env, wide, "AppContainer workspace initialization failed");
    return nullptr;
  }
  FreeSid(sid);
  napi_value result = office_workspace_value(env, workspace_path);
  if (result == nullptr) {
    const DWORD discarded = discard_empty_office_workspace(workspace.get());
    if (discarded != ERROR_SUCCESS) {
      bool pending = false;
      napi_value ignored = nullptr;
      if (napi_is_exception_pending(env, &pending) == napi_ok && pending)
        napi_get_and_clear_last_exception(env, &ignored);
      throw_windows_error(env, kOfficeSandboxRollbackFailed, workspace_path, discarded);
    }
    workspace = WindowsHandle();
    rollback_created_profile(env, wide, "AppContainer workspace publication failed");
    return nullptr;
  }
  return result;
}

napi_value windows_assert_office_sandbox_workspace(napi_env env, napi_callback_info info) {
  std::wstring wide;
  std::string workspace_path;
  if (!office_profile_workspace_arguments(env, info, &wide, &workspace_path))
    return nullptr;
  PSID sid = nullptr;
  const HRESULT derived = DeriveAppContainerSidFromAppContainerName(wide.c_str(), &sid);
  if (FAILED(derived) || sid == nullptr) {
    if (sid != nullptr)
      FreeSid(sid);
    throw_error(env, kOfficeSandboxUnavailable, "AppContainer SID derivation failed");
    return nullptr;
  }
  WindowsHandle workspace;
  if (!open_office_workspace(env, workspace_path, sid, false, 0, &workspace)) {
    FreeSid(sid);
    return nullptr;
  }
  FreeSid(sid);
  return office_workspace_value(env, workspace_path);
}

napi_value windows_pin_office_sandbox_process(napi_env env, napi_callback_info info) {
  size_t count = 3;
  napi_value arguments[3];
  DWORD pid = 0;
  DWORD parent_pid = 0;
  std::string launcher_path;
  std::wstring wide_launcher_path;
  if (napi_get_cb_info(env, info, &count, arguments, nullptr, nullptr) != napi_ok || count != 3 ||
      !dword_value(env, arguments[0], &pid) || !dword_value(env, arguments[1], &parent_pid) ||
      !string_argument(env, arguments[2], &launcher_path) || launcher_path.empty() ||
      !utf8_to_wide(env, launcher_path, &wide_launcher_path)) {
    throw_error(env, kOfficeSandboxInvalid, "Windows Office sandbox process pin arguments are invalid");
    return nullptr;
  }
  const HANDLE raw = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_TERMINATE | SYNCHRONIZE, FALSE, pid);
  if (raw == nullptr) {
    throw_windows_error(env, kOfficeSandboxUnavailable, std::to_string(pid), GetLastError());
    return nullptr;
  }
  WindowsHandle process(raw);
  const DWORD initial_wait = WaitForSingleObject(process.get(), 0);
  if (initial_wait != WAIT_TIMEOUT) {
    if (initial_wait == WAIT_OBJECT_0)
      throw_error(env, kOfficeSandboxUnavailable, "Windows Office sandbox launcher ended before it could be pinned");
    else
      throw_windows_error(env, kOfficeSandboxUnavailable, std::to_string(pid),
                          initial_wait == WAIT_FAILED ? GetLastError() : ERROR_INVALID_DATA);
    return nullptr;
  }
  FILETIME created{};
  FILETIME exited{};
  FILETIME kernel{};
  FILETIME user{};
  if (!GetProcessTimes(process.get(), &created, &exited, &kernel, &user)) {
    throw_windows_error(env, kOfficeSandboxUnavailable, std::to_string(pid), GetLastError());
    return nullptr;
  }
  const std::string identity = office_process_identity(created);
  if (identity.empty() || !exact_process_parent(env, pid, parent_pid) ||
      !exact_process_image(env, process.get(), pid, wide_launcher_path))
    return nullptr;

  auto* pin = new (std::nothrow) OfficeProcessPin(std::move(process), pid, created);
  if (pin == nullptr) {
    throw_error(env, kOfficeSandboxUnavailable, "Windows Office sandbox process pin allocation failed");
    return nullptr;
  }
  napi_value external;
  if (napi_create_external(env, pin, finalize_office_process_pin, nullptr, &external) != napi_ok) {
    delete pin;
    throw_error(env, kOfficeSandboxUnavailable, "Windows Office sandbox process pin publication failed");
    return nullptr;
  }
  napi_value result;
  napi_value started_at;
  if (napi_create_object(env, &result) != napi_ok ||
      napi_create_string_utf8(env, identity.data(), identity.size(), &started_at) != napi_ok ||
      napi_set_named_property(env, result, "startedAt", started_at) != napi_ok ||
      napi_set_named_property(env, result, "handle", external) != napi_ok) {
    throw_error(env, kOfficeSandboxUnavailable, "Windows Office sandbox process pin publication failed");
    return nullptr;
  }
  return result;
}

napi_value windows_settle_office_sandbox_process(napi_env env, napi_callback_info info) {
  size_t count = 2;
  napi_value arguments[2];
  OfficeProcessPin* pin = nullptr;
  double raw_timeout = 0;
  if (napi_get_cb_info(env, info, &count, arguments, nullptr, nullptr) != napi_ok || count != 2) {
    throw_error(env, kOfficeSandboxInvalid, "Windows Office sandbox settlement arguments are invalid");
    return nullptr;
  }
  if (!office_process_pin_value(env, arguments[0], &pin))
    return nullptr;
  if (napi_get_value_double(env, arguments[1], &raw_timeout) != napi_ok || std::floor(raw_timeout) != raw_timeout ||
      raw_timeout < 0 || raw_timeout > 5'000) {
    throw_error(env, kOfficeSandboxInvalid, "Windows Office sandbox settlement deadline is invalid");
    return nullptr;
  }
  if (!pin->settled) {
    const DWORD waited = WaitForSingleObject(pin->process.get(), static_cast<DWORD>(raw_timeout));
    if (waited == WAIT_OBJECT_0) {
      if (!settle_office_process_pin(env, pin, kOfficeSandboxUnavailable))
        return nullptr;
    } else if (waited != WAIT_TIMEOUT) {
      throw_windows_error(env, kOfficeSandboxUnavailable, std::to_string(pin->pid),
                          waited == WAIT_FAILED ? GetLastError() : ERROR_INVALID_DATA);
      return nullptr;
    }
  }
  napi_value result;
  if (pin->settled)
    napi_create_uint32(env, pin->exit_code, &result);
  else
    napi_get_null(env, &result);
  return result;
}

napi_value windows_terminate_office_sandbox_process(napi_env env, napi_callback_info info) {
  size_t count = 2;
  napi_value arguments[2];
  OfficeProcessPin* pin = nullptr;
  std::wstring profile;
  if (napi_get_cb_info(env, info, &count, arguments, nullptr, nullptr) != napi_ok || count != 2) {
    throw_error(env, kOfficeSandboxInvalid, "Windows Office sandbox termination arguments are invalid");
    return nullptr;
  }
  if (!office_process_pin_value(env, arguments[0], &pin) || !office_profile_value(env, arguments[1], &profile))
    return nullptr;
  if (pin->settled) {
    napi_value result;
    napi_get_undefined(env, &result);
    return result;
  }
  const DWORD launcher_pid = pin->pid;
  const DWORD launcher_wait = WaitForSingleObject(pin->process.get(), 0);
  if (launcher_wait == WAIT_OBJECT_0) {
    if (!settle_office_process_pin(env, pin, kOfficeSandboxCleanupFailed))
      return nullptr;
    napi_value result;
    napi_get_undefined(env, &result);
    return result;
  }
  if (launcher_wait != WAIT_TIMEOUT) {
    throw_windows_error(env, kOfficeSandboxCleanupFailed, std::to_string(launcher_pid),
                        launcher_wait == WAIT_FAILED ? GetLastError() : ERROR_INVALID_DATA);
    return nullptr;
  }
  PSID profile_sid = nullptr;
  if (FAILED(DeriveAppContainerSidFromAppContainerName(profile.c_str(), &profile_sid)) || profile_sid == nullptr) {
    if (profile_sid != nullptr)
      FreeSid(profile_sid);
    throw_error(env, kOfficeSandboxUnavailable, "AppContainer SID derivation failed");
    return nullptr;
  }
  DWORD child_pid = 0;
  bool child_found = false;
  WindowsHandle child;
  if (!office_child_pid(env, launcher_pid, pin->created, &child_pid, &child_found) ||
      (child_found && !open_office_child(env, child_pid, profile_sid, &child))) {
    FreeSid(profile_sid);
    return nullptr;
  }
  if (!terminate_office_process(env, pin->process.get(), launcher_pid)) {
    FreeSid(profile_sid);
    return nullptr;
  }
  if (child.get() == INVALID_HANDLE_VALUE) {
    if (!office_child_pid(env, launcher_pid, pin->created, &child_pid, &child_found) ||
        (child_found && !open_office_child(env, child_pid, profile_sid, &child))) {
      FreeSid(profile_sid);
      return nullptr;
    }
  }
  if (child.get() != INVALID_HANDLE_VALUE && !terminate_office_process(env, child.get(), child_pid)) {
    FreeSid(profile_sid);
    return nullptr;
  }
  FreeSid(profile_sid);
  if (!settle_office_process_pin(env, pin, kOfficeSandboxCleanupFailed))
    return nullptr;
  napi_value result;
  napi_get_undefined(env, &result);
  return result;
}

napi_value windows_delete_office_sandbox_profile(napi_env env, napi_callback_info info) {
  std::wstring wide;
  std::string workspace_path;
  if (!office_profile_workspace_arguments(env, info, &wide, &workspace_path))
    return nullptr;
  PSID sid = nullptr;
  const HRESULT derived = DeriveAppContainerSidFromAppContainerName(wide.c_str(), &sid);
  if (FAILED(derived) || sid == nullptr) {
    if (sid != nullptr)
      FreeSid(sid);
    throw_error(env, kOfficeSandboxUnavailable, "AppContainer SID derivation failed");
    return nullptr;
  }
  WindowsHandle workspace;
  bool missing = false;
  if (!open_office_workspace(env, workspace_path, sid, false, 0, &workspace, &missing)) {
    FreeSid(sid);
    return nullptr;
  }
  workspace = WindowsHandle();
  const HRESULT deleted = DeleteAppContainerProfile(wide.c_str());
  if (!office_profile_delete_succeeded(deleted)) {
    FreeSid(sid);
    throw_error(env, kOfficeSandboxCleanupFailed,
                "AppContainer profile deletion failed (HRESULT " + std::to_string(static_cast<long>(deleted)) + ")");
    return nullptr;
  }
  if (!missing) {
    if (!open_office_workspace(env, workspace_path, sid, false,
                               DELETE | FILE_WRITE_ATTRIBUTES | FILE_LIST_DIRECTORY | FILE_TRAVERSE | FILE_DELETE_CHILD,
                               &workspace)) {
      FreeSid(sid);
      return nullptr;
    }
    size_t entries = 0;
    if (!discard_office_tree(env, workspace.get(), workspace_path, 0, &entries) ||
        !discard_office_root(env, workspace.get(), workspace_path)) {
      FreeSid(sid);
      return nullptr;
    }
  }
  FreeSid(sid);
  napi_value result;
  napi_get_undefined(env, &result);
  return result;
}

} // namespace sapilume::secure_files

#endif
