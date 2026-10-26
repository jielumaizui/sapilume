#include <cerrno>
#include <climits>
#include <cmath>
#include <cstdint>
#include <cstdio>
#include <cstring>
#include <libproc.h>
#include <node_api.h>
#include <sys/resource.h>

// Isolated-Core measurement parent only. No Core IPC, child creation or RSS cache.
static napi_value fail(napi_env env, const char* code, const char* message) {
  napi_throw_error(env, code, message);
  return nullptr;
}

#define CHECK_NAPI(call)                                                                                               \
  do {                                                                                                                 \
    if ((call) != napi_ok)                                                                                             \
      return fail(env, "ERR_RSS_NAPI", #call);                                                                         \
  } while (0)

static napi_value snapshot(napi_env env, napi_callback_info callback) {
  size_t argc = 3;
  napi_value args[3];
  CHECK_NAPI(napi_get_cb_info(env, callback, &argc, args, nullptr, nullptr));
  if (argc < 1 || argc > 2)
    return fail(env, "ERR_RSS_ARGUMENT", "snapshot requires PID and optional birth token");
  napi_valuetype type;
  CHECK_NAPI(napi_typeof(env, args[0], &type));
  if (type != napi_number)
    return fail(env, "ERR_RSS_PID", "PID must be a positive integer");
  double pid_number;
  CHECK_NAPI(napi_get_value_double(env, args[0], &pid_number));
  if (!std::isfinite(pid_number) || pid_number <= 0 || pid_number > INT_MAX || std::floor(pid_number) != pid_number)
    return fail(env, "ERR_RSS_PID", "PID must fit positive pid_t");
  uint64_t expected_birth = 0;
  if (argc == 2) {
    CHECK_NAPI(napi_typeof(env, args[1], &type));
    if (type != napi_bigint)
      return fail(env, "ERR_RSS_BIRTH", "birth token must be a positive uint64 bigint");
    bool lossless = false;
    CHECK_NAPI(napi_get_value_bigint_uint64(env, args[1], &expected_birth, &lossless));
    if (!lossless || expected_birth == 0)
      return fail(env, "ERR_RSS_BIRTH", "birth token must be a positive uint64 bigint");
  }

  rusage_info_v0 usage{};
  errno = 0;
  int status = proc_pid_rusage(static_cast<int>(pid_number), RUSAGE_INFO_V0, reinterpret_cast<rusage_info_t*>(&usage));
  int saved_errno = errno;
  if (status != 0) {
    char message[160];
    snprintf(message, sizeof message, "proc_pid_rusage(%d) failed: errno=%d (%s)", static_cast<int>(pid_number),
             saved_errno, strerror(saved_errno));
    napi_value text, error, code, error_number;
    CHECK_NAPI(napi_create_string_utf8(env, message, NAPI_AUTO_LENGTH, &text));
    CHECK_NAPI(napi_create_string_utf8(env, "ERR_RSS_NATIVE", NAPI_AUTO_LENGTH, &code));
    CHECK_NAPI(napi_create_error(env, code, text, &error));
    CHECK_NAPI(napi_create_int32(env, saved_errno, &error_number));
    CHECK_NAPI(napi_set_named_property(env, error, "errno", error_number));
    CHECK_NAPI(napi_throw(env, error));
    return nullptr;
  }
  if (usage.ri_proc_start_abstime == 0)
    return fail(env, "ERR_RSS_IDENTITY", "kernel returned a zero birth token");
  if (usage.ri_proc_exit_abstime != 0)
    return fail(env, "ERR_RSS_EXITED", "kernel reports that the bound process exited");
  if (argc == 2 && usage.ri_proc_start_abstime != expected_birth)
    return fail(env, "ERR_RSS_IDENTITY", "process birth token differs from the bound child");
  if (usage.ri_resident_size > UINT64_C(9007199254740991))
    return fail(env, "ERR_RSS_RANGE", "resident bytes exceed the exact JS number range");

  napi_value result, resident, birth, exited;
  CHECK_NAPI(napi_create_object(env, &result));
  CHECK_NAPI(napi_create_double(env, static_cast<double>(usage.ri_resident_size), &resident));
  CHECK_NAPI(napi_create_bigint_uint64(env, usage.ri_proc_start_abstime, &birth));
  CHECK_NAPI(napi_create_bigint_uint64(env, usage.ri_proc_exit_abstime, &exited));
  CHECK_NAPI(napi_set_named_property(env, result, "residentBytes", resident));
  CHECK_NAPI(napi_set_named_property(env, result, "startAbstime", birth));
  CHECK_NAPI(napi_set_named_property(env, result, "exitAbstime", exited));
  return result;
}

static napi_value initialize(napi_env env, napi_value exports) {
  napi_value function;
  CHECK_NAPI(napi_create_function(env, "snapshot", NAPI_AUTO_LENGTH, snapshot, nullptr, &function));
  CHECK_NAPI(napi_set_named_property(env, exports, "snapshot", function));
  return exports;
}

NAPI_MODULE(NODE_GYP_MODULE_NAME, initialize)
