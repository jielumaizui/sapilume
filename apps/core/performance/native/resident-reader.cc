#include <cerrno>
#include <climits>
#include <cmath>
#include <cstdint>
#include <cstdio>
#include <cstring>
#include <node_api.h>
#ifdef _WIN32
#define NOMINMAX
#include <windows.h>

#include <psapi.h>
#include <tlhelp32.h>
#else
#include <libproc.h>
#include <sys/proc_info.h>
#include <sys/resource.h>
#endif

struct ResidentUsage {
  uint64_t residentBytes = 0;
  uint64_t birth = 0;
  uint64_t exited = 0;
};

#ifdef _WIN32
struct OwnedHandle {
  HANDLE value;
  ~OwnedHandle() {
    if (value != nullptr && value != INVALID_HANDLE_VALUE)
      CloseHandle(value);
  }
};
static uint64_t file_time(FILETIME time) {
  return (static_cast<uint64_t>(time.dwHighDateTime) << 32) | time.dwLowDateTime;
}
static int process_error() {
  const DWORD error = GetLastError();
  errno = error == ERROR_INVALID_PARAMETER ? ESRCH : error == ERROR_ACCESS_DENIED ? EACCES : EIO;
  return -1;
}
static int read_process_usage(int pid, ResidentUsage* usage) {
  OwnedHandle process{OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_VM_READ, FALSE, static_cast<DWORD>(pid))};
  if (process.value == nullptr)
    return process_error();
  FILETIME birth{}, exited{}, kernel{}, user{};
  if (!GetProcessTimes(process.value, &birth, &exited, &kernel, &user))
    return process_error();
  usage->birth = file_time(birth);
  usage->exited = file_time(exited);
  if (usage->exited != 0)
    return 0;
  PROCESS_MEMORY_COUNTERS counters{};
  counters.cb = sizeof counters;
  if (!GetProcessMemoryInfo(process.value, &counters, sizeof counters))
    return process_error();
  if (!GetProcessTimes(process.value, &birth, &exited, &kernel, &user))
    return process_error();
  usage->exited = file_time(exited);
  usage->residentBytes = static_cast<uint64_t>(counters.WorkingSetSize);
  return 0;
}
// Toolhelp owns one finite snapshot. We read memory only for descendants of the
// bound child; the host census is bounded and never used as cached RSS evidence.
static int read_child_pids(int parent, int* children, size_t bytes) {
  OwnedHandle census{CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0)};
  if (census.value == INVALID_HANDLE_VALUE)
    return process_error();
  PROCESSENTRY32 entry{};
  entry.dwSize = sizeof entry;
  if (!Process32First(census.value, &entry))
    return process_error();
  const size_t capacity = bytes / sizeof(int);
  size_t found = 0;
  for (size_t scanned = 0; scanned < 65536; ++scanned) {
    if (entry.th32ParentProcessID == static_cast<DWORD>(parent)) {
      if (entry.th32ProcessID > INT_MAX) {
        errno = ERANGE;
        return -1;
      }
      children[found++] = static_cast<int>(entry.th32ProcessID);
      if (found == capacity)
        return static_cast<int>(found);
    }
    if (!Process32Next(census.value, &entry)) {
      if (GetLastError() == ERROR_NO_MORE_FILES)
        return static_cast<int>(found);
      return process_error();
    }
  }
  errno = EOVERFLOW;
  return -1;
}
static int read_parent_pid(int pid) {
  OwnedHandle census{CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0)};
  if (census.value == INVALID_HANDLE_VALUE)
    return process_error();
  PROCESSENTRY32 entry{};
  entry.dwSize = sizeof entry;
  if (!Process32First(census.value, &entry))
    return process_error();
  for (size_t scanned = 0; scanned < 65536; ++scanned) {
    if (entry.th32ProcessID == static_cast<DWORD>(pid)) {
      if (entry.th32ParentProcessID > INT_MAX) {
        errno = ERANGE;
        return -1;
      }
      return static_cast<int>(entry.th32ParentProcessID);
    }
    if (!Process32Next(census.value, &entry)) {
      if (GetLastError() == ERROR_NO_MORE_FILES) {
        errno = ESRCH;
        return -1;
      }
      return process_error();
    }
  }
  errno = EOVERFLOW;
  return -1;
}

#else
static int read_process_usage(int pid, ResidentUsage* usage) {
  rusage_info_v0 native{};
  int result = proc_pid_rusage(pid, RUSAGE_INFO_V0, reinterpret_cast<rusage_info_t*>(&native));
  if (result != 0)
    return result;
  usage->residentBytes = native.ri_resident_size;
  usage->birth = native.ri_proc_start_abstime;
  usage->exited = native.ri_proc_exit_abstime;
  return 0;
}
static int read_child_pids(int parent, int* children, size_t bytes) {
  return proc_listchildpids(parent, children, static_cast<int>(bytes));
}
#endif

// External isolated-Core measurement. No Core IPC, child creation or RSS cache.
static napi_value fail(napi_env env, const char* code, const char* message) {
  napi_throw_error(env, code, message);
  return nullptr;
}

#define CHECK_NAPI(call)                                                                                               \
  do {                                                                                                                 \
    if ((call) != napi_ok)                                                                                             \
      return fail(env, "ERR_RSS_NAPI", #call);                                                                         \
  } while (0)

// Each traversal is a bounded external observation of the already-bound Core.
// No global process scan, background sampler, or last-value fallback is used.
static bool child_usage(napi_env env, int pid, int parent, ResidentUsage& usage, bool& live) {
  live = false;
#ifdef _WIN32
  errno = 0;
  if (read_process_usage(pid, &usage) != 0) {
    if (errno == ESRCH)
      return true;
    fail(env, "ERR_RSS_CHILD_NATIVE", "cannot read owned child resident memory");
    return false;
  }
  if (usage.exited != 0)
    return true;
  const int actual_parent = read_parent_pid(pid);
  if (actual_parent < 0 && errno == ESRCH)
    return true;
  ResidentUsage after{};
  errno = 0;
  const int after_status = read_process_usage(pid, &after);
  if ((after_status != 0 && errno == ESRCH) || (after_status == 0 && after.exited != 0))
    return true;
  if (usage.birth == 0 || actual_parent != parent || after_status != 0 || usage.birth != after.birth) {
    fail(env, "ERR_RSS_CHILD_IDENTITY", "owned child identity or parent changed during observation");
    return false;
  }
#else
  proc_bsdinfo before{};
  errno = 0;
  int bytes = proc_pidinfo(pid, PROC_PIDTBSDINFO, 0, &before, sizeof before);
  if (bytes == 0 && errno == ESRCH)
    return true;
  if (bytes != sizeof before) {
    fail(env, "ERR_RSS_CHILD_NATIVE", "cannot read owned child process identity");
    return false;
  }
  if (before.pbi_ppid != static_cast<uint32_t>(parent)) {
    fail(env, "ERR_RSS_CHILD_IDENTITY", "enumerated child no longer belongs to its observed parent");
    return false;
  }
  errno = 0;
  if (read_process_usage(pid, &usage) != 0) {
    if (errno == ESRCH)
      return true;
    fail(env, "ERR_RSS_CHILD_NATIVE", "cannot read owned child resident memory");
    return false;
  }
  if (usage.birth == 0) {
    fail(env, "ERR_RSS_CHILD_IDENTITY", "owned child has no kernel birth token");
    return false;
  }
  if (usage.exited != 0)
    return true;
  proc_bsdinfo after{};
  errno = 0;
  bytes = proc_pidinfo(pid, PROC_PIDTBSDINFO, 0, &after, sizeof after);
  if (bytes == 0 && errno == ESRCH)
    return true;
  if (bytes != sizeof after || before.pbi_pid != after.pbi_pid || before.pbi_ppid != after.pbi_ppid ||
      before.pbi_start_tvsec != after.pbi_start_tvsec || before.pbi_start_tvusec != after.pbi_start_tvusec) {
    fail(env, "ERR_RSS_CHILD_IDENTITY", "owned child identity changed during observation");
    return false;
  }
#endif
  live = true;
  return true;
}

static bool tree_resident(napi_env env, int root, const ResidentUsage& root_usage, uint64_t& child_bytes,
                          uint32_t& process_count) {
  constexpr size_t MAX_PROCESSES = 32;
  struct ObservedProcess {
    int pid;
    uint64_t birth;
  };
  ObservedProcess queue[MAX_PROCESSES] = {{root, root_usage.birth}};
  size_t count = 1;
  process_count = 1;
  child_bytes = 0;
  for (size_t next = 0; next < count; ++next) {
    ResidentUsage parent_usage{};
    errno = 0;
    int parent_status = read_process_usage(queue[next].pid, &parent_usage);
    if (next > 0 && ((parent_status != 0 && errno == ESRCH) || (parent_status == 0 && parent_usage.exited != 0)))
      continue;
    if (parent_status != 0 || parent_usage.birth != queue[next].birth) {
      fail(env, "ERR_RSS_CHILD_IDENTITY", "observed parent identity changed before enumeration");
      return false;
    }
    int children[MAX_PROCESSES + 1] = {};
    errno = 0;
    if (read_child_pids(queue[next].pid, children, sizeof children) < 0) {
      fail(env, "ERR_RSS_CHILD_NATIVE", "owned child enumeration failed");
      return false;
    }
    for (int child : children) {
      if (child <= 0)
        continue;
      bool duplicate = false;
      for (size_t seen = 0; seen < count; ++seen)
        duplicate = duplicate || queue[seen].pid == child;
      if (duplicate) {
        fail(env, "ERR_RSS_CHILD_IDENTITY", "owned child census contains a repeated PID");
        return false;
      }
      if (count == MAX_PROCESSES) {
        fail(env, "ERR_RSS_TREE_BOUND", "owned process tree exceeds 32 processes");
        return false;
      }
      ResidentUsage usage{};
      bool live = false;
      if (!child_usage(env, child, queue[next].pid, usage, live))
        return false;
      if (!live)
        continue;
      if (usage.birth < queue[next].birth) {
        fail(env, "ERR_RSS_CHILD_IDENTITY", "child predates observed parent birth");
        return false;
      }
      queue[count++] = {child, usage.birth};
      ++process_count;
      if (usage.residentBytes > UINT64_C(9007199254740991) - child_bytes - root_usage.residentBytes) {
        fail(env, "ERR_RSS_RANGE", "owned tree resident bytes exceed exact JS range");
        return false;
      }
      child_bytes += usage.residentBytes;
    }
    ResidentUsage parent_after{};
    errno = 0;
    const int after_status = read_process_usage(queue[next].pid, &parent_after);
    if (next > 0 && ((after_status != 0 && errno == ESRCH) || (after_status == 0 && parent_after.exited != 0)))
      continue;
    if (after_status != 0 || parent_after.birth != queue[next].birth || parent_after.exited != 0) {
      fail(env, "ERR_RSS_CHILD_IDENTITY", "observed parent changed during child enumeration");
      return false;
    }
  }
  ResidentUsage after{};
  if (read_process_usage(root, &after) != 0 || after.exited != 0 || after.birth != root_usage.birth) {
    fail(env, "ERR_RSS_IDENTITY", "bound Core identity ended during child observation");
    return false;
  }
  return true;
}

static napi_value snapshot(napi_env env, napi_callback_info callback) {
  size_t argc = 3;
  napi_value args[3];
  void* include_children = nullptr;
  CHECK_NAPI(napi_get_cb_info(env, callback, &argc, args, nullptr, &include_children));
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

  ResidentUsage usage{};
  errno = 0;
  int status = read_process_usage(static_cast<int>(pid_number), &usage);
  int saved_errno = errno;
  if (status != 0) {
    char message[160];
    snprintf(message, sizeof message, "native resident query(%d) failed: errno=%d (%s)", static_cast<int>(pid_number),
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
  if (usage.birth == 0)
    return fail(env, "ERR_RSS_IDENTITY", "kernel returned a zero birth token");
  if (usage.exited != 0)
    return fail(env, "ERR_RSS_EXITED", "kernel reports that the bound process exited");
  if (argc == 2 && usage.birth != expected_birth)
    return fail(env, "ERR_RSS_IDENTITY", "process birth token differs from the bound child");
  if (usage.residentBytes > UINT64_C(9007199254740991))
    return fail(env, "ERR_RSS_RANGE", "resident bytes exceed the exact JS number range");

  uint64_t child_bytes = 0;
  uint32_t process_count = 1;
  if (include_children != nullptr &&
      !tree_resident(env, static_cast<int>(pid_number), usage, child_bytes, process_count))
    return nullptr;
  napi_value result, resident, birth, exited;
  CHECK_NAPI(napi_create_object(env, &result));
  CHECK_NAPI(napi_create_double(env, static_cast<double>(usage.residentBytes), &resident));
  CHECK_NAPI(napi_create_bigint_uint64(env, usage.birth, &birth));
  CHECK_NAPI(napi_create_bigint_uint64(env, usage.exited, &exited));
  CHECK_NAPI(napi_set_named_property(env, result, "residentBytes", resident));
  CHECK_NAPI(napi_set_named_property(env, result, "birthToken", birth));
  CHECK_NAPI(napi_set_named_property(env, result, "exitToken", exited));
  if (include_children != nullptr) {
    napi_value children, total, count;
    CHECK_NAPI(napi_create_double(env, static_cast<double>(child_bytes), &children));
    CHECK_NAPI(napi_create_double(env, static_cast<double>(usage.residentBytes + child_bytes), &total));
    CHECK_NAPI(napi_create_uint32(env, process_count, &count));
    CHECK_NAPI(napi_set_named_property(env, result, "childResidentBytes", children));
    CHECK_NAPI(napi_set_named_property(env, result, "totalResidentBytes", total));
    CHECK_NAPI(napi_set_named_property(env, result, "processCount", count));
  }
  return result;
}

static napi_value initialize(napi_env env, napi_value exports) {
  napi_value function;
  CHECK_NAPI(napi_create_function(env, "snapshot", NAPI_AUTO_LENGTH, snapshot, nullptr, &function));
  CHECK_NAPI(napi_set_named_property(env, exports, "snapshot", function));
  static bool include_children = true;
  CHECK_NAPI(napi_create_function(env, "treeSnapshot", NAPI_AUTO_LENGTH, snapshot, &include_children, &function));
  CHECK_NAPI(napi_set_named_property(env, exports, "treeSnapshot", function));
  return exports;
}

NAPI_MODULE(NODE_GYP_MODULE_NAME, initialize)
