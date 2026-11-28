#pragma once

#include "secure_files_posix_internal.h"
#include "secure_files_windows_internal.h"
#include <memory>

namespace sapilume::secure_files {

#ifdef _WIN32
bool directory_scan_windows_leaf(napi_env env, napi_value argument, std::wstring* output);
#endif

#if defined(__APPLE__) || defined(__linux__)
struct DirectoryScanEvents;
#endif

// Internal native state. JavaScript receives only a type-tagged, wrapped object.
struct DirectoryScanHandle {
  std::string path;
  bool closed = false;
  bool started = false;
#if defined(__APPLE__) || defined(__linux__)
  std::shared_ptr<DirectoryScanEvents> events;
#endif
  bool complete = false;
#ifdef _WIN32
  WindowsHandle directory;
  std::vector<BYTE> enumeration_storage;
#else
  FileDescriptor directory;
  DIR* stream = nullptr;
#endif

  ~DirectoryScanHandle();
  void close();
};

DirectoryScanHandle* directory_scan_handle(napi_env env, napi_value value, bool allow_closed = false);
napi_value open_directory_scan(napi_env env, napi_callback_info info);
napi_value close_directory_scan(napi_env env, napi_callback_info info);
napi_value read_directory_scan_page(napi_env env, napi_callback_info info);
napi_value directory_scan_generation(napi_env env, napi_callback_info info);
napi_value stat_directory_scan_entry(napi_env env, napi_callback_info info);

} // namespace sapilume::secure_files
