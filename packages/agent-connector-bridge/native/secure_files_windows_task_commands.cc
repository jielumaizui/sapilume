#include "secure_files_windows_task_internal.h"

#ifdef _WIN32

namespace sapilume::secure_files {

napi_value windows_install_core_task(napi_env env, napi_callback_info info) {
  std::vector<std::string> values;
  if (!windows_string_arguments(env, info, 5, "WINDOWS_CORE_SERVICE_INVALID", &values))
    return nullptr;
  ComApartment apartment;
  if (FAILED(apartment.result()) && apartment.result() != RPC_E_CHANGED_MODE) {
    return task_error(env, "WINDOWS_CORE_SERVICE_UNAVAILABLE", values[0], apartment.result()), nullptr;
  }
  ComPointer<ITaskService> service;
  ComPointer<ITaskFolder> root;
  if (!connected_task_root(env, values[0], &service, &root))
    return nullptr;
  WindowsMutexLock lock;
  if (!lock.acquire(env, kCoreTaskMutationMutex, "WINDOWS_CORE_SERVICE_LOCK_FAILED", "Core task mutation lock"))
    return nullptr;
  ComPointer<IRegisteredTask> existing;
  bool exists = false;
  if (!task_by_ref(env, root.get(), values[0], &existing, &exists))
    return nullptr;
  if (exists) {
    throw_error(env, "WINDOWS_CORE_SERVICE_ALREADY_EXISTS", "refusing to overwrite an existing same-name task");
    return nullptr;
  }
  if (!populate_task_definition(env, values, service.get(), values[0]))
    return nullptr;
  napi_value result;
  napi_get_undefined(env, &result);
  return result;
}

napi_value windows_replace_core_task_if_exact(napi_env env, napi_callback_info info) {
  std::vector<std::string> values;
  if (!windows_string_arguments(env, info, 9, "WINDOWS_CORE_SERVICE_INVALID", &values))
    return nullptr;
  ComApartment apartment;
  if (FAILED(apartment.result()) && apartment.result() != RPC_E_CHANGED_MODE) {
    return task_error(env, "WINDOWS_CORE_SERVICE_UNAVAILABLE", values[0], apartment.result()), nullptr;
  }
  ComPointer<ITaskService> service;
  ComPointer<ITaskFolder> root;
  if (!connected_task_root(env, values[0], &service, &root))
    return nullptr;
  WindowsMutexLock lock;
  if (!lock.acquire(env, kCoreTaskMutationMutex, "WINDOWS_CORE_SERVICE_LOCK_FAILED", "Core task mutation lock"))
    return nullptr;
  ComPointer<IRegisteredTask> existing;
  bool exists = false;
  if (!task_by_ref(env, root.get(), values[0], &existing, &exists))
    return nullptr;
  if (!exists) {
    throw_error(env, "WINDOWS_CORE_SERVICE_CHANGED_DURING_REPAIR", "Core task disappeared during repair");
    return nullptr;
  }
  WindowsTaskDescription actual;
  if (!describe_task(env, values[0], existing.get(), &actual) || !is_current_user_task(env, actual, values[0]))
    return nullptr;
  if (actual.program != values[1] || actual.arguments != values[2] || actual.working_directory != values[3] ||
      actual.metadata != values[4]) {
    throw_error(env, "WINDOWS_CORE_SERVICE_CHANGED_DURING_REPAIR",
                "Core task changed during compare-and-replace repair");
    return nullptr;
  }
  std::vector<std::string> replacement{values[0], values[5], values[6], values[7], values[8], "replace"};
  if (!populate_task_definition(env, replacement, service.get(), values[0]))
    return nullptr;
  napi_value result;
  napi_get_undefined(env, &result);
  return result;
}

napi_value windows_run_core_task(napi_env env, napi_callback_info info) {
  std::vector<std::string> values;
  if (!windows_string_arguments(env, info, 5, "WINDOWS_CORE_SERVICE_INVALID", &values))
    return nullptr;
  ComApartment apartment;
  if (FAILED(apartment.result()) && apartment.result() != RPC_E_CHANGED_MODE) {
    return task_error(env, "WINDOWS_CORE_SERVICE_UNAVAILABLE", values[0], apartment.result()), nullptr;
  }
  ComPointer<ITaskService> service;
  ComPointer<ITaskFolder> root;
  if (!connected_task_root(env, values[0], &service, &root))
    return nullptr;
  WindowsMutexLock lock;
  if (!lock.acquire(env, kCoreTaskMutationMutex, "WINDOWS_CORE_SERVICE_LOCK_FAILED", "Core task mutation lock"))
    return nullptr;
  ComPointer<IRegisteredTask> task;
  bool exists = false;
  if (!task_by_ref(env, root.get(), values[0], &task, &exists))
    return nullptr;
  if (!exists) {
    throw_error(env, "WINDOWS_CORE_SERVICE_MISSING", "Sapilume Core task is not registered");
    return nullptr;
  }
  WindowsTaskDescription actual;
  if (!describe_task(env, values[0], task.get(), &actual) || !is_current_user_task(env, actual, values[0]))
    return nullptr;
  if (!exact_task(actual, values[1], values[2], values[3], values[4])) {
    throw_error(env, "WINDOWS_CORE_SERVICE_FOREIGN_DEFINITION", "refusing to start a changed or foreign task");
    return nullptr;
  }
  VARIANT empty;
  VariantInit(&empty);
  ComPointer<IRunningTask> running;
  const HRESULT result = task.get()->Run(empty, running.out());
  if (FAILED(result))
    return task_error(env, "WINDOWS_CORE_SERVICE_START_FAILED", values[0], result), nullptr;
  napi_value value;
  napi_get_undefined(env, &value);
  return value;
}

napi_value windows_stop_core_task(napi_env env, napi_callback_info info) {
  std::vector<std::string> values;
  if (!windows_string_arguments(env, info, 5, "WINDOWS_CORE_SERVICE_INVALID", &values))
    return nullptr;
  ComApartment apartment;
  if (FAILED(apartment.result()) && apartment.result() != RPC_E_CHANGED_MODE) {
    return task_error(env, "WINDOWS_CORE_SERVICE_UNAVAILABLE", values[0], apartment.result()), nullptr;
  }
  ComPointer<ITaskService> service;
  ComPointer<ITaskFolder> root;
  if (!connected_task_root(env, values[0], &service, &root))
    return nullptr;
  WindowsMutexLock lock;
  if (!lock.acquire(env, kCoreTaskMutationMutex, "WINDOWS_CORE_SERVICE_LOCK_FAILED", "Core task mutation lock"))
    return nullptr;
  ComPointer<IRegisteredTask> task;
  bool exists = false;
  if (!task_by_ref(env, root.get(), values[0], &task, &exists))
    return nullptr;
  if (!exists) {
    napi_value value;
    napi_get_undefined(env, &value);
    return value;
  }
  WindowsTaskDescription actual;
  if (!describe_task(env, values[0], task.get(), &actual) || !is_current_user_task(env, actual, values[0]))
    return nullptr;
  if (!exact_task(actual, values[1], values[2], values[3], values[4])) {
    throw_error(env, "WINDOWS_CORE_SERVICE_FOREIGN_DEFINITION", "refusing to stop a changed or foreign task");
    return nullptr;
  }
  const HRESULT result = task.get()->Stop(0);
  if (FAILED(result))
    return task_error(env, "WINDOWS_CORE_SERVICE_STOP_FAILED", values[0], result), nullptr;
  napi_value value;
  napi_get_undefined(env, &value);
  return value;
}

napi_value windows_remove_core_task_if_exact(napi_env env, napi_callback_info info) {
  std::vector<std::string> values;
  if (!windows_string_arguments(env, info, 5, "WINDOWS_CORE_SERVICE_INVALID", &values))
    return nullptr;
  ComApartment apartment;
  if (FAILED(apartment.result()) && apartment.result() != RPC_E_CHANGED_MODE) {
    return task_error(env, "WINDOWS_CORE_SERVICE_UNAVAILABLE", values[0], apartment.result()), nullptr;
  }
  ComPointer<ITaskService> service;
  ComPointer<ITaskFolder> root;
  if (!connected_task_root(env, values[0], &service, &root))
    return nullptr;
  WindowsMutexLock lock;
  if (!lock.acquire(env, kCoreTaskMutationMutex, "WINDOWS_CORE_SERVICE_LOCK_FAILED", "Core task mutation lock"))
    return nullptr;
  ComPointer<IRegisteredTask> task;
  bool exists = false;
  if (!task_by_ref(env, root.get(), values[0], &task, &exists))
    return nullptr;
  if (!exists) {
    napi_value value;
    napi_get_undefined(env, &value);
    return value;
  }
  WindowsTaskDescription actual;
  if (!describe_task(env, values[0], task.get(), &actual))
    return nullptr;
  if (!is_current_user_task(env, actual, values[0]))
    return nullptr;
  if (!exact_task(actual, values[1], values[2], values[3], values[4])) {
    throw_error(env, "WINDOWS_CORE_SERVICE_FOREIGN_DEFINITION", "refusing to remove a changed or foreign task");
    return nullptr;
  }
  std::wstring task_name;
  if (!task_leaf(env, values[0], &task_name))
    return nullptr;
  const Bstr task_bstr(task_name);
  const HRESULT result = root.get()->DeleteTask(task_bstr.get(), 0);
  if (FAILED(result))
    return task_error(env, "WINDOWS_CORE_SERVICE_DELETE_FAILED", values[0], result), nullptr;
  napi_value value;
  napi_get_undefined(env, &value);
  return value;
}

} // namespace sapilume::secure_files

#endif
