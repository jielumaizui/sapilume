#include <cstdlib>
#include <node_api.h>

// Only the trusted child calls this after guest disposal and the IPC send callback.
// OS process exit closes every inherited descriptor; Core still requires exit/close.
static napi_value ExitSuccess(napi_env, napi_callback_info) { std::_Exit(EXIT_SUCCESS); }

NAPI_MODULE_INIT() {
  napi_value function;
  if (napi_create_function(env, "exitSuccess", NAPI_AUTO_LENGTH, ExitSuccess, nullptr, &function) != napi_ok)
    return nullptr;
  if (napi_set_named_property(env, exports, "exitSuccess", function) != napi_ok)
    return nullptr;
  return exports;
}
