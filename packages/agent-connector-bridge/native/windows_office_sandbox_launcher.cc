#ifdef _WIN32

#include <userenv.h>
#include <windows.h>

#include <sddl.h>
#include <tlhelp32.h>

#include <io.h>

#include <algorithm>
#include <cstdio>
#include <string>
#include <vector>

namespace {

void terminate_sandbox(HANDLE job, HANDLE process, UINT reason) {
  if (!TerminateJobObject(job, reason))
    std::fprintf(stderr, "OFFICE_SANDBOX_JOB_TERMINATION_FAILED:%lu\n", GetLastError());
  if (WaitForSingleObject(process, 0) != WAIT_OBJECT_0 && !TerminateProcess(process, reason))
    std::fprintf(stderr, "OFFICE_SANDBOX_PROCESS_TERMINATION_FAILED:%lu\n", GetLastError());
  const DWORD settled = WaitForSingleObject(process, 5'000);
  if (settled != WAIT_OBJECT_0)
    std::fprintf(stderr, "OFFICE_SANDBOX_PROCESS_UNSETTLED:%lu:%lu\n", settled,
                 settled == WAIT_FAILED ? GetLastError() : ERROR_TIMEOUT);
}

HANDLE open_parent_process() {
  const DWORD self = GetCurrentProcessId();
  const HANDLE snapshot = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
  if (snapshot == INVALID_HANDLE_VALUE)
    return nullptr;
  PROCESSENTRY32W entry{};
  entry.dwSize = sizeof(entry);
  DWORD parent = 0;
  if (Process32FirstW(snapshot, &entry)) {
    do {
      if (entry.th32ProcessID == self) {
        parent = entry.th32ParentProcessID;
        break;
      }
    } while (Process32NextW(snapshot, &entry));
  }
  CloseHandle(snapshot);
  if (parent == 0)
    return nullptr;
  const HANDLE process = OpenProcess(SYNCHRONIZE | PROCESS_QUERY_LIMITED_INFORMATION, FALSE, parent);
  if (process == nullptr)
    return nullptr;
  FILETIME parent_created{};
  FILETIME parent_exited{};
  FILETIME parent_kernel{};
  FILETIME parent_user{};
  FILETIME self_created{};
  FILETIME self_exited{};
  FILETIME self_kernel{};
  FILETIME self_user{};
  if (!GetProcessTimes(process, &parent_created, &parent_exited, &parent_kernel, &parent_user) ||
      !GetProcessTimes(GetCurrentProcess(), &self_created, &self_exited, &self_kernel, &self_user) ||
      CompareFileTime(&parent_created, &self_created) >= 0) {
    CloseHandle(process);
    return nullptr;
  }
  return process;
}

void free_sid_array(PSID* values, DWORD count) {
  if (values == nullptr)
    return;
  for (DWORD index = 0; index < count; ++index)
    LocalFree(values[index]);
  LocalFree(values);
}

bool derive_capability(const wchar_t* name, PSID* output) {
  PSID* group_sids = nullptr;
  DWORD group_count = 0;
  PSID* capability_sids = nullptr;
  DWORD capability_count = 0;
  const bool derived =
      DeriveCapabilitySidsFromName(name, &group_sids, &group_count, &capability_sids, &capability_count) != FALSE;
  free_sid_array(group_sids, group_count);
  if (!derived || capability_count != 1) {
    free_sid_array(capability_sids, capability_count);
    return false;
  }
  *output = capability_sids[0];
  LocalFree(capability_sids);
  return true;
}

bool token_flag(HANDLE token, TOKEN_INFORMATION_CLASS information_class, bool* enabled) {
  DWORD value = 0;
  DWORD bytes = 0;
  if (GetTokenInformation(token, information_class, &value, sizeof(value), &bytes) == FALSE || bytes != sizeof(value))
    return false;
  *enabled = value != 0;
  return true;
}

bool exact_capabilities(HANDLE token, PSID registry_read_sid, PSID lpac_com_sid) {
  DWORD bytes = 0;
  if (GetTokenInformation(token, TokenCapabilities, nullptr, 0, &bytes) != FALSE ||
      GetLastError() != ERROR_INSUFFICIENT_BUFFER || bytes < sizeof(TOKEN_GROUPS))
    return false;
  std::vector<unsigned char> storage(bytes);
  if (!GetTokenInformation(token, TokenCapabilities, storage.data(), bytes, &bytes))
    return false;
  const auto* groups = reinterpret_cast<const TOKEN_GROUPS*>(storage.data());
  if (groups->GroupCount != 2)
    return false;
  bool registry_read = false;
  bool lpac_com = false;
  for (DWORD index = 0; index < groups->GroupCount; ++index) {
    const SID_AND_ATTRIBUTES& capability = groups->Groups[index];
    if ((capability.Attributes & SE_GROUP_ENABLED) == 0)
      return false;
    if (EqualSid(capability.Sid, registry_read_sid))
      registry_read = true;
    else if (EqualSid(capability.Sid, lpac_com_sid))
      lpac_com = true;
    else
      return false;
  }
  return registry_read && lpac_com;
}

bool exact_app_container_sid(HANDLE token, PSID expected) {
  DWORD bytes = 0;
  if (GetTokenInformation(token, TokenAppContainerSid, nullptr, 0, &bytes) != FALSE ||
      GetLastError() != ERROR_INSUFFICIENT_BUFFER || bytes < sizeof(TOKEN_APPCONTAINER_INFORMATION))
    return false;
  std::vector<unsigned char> storage(bytes);
  if (!GetTokenInformation(token, TokenAppContainerSid, storage.data(), bytes, &bytes))
    return false;
  const auto* container = reinterpret_cast<const TOKEN_APPCONTAINER_INFORMATION*>(storage.data());
  return container->TokenAppContainer != nullptr && EqualSid(container->TokenAppContainer, expected);
}

bool token_access_to_sid(HANDLE token, const wchar_t* sid_text, bool* allowed) {
  DWORD user_bytes = 0;
  if (GetTokenInformation(token, TokenUser, nullptr, 0, &user_bytes) != FALSE ||
      GetLastError() != ERROR_INSUFFICIENT_BUFFER || user_bytes < sizeof(TOKEN_USER))
    return false;
  std::vector<unsigned char> user_storage(user_bytes);
  if (!GetTokenInformation(token, TokenUser, user_storage.data(), user_bytes, &user_bytes))
    return false;
  const auto* user = reinterpret_cast<const TOKEN_USER*>(user_storage.data());
  LPWSTR user_text = nullptr;
  if (!ConvertSidToStringSidW(user->User.Sid, &user_text) || user_text == nullptr)
    return false;
  // AppContainer access checks require both the normal-token and restricted-
  // token passes to succeed. The user ACE satisfies only the former; sid_text
  // is the package principal whose restricted-pass semantics are being proved.
  const std::wstring descriptor_text =
      std::wstring(L"O:SYG:SYD:(A;;0x1;;;") + user_text + L")(A;;0x1;;;" + sid_text + L")";
  LocalFree(user_text);
  PSECURITY_DESCRIPTOR descriptor = nullptr;
  if (!ConvertStringSecurityDescriptorToSecurityDescriptorW(descriptor_text.c_str(), SDDL_REVISION_1, &descriptor,
                                                            nullptr))
    return false;
  HANDLE impersonation = nullptr;
  if (!DuplicateToken(token, SecurityImpersonation, &impersonation)) {
    LocalFree(descriptor);
    return false;
  }
  GENERIC_MAPPING mapping{1, 1, 1, 1};
  std::vector<unsigned char> privilege_storage(4096);
  auto* privileges = reinterpret_cast<PRIVILEGE_SET*>(privilege_storage.data());
  DWORD privilege_bytes = static_cast<DWORD>(privilege_storage.size());
  DWORD access = 0;
  BOOL granted = FALSE;
  const bool checked =
      AccessCheck(descriptor, impersonation, 1, &mapping, privileges, &privilege_bytes, &access, &granted) != FALSE;
  CloseHandle(impersonation);
  LocalFree(descriptor);
  if (!checked)
    return false;
  *allowed = granted != FALSE && (access & 1) != 0;
  return true;
}

bool less_privileged_app_container(HANDLE token) {
  bool lpac = false;
  if (token_flag(token, TokenIsLessPrivilegedAppContainer, &lpac))
    return lpac;
  // Older supported Windows builds reject the LPAC information class. Prove
  // the equivalent access semantics instead of trusting the creation input.
  bool all_packages = false;
  bool restricted_packages = false;
  return token_access_to_sid(token, L"S-1-15-2-1", &all_packages) &&
         token_access_to_sid(token, L"S-1-15-2-2", &restricted_packages) && !all_packages && restricted_packages;
}

int sandbox_token_error(HANDLE process, PSID app_container_sid, PSID registry_read_sid, PSID lpac_com_sid) {
  HANDLE token = nullptr;
  if (!OpenProcessToken(process, TOKEN_QUERY | TOKEN_DUPLICATE, &token))
    return 80;
  bool app_container = false;
  int error = 0;
  if (!token_flag(token, TokenIsAppContainer, &app_container) || !app_container)
    error = 81;
  else if (!less_privileged_app_container(token))
    error = 82;
  else if (!exact_app_container_sid(token, app_container_sid))
    error = 83;
  else if (!exact_capabilities(token, registry_read_sid, lpac_com_sid))
    error = 84;
  CloseHandle(token);
  return error;
}

std::wstring quote_argument(const std::wstring& value) {
  if (value.find_first_of(L" \t\n\v\"") == std::wstring::npos)
    return value;
  std::wstring output = L"\"";
  size_t slashes = 0;
  for (const wchar_t character : value) {
    if (character == L'\\') {
      ++slashes;
      continue;
    }
    if (character == L'\"') {
      output.append(slashes * 2 + 1, L'\\');
      output.push_back(character);
      slashes = 0;
      continue;
    }
    output.append(slashes, L'\\');
    slashes = 0;
    output.push_back(character);
  }
  output.append(slashes * 2, L'\\');
  output.push_back(L'\"');
  return output;
}

std::wstring command_line(int argc, wchar_t** argv, int first) {
  std::wstring output;
  for (int index = first; index < argc; ++index) {
    if (!output.empty())
      output.push_back(L' ');
    output.append(quote_argument(argv[index]));
  }
  return output;
}

} // namespace

int wmain(int argc, wchar_t** argv) {
  if (argc < 5)
    return 64;
  const std::wstring profile_name(argv[1]);
  wchar_t channel_value[128]{};
  const DWORD channel_length = GetEnvironmentVariableW(L"NODE_CHANNEL_FD", channel_value, 128);
  if (channel_length == 0 || channel_length >= 128)
    return 65;
  const int channel_fd = _wtoi(channel_value);
  const intptr_t channel_os_handle = channel_fd >= 0 ? _get_osfhandle(channel_fd) : -1;
  if (channel_os_handle == -1 ||
      !SetHandleInformation(reinterpret_cast<HANDLE>(channel_os_handle), HANDLE_FLAG_INHERIT, HANDLE_FLAG_INHERIT))
    return 65;
  PSID app_container_sid = nullptr;
  if (FAILED(DeriveAppContainerSidFromAppContainerName(profile_name.c_str(), &app_container_sid)) ||
      app_container_sid == nullptr) {
    return 65;
  }

  STARTUPINFOW inherited_startup{};
  inherited_startup.cb = sizeof(inherited_startup);
  GetStartupInfoW(&inherited_startup);
  std::vector<HANDLE> inherited_handles{reinterpret_cast<HANDLE>(channel_os_handle)};
  if ((inherited_startup.dwFlags & STARTF_USESTDHANDLES) != 0) {
    for (HANDLE handle : {inherited_startup.hStdInput, inherited_startup.hStdOutput, inherited_startup.hStdError}) {
      if (handle != nullptr && handle != INVALID_HANDLE_VALUE &&
          std::find(inherited_handles.begin(), inherited_handles.end(), handle) == inherited_handles.end())
        inherited_handles.push_back(handle);
    }
  }
  for (HANDLE handle : inherited_handles) {
    if (!SetHandleInformation(handle, HANDLE_FLAG_INHERIT, HANDLE_FLAG_INHERIT))
      return 65;
  }

  SIZE_T attribute_bytes = 0;
  InitializeProcThreadAttributeList(nullptr, 3, 0, &attribute_bytes);
  std::vector<unsigned char> attribute_storage(attribute_bytes);
  auto* attribute_list = reinterpret_cast<LPPROC_THREAD_ATTRIBUTE_LIST>(attribute_storage.data());
  if (!InitializeProcThreadAttributeList(attribute_list, 3, 0, &attribute_bytes)) {
    FreeSid(app_container_sid);
    return 66;
  }
  SECURITY_CAPABILITIES security_capabilities{};
  security_capabilities.AppContainerSid = app_container_sid;
  PSID registry_read_sid = nullptr;
  PSID lpac_com_sid = nullptr;
  if (!derive_capability(L"registryRead", &registry_read_sid) || !derive_capability(L"lpacCom", &lpac_com_sid)) {
    if (registry_read_sid != nullptr)
      LocalFree(registry_read_sid);
    DeleteProcThreadAttributeList(attribute_list);
    FreeSid(app_container_sid);
    return 67;
  }
  SID_AND_ATTRIBUTES capabilities[2] = {
      {registry_read_sid, SE_GROUP_ENABLED},
      {lpac_com_sid, SE_GROUP_ENABLED},
  };
  security_capabilities.Capabilities = capabilities;
  security_capabilities.CapabilityCount = 2;
  security_capabilities.Reserved = 0;
  if (!UpdateProcThreadAttribute(attribute_list, 0, PROC_THREAD_ATTRIBUTE_SECURITY_CAPABILITIES, &security_capabilities,
                                 sizeof(security_capabilities), nullptr, nullptr)) {
    DeleteProcThreadAttributeList(attribute_list);
    LocalFree(registry_read_sid);
    LocalFree(lpac_com_sid);
    FreeSid(app_container_sid);
    return 67;
  }
  DWORD all_application_packages_policy = PROCESS_CREATION_ALL_APPLICATION_PACKAGES_OPT_OUT;
  if (!UpdateProcThreadAttribute(attribute_list, 0, PROC_THREAD_ATTRIBUTE_ALL_APPLICATION_PACKAGES_POLICY,
                                 &all_application_packages_policy, sizeof(all_application_packages_policy), nullptr,
                                 nullptr)) {
    DeleteProcThreadAttributeList(attribute_list);
    LocalFree(registry_read_sid);
    LocalFree(lpac_com_sid);
    FreeSid(app_container_sid);
    return 67;
  }
  if (!UpdateProcThreadAttribute(attribute_list, 0, PROC_THREAD_ATTRIBUTE_HANDLE_LIST, inherited_handles.data(),
                                 inherited_handles.size() * sizeof(HANDLE), nullptr, nullptr)) {
    DeleteProcThreadAttributeList(attribute_list);
    LocalFree(registry_read_sid);
    LocalFree(lpac_com_sid);
    FreeSid(app_container_sid);
    return 67;
  }

  HANDLE job = CreateJobObjectW(nullptr, nullptr);
  if (job == nullptr) {
    DeleteProcThreadAttributeList(attribute_list);
    LocalFree(registry_read_sid);
    LocalFree(lpac_com_sid);
    FreeSid(app_container_sid);
    return 68;
  }
  JOBOBJECT_EXTENDED_LIMIT_INFORMATION limits{};
  limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
  if (!SetInformationJobObject(job, JobObjectExtendedLimitInformation, &limits, sizeof(limits))) {
    CloseHandle(job);
    DeleteProcThreadAttributeList(attribute_list);
    LocalFree(registry_read_sid);
    LocalFree(lpac_com_sid);
    FreeSid(app_container_sid);
    return 69;
  }

  std::wstring line = command_line(argc, argv, 3);
  std::vector<wchar_t> mutable_line(line.begin(), line.end());
  mutable_line.push_back(L'\0');
  STARTUPINFOEXW startup{};
  startup.StartupInfo.cb = sizeof(startup);
  startup.lpAttributeList = attribute_list;
  startup.StartupInfo.dwFlags = inherited_startup.dwFlags & STARTF_USESTDHANDLES;
  startup.StartupInfo.hStdInput = inherited_startup.hStdInput;
  startup.StartupInfo.hStdOutput = inherited_startup.hStdOutput;
  startup.StartupInfo.hStdError = inherited_startup.hStdError;
  startup.StartupInfo.cbReserved2 = inherited_startup.cbReserved2;
  startup.StartupInfo.lpReserved2 = inherited_startup.lpReserved2;
  PROCESS_INFORMATION process{};
  const BOOL created =
      CreateProcessW(argv[3], mutable_line.data(), nullptr, nullptr, TRUE,
                     CREATE_SUSPENDED | EXTENDED_STARTUPINFO_PRESENT, nullptr, argv[2], &startup.StartupInfo, &process);
  if (!created) {
    CloseHandle(job);
    DeleteProcThreadAttributeList(attribute_list);
    LocalFree(registry_read_sid);
    LocalFree(lpac_com_sid);
    FreeSid(app_container_sid);
    return 70;
  }
  int launch_error = 0;
  HANDLE parent_process = nullptr;
  if (!AssignProcessToJobObject(job, process.hProcess))
    launch_error = 74;
  else {
    // The launcher only relays Core's IPC handle into the sandbox. Close both
    // the CRT descriptor and any still-live OS handle before the worker runs;
    // otherwise Core disconnect would be hidden by a second writer owner.
    bool channel_closed = _close(channel_fd) == 0;
    if (channel_closed) {
      DWORD ignored = 0;
      if (GetHandleInformation(reinterpret_cast<HANDLE>(channel_os_handle), &ignored))
        channel_closed = CloseHandle(reinterpret_cast<HANDLE>(channel_os_handle)) != FALSE;
      else
        channel_closed = GetLastError() == ERROR_INVALID_HANDLE;
    }
    if (!channel_closed)
      launch_error = 71;
  }
  if (launch_error == 0) {
    if (const int token_error =
            sandbox_token_error(process.hProcess, app_container_sid, registry_read_sid, lpac_com_sid);
        token_error != 0)
      launch_error = token_error;
    else if ((parent_process = open_parent_process()) == nullptr)
      launch_error = 76;
    else if (ResumeThread(process.hThread) == static_cast<DWORD>(-1))
      launch_error = 75;
  }
  if (launch_error != 0) {
    terminate_sandbox(job, process.hProcess, static_cast<UINT>(launch_error));
    if (parent_process != nullptr)
      CloseHandle(parent_process);
    CloseHandle(process.hThread);
    CloseHandle(process.hProcess);
    CloseHandle(job);
    DeleteProcThreadAttributeList(attribute_list);
    LocalFree(registry_read_sid);
    LocalFree(lpac_com_sid);
    FreeSid(app_container_sid);
    return launch_error;
  }

  CloseHandle(process.hThread);
  const HANDLE wait_handles[] = {process.hProcess, parent_process};
  const DWORD completed = WaitForMultipleObjects(2, wait_handles, FALSE, INFINITE);
  DWORD exit_code = 72;
  if (completed == WAIT_OBJECT_0 + 1) {
    exit_code = 76;
    terminate_sandbox(job, process.hProcess, exit_code);
  } else if (completed != WAIT_OBJECT_0) {
    exit_code = 77;
    terminate_sandbox(job, process.hProcess, exit_code);
  } else {
    GetExitCodeProcess(process.hProcess, &exit_code);
  }
  CloseHandle(parent_process);
  CloseHandle(process.hProcess);
  CloseHandle(job);
  DeleteProcThreadAttributeList(attribute_list);
  LocalFree(registry_read_sid);
  LocalFree(lpac_com_sid);
  FreeSid(app_container_sid);
  return static_cast<int>(exit_code);
}

#endif
