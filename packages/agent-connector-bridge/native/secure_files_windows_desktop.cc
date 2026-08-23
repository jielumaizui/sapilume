#include "secure_files_windows_task_internal.h"

#ifdef _WIN32

#define SECURITY_WIN32
#include <sddl.h>
#include <security.h>

namespace sapilume::secure_files {

bool wide_to_utf8(napi_env env, const std::wstring& input, std::string* output) {
  if (input.empty()) {
    output->clear();
    return true;
  }
  const int size = WideCharToMultiByte(CP_UTF8, WC_ERR_INVALID_CHARS, input.data(), static_cast<int>(input.size()),
                                       nullptr, 0, nullptr, nullptr);
  if (size <= 0) {
    throw_error(env, "WINDOWS_CORE_SERVICE_INVALID", "Task Scheduler returned invalid Unicode");
    return false;
  }
  output->resize(static_cast<size_t>(size));
  if (WideCharToMultiByte(CP_UTF8, WC_ERR_INVALID_CHARS, input.data(), static_cast<int>(input.size()), output->data(),
                          size, nullptr, nullptr) != size) {
    throw_error(env, "WINDOWS_CORE_SERVICE_INVALID", "Task Scheduler returned invalid Unicode");
    return false;
  }
  return true;
}

bool task_error(napi_env env, const char* code, const std::string& definition_ref, HRESULT result) {
  throw_error(env, code,
              std::string(code) + ": " + definition_ref + " (HRESULT " +
                  std::to_string(static_cast<unsigned long>(result)) + ")");
  return false;
}

bool connected_task_root(napi_env env, const std::string& definition_ref, ComPointer<ITaskService>* service,
                         ComPointer<ITaskFolder>* root) {
  const HRESULT created = CoCreateInstance(CLSID_TaskScheduler, nullptr, CLSCTX_INPROC_SERVER, IID_ITaskService,
                                           reinterpret_cast<void**>(service->out()));
  if (FAILED(created))
    return task_error(env, "WINDOWS_CORE_SERVICE_UNAVAILABLE", definition_ref, created);
  VARIANT empty;
  VariantInit(&empty);
  const HRESULT connected = service->get()->Connect(empty, empty, empty, empty);
  if (FAILED(connected))
    return task_error(env, "WINDOWS_CORE_SERVICE_UNAVAILABLE", definition_ref, connected);
  const Bstr root_name(L"\\");
  const HRESULT opened = service->get()->GetFolder(root_name.get(), root->out());
  if (FAILED(opened))
    return task_error(env, "WINDOWS_CORE_SERVICE_UNAVAILABLE", definition_ref, opened);
  return true;
}

bool task_leaf(napi_env env, const std::string& definition_ref, std::wstring* output);

bool task_by_ref(napi_env env, ITaskFolder* root, const std::string& definition_ref,
                 ComPointer<IRegisteredTask>* output, bool* exists) {
  std::wstring name;
  if (!task_leaf(env, definition_ref, &name))
    return false;
  const Bstr task_name(name);
  const HRESULT result = root->GetTask(task_name.get(), output->out());
  if (result == HRESULT_FROM_WIN32(ERROR_FILE_NOT_FOUND)) {
    *exists = false;
    return true;
  }
  if (FAILED(result))
    return task_error(env, "WINDOWS_CORE_SERVICE_QUERY_FAILED", definition_ref, result);
  *exists = true;
  return true;
}

bool task_leaf(napi_env env, const std::string& definition_ref, std::wstring* output) {
  std::wstring reference;
  if (!utf8_to_wide(env, definition_ref, &reference))
    return false;
  if (reference.size() < 2 || reference.front() != L'\\' || reference.find(L'\\', 1) != std::wstring::npos) {
    throw_error(env, "WINDOWS_CORE_SERVICE_INVALID", "Windows Core task reference must be one root-level task");
    return false;
  }
  *output = reference.substr(1);
  return true;
}

bool current_user_identity(napi_env env, std::wstring* output) {
  ULONG length = 0;
  if (GetUserNameExW(NameSamCompatible, nullptr, &length) || GetLastError() != ERROR_MORE_DATA || length == 0) {
    throw_windows_error(env, "WINDOWS_CORE_SERVICE_IDENTITY_FAILED", "current user", GetLastError());
    return false;
  }
  std::vector<wchar_t> buffer(length);
  if (!GetUserNameExW(NameSamCompatible, buffer.data(), &length)) {
    throw_windows_error(env, "WINDOWS_CORE_SERVICE_IDENTITY_FAILED", "current user", GetLastError());
    return false;
  }
  output->assign(buffer.data());
  return true;
}

bool matches_current_user_identity(napi_env env, const std::wstring& identity, bool* matches) {
  std::vector<BYTE> expected;
  if (!current_windows_user_sid(env, "current Task Scheduler user", "WINDOWS_CORE_SERVICE_IDENTITY_FAILED", &expected))
    return false;

  PSID converted = nullptr;
  if (ConvertStringSidToSidW(identity.c_str(), &converted)) {
    *matches = IsValidSid(converted) && EqualSid(expected.data(), converted);
    LocalFree(converted);
    return true;
  }

  DWORD sid_bytes = 0;
  DWORD domain_characters = 0;
  SID_NAME_USE sid_use = SidTypeUnknown;
  LookupAccountNameW(nullptr, identity.c_str(), nullptr, &sid_bytes, nullptr, &domain_characters, &sid_use);
  if (GetLastError() != ERROR_INSUFFICIENT_BUFFER || sid_bytes == 0) {
    *matches = false;
    return true;
  }
  std::vector<BYTE> actual(sid_bytes);
  std::vector<wchar_t> domain(domain_characters);
  if (!LookupAccountNameW(nullptr, identity.c_str(), actual.data(), &sid_bytes,
                          domain.empty() ? nullptr : domain.data(), &domain_characters, &sid_use)) {
    const DWORD error = GetLastError();
    if (error == ERROR_NONE_MAPPED) {
      *matches = false;
      return true;
    }
    throw_windows_error(env, "WINDOWS_CORE_SERVICE_IDENTITY_FAILED", "Task Scheduler principal", error);
    return false;
  }
  *matches = IsValidSid(actual.data()) && EqualSid(expected.data(), actual.data());
  return true;
}

bool is_current_user_task(napi_env env, const WindowsTaskDescription& task, const std::string& definition_ref) {
  if (!task.principal_current_user) {
    throw_error(env, "WINDOWS_CORE_SERVICE_FOREIGN_DEFINITION",
                "refusing to manage a task owned by another Windows user: " + definition_ref);
    return false;
  }
  return true;
}

bool bstr_to_utf8(napi_env env, BSTR value, std::string* output) {
  return wide_to_utf8(env, value == nullptr ? std::wstring() : std::wstring(value, SysStringLen(value)), output);
}

bool describe_task(napi_env env, const std::string& definition_ref, IRegisteredTask* task,
                   WindowsTaskDescription* output) {
  ComPointer<ITaskDefinition> definition;
  HRESULT result = task->get_Definition(definition.out());
  if (FAILED(result))
    return task_error(env, "WINDOWS_CORE_SERVICE_QUERY_FAILED", definition_ref, result);
  ComPointer<IPrincipal> principal;
  result = definition.get()->get_Principal(principal.out());
  if (FAILED(result))
    return task_error(env, "WINDOWS_CORE_SERVICE_QUERY_FAILED", definition_ref, result);
  BSTR user_identity = nullptr;
  result = principal.get()->get_UserId(&user_identity);
  const bool identity_ok = SUCCEEDED(result) && user_identity != nullptr && SysStringLen(user_identity) > 0;
  if (identity_ok)
    output->user_identity.assign(user_identity, SysStringLen(user_identity));
  if (user_identity != nullptr)
    SysFreeString(user_identity);
  if (!identity_ok) {
    throw_error(env, "WINDOWS_CORE_SERVICE_FOREIGN_DEFINITION", "Task does not name a per-user Sapilume principal");
    return false;
  }
  if (!matches_current_user_identity(env, output->user_identity, &output->principal_current_user))
    return false;
  TASK_LOGON_TYPE logon_type = TASK_LOGON_NONE;
  result = principal.get()->get_LogonType(&logon_type);
  if (FAILED(result))
    return task_error(env, "WINDOWS_CORE_SERVICE_QUERY_FAILED", definition_ref, result);
  output->interactive_token_logon = logon_type == TASK_LOGON_INTERACTIVE_TOKEN;
  TASK_RUNLEVEL_TYPE run_level = TASK_RUNLEVEL_LUA;
  result = principal.get()->get_RunLevel(&run_level);
  if (FAILED(result))
    return task_error(env, "WINDOWS_CORE_SERVICE_QUERY_FAILED", definition_ref, result);
  output->least_privilege_run_level = run_level == TASK_RUNLEVEL_LUA;
  BSTR metadata = nullptr;
  result = definition.get()->get_Data(&metadata);
  if (FAILED(result))
    return task_error(env, "WINDOWS_CORE_SERVICE_QUERY_FAILED", definition_ref, result);
  const bool metadata_ok = bstr_to_utf8(env, metadata, &output->metadata);
  if (metadata != nullptr)
    SysFreeString(metadata);
  if (!metadata_ok)
    return false;
  ComPointer<ITaskSettings> settings;
  result = definition.get()->get_Settings(settings.out());
  if (FAILED(result))
    return task_error(env, "WINDOWS_CORE_SERVICE_QUERY_FAILED", definition_ref, result);
  BSTR execution_time_limit = nullptr;
  result = settings.get()->get_ExecutionTimeLimit(&execution_time_limit);
  const bool execution_time_limit_ok =
      SUCCEEDED(result) && bstr_to_utf8(env, execution_time_limit, &output->execution_time_limit);
  if (execution_time_limit != nullptr)
    SysFreeString(execution_time_limit);
  if (!execution_time_limit_ok)
    return task_error(env, "WINDOWS_CORE_SERVICE_QUERY_FAILED", definition_ref, result);
  result = settings.get()->get_MultipleInstances(&output->multiple_instances);
  if (FAILED(result))
    return task_error(env, "WINDOWS_CORE_SERVICE_QUERY_FAILED", definition_ref, result);
  VARIANT_BOOL boolean_value = VARIANT_FALSE;
  result = settings.get()->get_Enabled(&boolean_value);
  if (SUCCEEDED(result))
    output->task_enabled = boolean_value == VARIANT_TRUE;
  if (SUCCEEDED(result))
    result = settings.get()->get_AllowDemandStart(&boolean_value);
  if (SUCCEEDED(result))
    output->allow_demand_start = boolean_value == VARIANT_TRUE;
  if (SUCCEEDED(result))
    result = settings.get()->get_StartWhenAvailable(&boolean_value);
  if (SUCCEEDED(result))
    output->start_when_available = boolean_value == VARIANT_TRUE;
  if (SUCCEEDED(result))
    result = settings.get()->get_DisallowStartIfOnBatteries(&boolean_value);
  if (SUCCEEDED(result))
    output->disallow_start_if_on_batteries = boolean_value == VARIANT_TRUE;
  if (SUCCEEDED(result))
    result = settings.get()->get_StopIfGoingOnBatteries(&boolean_value);
  if (SUCCEEDED(result))
    output->stop_if_going_on_batteries = boolean_value == VARIANT_TRUE;
  if (SUCCEEDED(result))
    result = settings.get()->get_RunOnlyIfIdle(&boolean_value);
  if (SUCCEEDED(result))
    output->run_only_if_idle = boolean_value == VARIANT_TRUE;
  if (SUCCEEDED(result))
    result = settings.get()->get_RunOnlyIfNetworkAvailable(&boolean_value);
  if (SUCCEEDED(result))
    output->run_only_if_network_available = boolean_value == VARIANT_TRUE;
  if (SUCCEEDED(result))
    result = settings.get()->get_WakeToRun(&boolean_value);
  if (SUCCEEDED(result))
    output->wake_to_run = boolean_value == VARIANT_TRUE;
  if (SUCCEEDED(result))
    result = settings.get()->get_AllowHardTerminate(&boolean_value);
  if (SUCCEEDED(result))
    output->allow_hard_terminate = boolean_value == VARIANT_TRUE;
  if (SUCCEEDED(result))
    result = settings.get()->get_Hidden(&boolean_value);
  if (SUCCEEDED(result))
    output->task_hidden = boolean_value == VARIANT_TRUE;
  if (FAILED(result))
    return task_error(env, "WINDOWS_CORE_SERVICE_QUERY_FAILED", definition_ref, result);
  ComPointer<ITriggerCollection> triggers;
  result = definition.get()->get_Triggers(triggers.out());
  LONG trigger_count = 0;
  if (SUCCEEDED(result))
    result = triggers.get()->get_Count(&trigger_count);
  if (FAILED(result))
    return task_error(env, "WINDOWS_CORE_SERVICE_QUERY_FAILED", definition_ref, result);
  if (trigger_count == 1) {
    ComPointer<ITrigger> trigger;
    result = triggers.get()->get_Item(1, trigger.out());
    ComPointer<ILogonTrigger> logon_trigger;
    if (SUCCEEDED(result))
      result = trigger.get()->QueryInterface(IID_ILogonTrigger, reinterpret_cast<void**>(logon_trigger.out()));
    if (SUCCEEDED(result)) {
      BSTR trigger_user = nullptr;
      result = logon_trigger.get()->get_UserId(&trigger_user);
      std::wstring trigger_identity;
      const bool trigger_identity_present =
          SUCCEEDED(result) && trigger_user != nullptr && SysStringLen(trigger_user) > 0;
      if (trigger_identity_present)
        trigger_identity.assign(trigger_user, SysStringLen(trigger_user));
      if (trigger_user != nullptr)
        SysFreeString(trigger_user);
      bool trigger_current_user = false;
      if (trigger_identity_present && !matches_current_user_identity(env, trigger_identity, &trigger_current_user))
        return false;
      VARIANT_BOOL trigger_enabled = VARIANT_FALSE;
      if (SUCCEEDED(result))
        result = trigger.get()->get_Enabled(&trigger_enabled);
      if (SUCCEEDED(result))
        output->single_current_user_logon_trigger =
            trigger_identity_present && trigger_current_user && trigger_enabled == VARIANT_TRUE;
      BSTR trigger_delay = nullptr;
      if (SUCCEEDED(result))
        result = logon_trigger.get()->get_Delay(&trigger_delay);
      std::string trigger_delay_text;
      const bool trigger_delay_ok = SUCCEEDED(result) && bstr_to_utf8(env, trigger_delay, &trigger_delay_text);
      if (trigger_delay != nullptr)
        SysFreeString(trigger_delay);
      if (!trigger_delay_ok)
        return false;
      output->zero_delay_logon_trigger = trigger_delay_text.empty() || trigger_delay_text == "PT0S";
      BSTR trigger_limit = nullptr;
      result = trigger.get()->get_ExecutionTimeLimit(&trigger_limit);
      std::string trigger_limit_text;
      const bool trigger_limit_ok = SUCCEEDED(result) && bstr_to_utf8(env, trigger_limit, &trigger_limit_text);
      if (trigger_limit != nullptr)
        SysFreeString(trigger_limit);
      if (!trigger_limit_ok)
        return false;
      output->unbounded_logon_trigger = trigger_limit_text == "PT0S";
      BSTR start_boundary = nullptr;
      BSTR end_boundary = nullptr;
      result = trigger.get()->get_StartBoundary(&start_boundary);
      std::string start_boundary_text;
      const bool start_boundary_ok = SUCCEEDED(result) && bstr_to_utf8(env, start_boundary, &start_boundary_text);
      if (start_boundary != nullptr)
        SysFreeString(start_boundary);
      if (!start_boundary_ok)
        return false;
      output->no_logon_trigger_start_boundary = start_boundary_text.empty();
      result = trigger.get()->get_EndBoundary(&end_boundary);
      std::string end_boundary_text;
      const bool end_boundary_ok = SUCCEEDED(result) && bstr_to_utf8(env, end_boundary, &end_boundary_text);
      if (end_boundary != nullptr)
        SysFreeString(end_boundary);
      if (!end_boundary_ok)
        return false;
      output->no_logon_trigger_end_boundary = end_boundary_text.empty();
      ComPointer<IRepetitionPattern> repetition;
      result = trigger.get()->get_Repetition(repetition.out());
      if (SUCCEEDED(result) && repetition.get() != nullptr) {
        BSTR interval = nullptr;
        BSTR duration = nullptr;
        VARIANT_BOOL stop_at_duration_end = VARIANT_FALSE;
        result = repetition.get()->get_Interval(&interval);
        std::string interval_text;
        const bool interval_ok = SUCCEEDED(result) && bstr_to_utf8(env, interval, &interval_text);
        if (interval != nullptr)
          SysFreeString(interval);
        if (!interval_ok)
          return false;
        result = repetition.get()->get_Duration(&duration);
        std::string duration_text;
        const bool duration_ok = SUCCEEDED(result) && bstr_to_utf8(env, duration, &duration_text);
        if (duration != nullptr)
          SysFreeString(duration);
        if (!duration_ok)
          return false;
        result = repetition.get()->get_StopAtDurationEnd(&stop_at_duration_end);
        if (SUCCEEDED(result))
          output->no_logon_trigger_repetition =
              interval_text.empty() && duration_text.empty() && stop_at_duration_end == VARIANT_FALSE;
      } else if (SUCCEEDED(result)) {
        output->no_logon_trigger_repetition = true;
      }
    }
    if (FAILED(result) && result != E_NOINTERFACE) {
      return task_error(env, "WINDOWS_CORE_SERVICE_QUERY_FAILED", definition_ref, result);
    }
  }
  ComPointer<IActionCollection> actions;
  result = definition.get()->get_Actions(actions.out());
  if (FAILED(result))
    return task_error(env, "WINDOWS_CORE_SERVICE_QUERY_FAILED", definition_ref, result);
  LONG count = 0;
  result = actions.get()->get_Count(&count);
  if (FAILED(result) || count != 1) {
    throw_error(env, "WINDOWS_CORE_SERVICE_FOREIGN_DEFINITION", "Task does not have exactly one Sapilume action");
    return false;
  }
  ComPointer<IAction> action;
  result = actions.get()->get_Item(1, action.out());
  if (FAILED(result))
    return task_error(env, "WINDOWS_CORE_SERVICE_QUERY_FAILED", definition_ref, result);
  ComPointer<IExecAction> executable;
  result = action.get()->QueryInterface(IID_IExecAction, reinterpret_cast<void**>(executable.out()));
  if (FAILED(result)) {
    throw_error(env, "WINDOWS_CORE_SERVICE_FOREIGN_DEFINITION", "Task action is not an executable action");
    return false;
  }
  BSTR program = nullptr;
  BSTR arguments = nullptr;
  BSTR directory = nullptr;
  result = executable.get()->get_Path(&program);
  if (SUCCEEDED(result))
    result = executable.get()->get_Arguments(&arguments);
  if (SUCCEEDED(result))
    result = executable.get()->get_WorkingDirectory(&directory);
  const bool values_ok = SUCCEEDED(result) && bstr_to_utf8(env, program, &output->program) &&
                         bstr_to_utf8(env, arguments, &output->arguments) &&
                         bstr_to_utf8(env, directory, &output->working_directory);
  if (program != nullptr)
    SysFreeString(program);
  if (arguments != nullptr)
    SysFreeString(arguments);
  if (directory != nullptr)
    SysFreeString(directory);
  if (!values_ok)
    return task_error(env, "WINDOWS_CORE_SERVICE_QUERY_FAILED", definition_ref, result);
  TASK_STATE state = TASK_STATE_UNKNOWN;
  result = task->get_State(&state);
  if (FAILED(result))
    return task_error(env, "WINDOWS_CORE_SERVICE_QUERY_FAILED", definition_ref, result);
  if (state != TASK_STATE_RUNNING)
    return true;
  ComPointer<IRunningTaskCollection> running;
  result = task->GetInstances(0, running.out());
  if (FAILED(result))
    return task_error(env, "WINDOWS_CORE_SERVICE_QUERY_FAILED", definition_ref, result);
  LONG running_count = 0;
  result = running.get()->get_Count(&running_count);
  if (FAILED(result))
    return task_error(env, "WINDOWS_CORE_SERVICE_QUERY_FAILED", definition_ref, result);
  if (running_count == 0)
    return true;
  VARIANT running_index;
  VariantInit(&running_index);
  running_index.vt = VT_I4;
  running_index.lVal = 1;
  ComPointer<IRunningTask> instance;
  result = running.get()->get_Item(running_index, instance.out());
  if (FAILED(result))
    return task_error(env, "WINDOWS_CORE_SERVICE_QUERY_FAILED", definition_ref, result);
  result = instance.get()->get_EnginePID(&output->pid);
  return SUCCEEDED(result) || task_error(env, "WINDOWS_CORE_SERVICE_QUERY_FAILED", definition_ref, result);
}

bool exact_task(const WindowsTaskDescription& actual, const std::string& program, const std::string& arguments,
                const std::string& working_directory, const std::string& metadata) {
  return actual.program == program && actual.arguments == arguments && actual.working_directory == working_directory &&
         actual.metadata == metadata && actual.execution_time_limit == "PT0S" &&
         actual.multiple_instances == TASK_INSTANCES_IGNORE_NEW && actual.principal_current_user &&
         actual.interactive_token_logon && actual.least_privilege_run_level && actual.task_enabled &&
         actual.allow_demand_start && actual.start_when_available && !actual.disallow_start_if_on_batteries &&
         !actual.stop_if_going_on_batteries && !actual.run_only_if_idle && !actual.run_only_if_network_available &&
         !actual.wake_to_run && actual.allow_hard_terminate && !actual.task_hidden &&
         actual.single_current_user_logon_trigger && actual.zero_delay_logon_trigger &&
         actual.unbounded_logon_trigger && actual.no_logon_trigger_start_boundary &&
         actual.no_logon_trigger_end_boundary && actual.no_logon_trigger_repetition;
}

bool native_task_arguments(napi_env env, napi_callback_info info, size_t expected, std::vector<std::string>* values) {
  napi_value args[9];
  size_t count = expected;
  napi_get_cb_info(env, info, &count, args, nullptr, nullptr);
  if (count != expected) {
    throw_error(env, "WINDOWS_CORE_SERVICE_INVALID", "invalid Windows Core service arguments");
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

napi_value windows_describe_core_task(napi_env env, napi_callback_info info) {
  std::vector<std::string> values;
  if (!native_task_arguments(env, info, 1, &values))
    return nullptr;
  ComApartment apartment;
  if (FAILED(apartment.result()) && apartment.result() != RPC_E_CHANGED_MODE) {
    return task_error(env, "WINDOWS_CORE_SERVICE_UNAVAILABLE", values[0], apartment.result()), nullptr;
  }
  ComPointer<ITaskService> service;
  ComPointer<ITaskFolder> root;
  if (!connected_task_root(env, values[0], &service, &root))
    return nullptr;
  ComPointer<IRegisteredTask> task;
  bool exists = false;
  if (!task_by_ref(env, root.get(), values[0], &task, &exists))
    return nullptr;
  if (!exists) {
    napi_value result;
    napi_get_null(env, &result);
    return result;
  }
  WindowsTaskDescription description;
  if (!describe_task(env, values[0], task.get(), &description))
    return nullptr;
  napi_value result;
  napi_create_object(env, &result);
  napi_value value;
  napi_create_string_utf8(env, description.program.data(), description.program.size(), &value);
  napi_set_named_property(env, result, "program", value);
  napi_create_string_utf8(env, description.arguments.data(), description.arguments.size(), &value);
  napi_set_named_property(env, result, "arguments", value);
  napi_create_string_utf8(env, description.working_directory.data(), description.working_directory.size(), &value);
  napi_set_named_property(env, result, "workingDirectory", value);
  napi_create_string_utf8(env, description.metadata.data(), description.metadata.size(), &value);
  napi_set_named_property(env, result, "metadata", value);
  napi_create_string_utf8(env, description.execution_time_limit.data(), description.execution_time_limit.size(),
                          &value);
  napi_set_named_property(env, result, "executionTimeLimit", value);
  napi_create_int32(env, static_cast<int32_t>(description.multiple_instances), &value);
  napi_set_named_property(env, result, "multipleInstances", value);
  napi_get_boolean(env, description.principal_current_user, &value);
  napi_set_named_property(env, result, "principalCurrentUser", value);
  napi_get_boolean(env, description.interactive_token_logon, &value);
  napi_set_named_property(env, result, "interactiveTokenLogon", value);
  napi_get_boolean(env, description.least_privilege_run_level, &value);
  napi_set_named_property(env, result, "leastPrivilegeRunLevel", value);
  napi_get_boolean(env, description.task_enabled, &value);
  napi_set_named_property(env, result, "taskEnabled", value);
  napi_get_boolean(env, description.allow_demand_start, &value);
  napi_set_named_property(env, result, "allowDemandStart", value);
  napi_get_boolean(env, description.start_when_available, &value);
  napi_set_named_property(env, result, "startWhenAvailable", value);
  napi_get_boolean(env, description.disallow_start_if_on_batteries, &value);
  napi_set_named_property(env, result, "disallowStartIfOnBatteries", value);
  napi_get_boolean(env, description.stop_if_going_on_batteries, &value);
  napi_set_named_property(env, result, "stopIfGoingOnBatteries", value);
  napi_get_boolean(env, description.run_only_if_idle, &value);
  napi_set_named_property(env, result, "runOnlyIfIdle", value);
  napi_get_boolean(env, description.run_only_if_network_available, &value);
  napi_set_named_property(env, result, "runOnlyIfNetworkAvailable", value);
  napi_get_boolean(env, description.wake_to_run, &value);
  napi_set_named_property(env, result, "wakeToRun", value);
  napi_get_boolean(env, description.allow_hard_terminate, &value);
  napi_set_named_property(env, result, "allowHardTerminate", value);
  napi_get_boolean(env, description.task_hidden, &value);
  napi_set_named_property(env, result, "taskHidden", value);
  napi_get_boolean(env, description.single_current_user_logon_trigger, &value);
  napi_set_named_property(env, result, "singleCurrentUserLogonTrigger", value);
  napi_get_boolean(env, description.zero_delay_logon_trigger, &value);
  napi_set_named_property(env, result, "zeroDelayLogonTrigger", value);
  napi_get_boolean(env, description.unbounded_logon_trigger, &value);
  napi_set_named_property(env, result, "unboundedLogonTrigger", value);
  napi_get_boolean(env, description.no_logon_trigger_start_boundary, &value);
  napi_set_named_property(env, result, "noLogonTriggerStartBoundary", value);
  napi_get_boolean(env, description.no_logon_trigger_end_boundary, &value);
  napi_set_named_property(env, result, "noLogonTriggerEndBoundary", value);
  napi_get_boolean(env, description.no_logon_trigger_repetition, &value);
  napi_set_named_property(env, result, "noLogonTriggerRepetition", value);
  if (description.pid == 0)
    napi_get_null(env, &value);
  else
    napi_create_uint32(env, description.pid, &value);
  napi_set_named_property(env, result, "pid", value);
  return result;
}

bool populate_task_definition(napi_env env, const std::vector<std::string>& values, ITaskService* service,
                              const std::string& ref) {
  ComPointer<ITaskDefinition> definition;
  HRESULT result = service->NewTask(0, definition.out());
  if (FAILED(result))
    return task_error(env, "WINDOWS_CORE_SERVICE_INSTALL_FAILED", ref, result);
  std::wstring metadata;
  if (!utf8_to_wide(env, values[4], &metadata))
    return false;
  const Bstr metadata_bstr(metadata);
  result = definition.get()->put_Data(metadata_bstr.get());
  if (FAILED(result))
    return task_error(env, "WINDOWS_CORE_SERVICE_INSTALL_FAILED", ref, result);
  std::wstring user_identity;
  if (!current_user_identity(env, &user_identity))
    return false;
  const Bstr user_identity_bstr(user_identity);
  ComPointer<IPrincipal> principal;
  result = definition.get()->get_Principal(principal.out());
  if (SUCCEEDED(result))
    result = principal.get()->put_UserId(user_identity_bstr.get());
  if (SUCCEEDED(result))
    result = principal.get()->put_LogonType(TASK_LOGON_INTERACTIVE_TOKEN);
  if (SUCCEEDED(result))
    result = principal.get()->put_RunLevel(TASK_RUNLEVEL_LUA);
  if (FAILED(result))
    return task_error(env, "WINDOWS_CORE_SERVICE_INSTALL_FAILED", ref, result);
  ComPointer<ITaskSettings> settings;
  result = definition.get()->get_Settings(settings.out());
  if (SUCCEEDED(result))
    result = settings.get()->put_Enabled(VARIANT_TRUE);
  if (SUCCEEDED(result))
    result = settings.get()->put_AllowDemandStart(VARIANT_TRUE);
  if (SUCCEEDED(result))
    result = settings.get()->put_StartWhenAvailable(VARIANT_TRUE);
  if (SUCCEEDED(result))
    result = settings.get()->put_DisallowStartIfOnBatteries(VARIANT_FALSE);
  if (SUCCEEDED(result))
    result = settings.get()->put_StopIfGoingOnBatteries(VARIANT_FALSE);
  if (SUCCEEDED(result))
    result = settings.get()->put_RunOnlyIfIdle(VARIANT_FALSE);
  if (SUCCEEDED(result))
    result = settings.get()->put_RunOnlyIfNetworkAvailable(VARIANT_FALSE);
  if (SUCCEEDED(result))
    result = settings.get()->put_WakeToRun(VARIANT_FALSE);
  if (SUCCEEDED(result))
    result = settings.get()->put_AllowHardTerminate(VARIANT_TRUE);
  if (SUCCEEDED(result))
    result = settings.get()->put_Hidden(VARIANT_FALSE);
  if (SUCCEEDED(result))
    result = settings.get()->put_MultipleInstances(TASK_INSTANCES_IGNORE_NEW);
  const Bstr execution_time_limit(L"PT0S");
  if (SUCCEEDED(result))
    result = settings.get()->put_ExecutionTimeLimit(execution_time_limit.get());
  if (FAILED(result))
    return task_error(env, "WINDOWS_CORE_SERVICE_INSTALL_FAILED", ref, result);
  ComPointer<ITriggerCollection> triggers;
  result = definition.get()->get_Triggers(triggers.out());
  ComPointer<ITrigger> trigger;
  if (SUCCEEDED(result))
    result = triggers.get()->Create(TASK_TRIGGER_LOGON, trigger.out());
  ComPointer<ILogonTrigger> logon_trigger;
  if (SUCCEEDED(result))
    result = trigger.get()->QueryInterface(IID_ILogonTrigger, reinterpret_cast<void**>(logon_trigger.out()));
  if (SUCCEEDED(result))
    result = logon_trigger.get()->put_UserId(user_identity_bstr.get());
  if (SUCCEEDED(result))
    result = trigger.get()->put_Enabled(VARIANT_TRUE);
  const Bstr trigger_time_limit(L"PT0S");
  if (SUCCEEDED(result))
    result = trigger.get()->put_ExecutionTimeLimit(trigger_time_limit.get());
  const Bstr trigger_delay(L"PT0S");
  if (SUCCEEDED(result))
    result = logon_trigger.get()->put_Delay(trigger_delay.get());
  if (FAILED(result))
    return task_error(env, "WINDOWS_CORE_SERVICE_INSTALL_FAILED", ref, result);
  ComPointer<IActionCollection> actions;
  result = definition.get()->get_Actions(actions.out());
  ComPointer<IAction> action;
  if (SUCCEEDED(result))
    result = actions.get()->Create(TASK_ACTION_EXEC, action.out());
  ComPointer<IExecAction> executable;
  if (SUCCEEDED(result))
    result = action.get()->QueryInterface(IID_IExecAction, reinterpret_cast<void**>(executable.out()));
  std::wstring program;
  std::wstring arguments;
  std::wstring working_directory;
  if (SUCCEEDED(result) && (!utf8_to_wide(env, values[1], &program) || !utf8_to_wide(env, values[2], &arguments) ||
                            !utf8_to_wide(env, values[3], &working_directory)))
    return false;
  const Bstr program_bstr(program);
  const Bstr arguments_bstr(arguments);
  const Bstr directory_bstr(working_directory);
  if (SUCCEEDED(result))
    result = executable.get()->put_Path(program_bstr.get());
  if (SUCCEEDED(result))
    result = executable.get()->put_Arguments(arguments_bstr.get());
  if (SUCCEEDED(result))
    result = executable.get()->put_WorkingDirectory(directory_bstr.get());
  if (FAILED(result))
    return task_error(env, "WINDOWS_CORE_SERVICE_INSTALL_FAILED", ref, result);
  ComPointer<ITaskFolder> root;
  const Bstr root_name(L"\\");
  result = service->GetFolder(root_name.get(), root.out());
  if (FAILED(result))
    return task_error(env, "WINDOWS_CORE_SERVICE_INSTALL_FAILED", ref, result);
  std::wstring task_name;
  if (!task_leaf(env, values[0], &task_name))
    return false;
  const Bstr task_bstr(task_name);
  VARIANT user;
  VariantInit(&user);
  user.vt = VT_BSTR;
  user.bstrVal = user_identity_bstr.get();
  VARIANT empty;
  VariantInit(&empty);
  ComPointer<IRegisteredTask> registered;
  const LONG creation_flags = values.size() == 5 ? TASK_CREATE : TASK_CREATE_OR_UPDATE;
  result = root.get()->RegisterTaskDefinition(task_bstr.get(), definition.get(), creation_flags, user, empty,
                                              TASK_LOGON_INTERACTIVE_TOKEN, empty, registered.out());
  return SUCCEEDED(result) || task_error(env, "WINDOWS_CORE_SERVICE_INSTALL_FAILED", ref, result);
}

} // namespace sapilume::secure_files

#endif
