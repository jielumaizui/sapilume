#pragma once

#include "secure_files_windows_internal.h"

#ifdef _WIN32

namespace sapilume::secure_files {

class ComApartment {
public:
  ComApartment() : result_(CoInitializeEx(nullptr, COINIT_MULTITHREADED)) {}
  ~ComApartment() {
    if (SUCCEEDED(result_))
      CoUninitialize();
  }
  HRESULT result() const { return result_; }

private:
  HRESULT result_;
};

template <typename T> class ComPointer {
public:
  ComPointer() = default;
  ~ComPointer() {
    if (value_ != nullptr)
      value_->Release();
  }
  ComPointer(const ComPointer&) = delete;
  ComPointer& operator=(const ComPointer&) = delete;
  T** out() { return &value_; }
  T* get() const { return value_; }

private:
  T* value_ = nullptr;
};

class Bstr {
public:
  explicit Bstr(const std::wstring& value) : value_(SysAllocStringLen(value.data(), static_cast<UINT>(value.size()))) {}
  ~Bstr() {
    if (value_ != nullptr)
      SysFreeString(value_);
  }
  BSTR get() const { return value_; }

private:
  BSTR value_;
};

struct WindowsTaskDescription {
  std::string program;
  std::string arguments;
  std::string working_directory;
  std::string metadata;
  std::string execution_time_limit;
  std::wstring user_identity;
  DWORD pid = 0;
  TASK_INSTANCES_POLICY multiple_instances = TASK_INSTANCES_PARALLEL;
  bool principal_current_user = false;
  bool interactive_token_logon = false;
  bool least_privilege_run_level = false;
  bool task_enabled = false;
  bool allow_demand_start = false;
  bool start_when_available = false;
  bool disallow_start_if_on_batteries = true;
  bool stop_if_going_on_batteries = true;
  bool run_only_if_idle = false;
  bool run_only_if_network_available = false;
  bool wake_to_run = false;
  bool allow_hard_terminate = false;
  bool task_hidden = false;
  bool single_current_user_logon_trigger = false;
  bool zero_delay_logon_trigger = false;
  bool unbounded_logon_trigger = false;
  bool no_logon_trigger_start_boundary = false;
  bool no_logon_trigger_end_boundary = false;
  bool no_logon_trigger_repetition = false;
};

inline constexpr wchar_t kCredentialMutationMutex[] = L"Local\\Sapilume.CredentialManager.Mutation";
inline constexpr wchar_t kCoreTaskMutationMutex[] = L"Local\\Sapilume.CoreTask.Mutation";

bool task_error(napi_env env, const char* code, const std::string& definition_ref, HRESULT result);
bool connected_task_root(napi_env env, const std::string& definition_ref, ComPointer<ITaskService>* service,
                         ComPointer<ITaskFolder>* root);
bool task_leaf(napi_env env, const std::string& definition_ref, std::wstring* output);
bool task_by_ref(napi_env env, ITaskFolder* root, const std::string& definition_ref,
                 ComPointer<IRegisteredTask>* output, bool* exists);
bool is_current_user_task(napi_env env, const WindowsTaskDescription& task, const std::string& definition_ref);
bool describe_task(napi_env env, const std::string& definition_ref, IRegisteredTask* task,
                   WindowsTaskDescription* output);
bool exact_task(const WindowsTaskDescription& actual, const std::string& program, const std::string& arguments,
                const std::string& working_directory, const std::string& metadata);
bool native_task_arguments(napi_env env, napi_callback_info info, size_t expected, std::vector<std::string>* values);
bool populate_task_definition(napi_env env, const std::vector<std::string>& values, ITaskService* service,
                              const std::string& ref);

} // namespace sapilume::secure_files

#endif
