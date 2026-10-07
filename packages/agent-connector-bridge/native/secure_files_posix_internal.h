#pragma once

#include "secure_files_common.h"

#ifndef _WIN32

namespace sapilume::secure_files {

class FileDescriptor {
public:
  explicit FileDescriptor(int value = -1) : value_(value) {}
  ~FileDescriptor() {
    if (value_ >= 0)
      close(value_);
  }
  FileDescriptor(const FileDescriptor&) = delete;
  FileDescriptor& operator=(const FileDescriptor&) = delete;
  FileDescriptor(FileDescriptor&& other) noexcept : value_(other.release()) {}
  FileDescriptor& operator=(FileDescriptor&& other) noexcept {
    if (this != &other) {
      if (value_ >= 0)
        close(value_);
      value_ = other.release();
    }
    return *this;
  }
  int get() const { return value_; }
  int release() {
    const int value = value_;
    value_ = -1;
    return value;
  }

private:
  int value_;
};

uint64_t mtime_ns(const struct stat& status);
uint64_t change_ns(const struct stat& status);

void throw_errno(napi_env env, const char* code, const std::string& path);
bool open_directory(napi_env env, const std::string& path, bool create, FileDescriptor* output);
bool open_parent(napi_env env, const std::string& path, FileDescriptor* parent, std::string* leaf);
bool bigint_argument(napi_env env, napi_value value, uint64_t* output);
bool bool_argument(napi_env env, napi_value value, bool* output);
bool append_posix_directory_page(napi_env env, napi_value result, DIR* stream, const std::string& path,
                                 uint32_t max_entries, uint32_t* index, bool owner_only, bool* complete);
bool expected_regular_identity(napi_env env, const struct stat& status, napi_value dev, napi_value ino, napi_value size,
                               napi_value mtime, napi_value change, const std::string& path);

} // namespace sapilume::secure_files

#endif
