#include "secure_files_directory_scan.h"
#include "secure_files_posix_internal.h"
#if defined(__APPLE__)
#include <sys/mount.h>
#endif

#ifndef _WIN32

namespace sapilume::secure_files {

std::atomic<uint64_t> temporary_file_nonce{0};

void throw_errno(napi_env env, const char* code, const std::string& path) {
  const int error = errno;
  if (error == ENOENT) {
    throw_error(env, "ENOENT", "ENOENT: " + path);
    return;
  }
  throw_error(env, code, std::string(code) + ": " + path + " (" + std::strerror(error) + ")");
}

bool open_directory(napi_env env, const std::string& path, bool create, FileDescriptor* output) {
  std::vector<std::string> segments;
  if (!path_segments(path, &segments)) {
    throw_error(env, "CONNECTOR_PATH_NOT_DIRECTORY", "path must be an absolute, normalized directory");
    return false;
  }
#if defined(__APPLE__)
  if (!create) {
    std::string normalized = "/";
    for (const std::string& segment : segments) {
      if (normalized.size() > 1)
        normalized += '/';
      normalized += segment;
    }
    FileDescriptor directory(open(normalized.c_str(), O_RDONLY | O_DIRECTORY | O_NOFOLLOW_ANY | O_CLOEXEC));
    if (directory.get() < 0) {
      throw_errno(env, "CONNECTOR_PATH_NOT_DIRECTORY", path);
      return false;
    }
    *output = std::move(directory);
    return true;
  }
#endif
  FileDescriptor current(open("/", O_RDONLY | O_DIRECTORY | O_CLOEXEC));
  if (current.get() < 0) {
    throw_errno(env, "CONNECTOR_PATH_NOT_DIRECTORY", path);
    return false;
  }
  for (const std::string& segment : segments) {
    int next = openat(current.get(), segment.c_str(), O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
    if (next < 0 && errno == ENOENT && create) {
      if (mkdirat(current.get(), segment.c_str(), 0700) < 0 && errno != EEXIST) {
        throw_errno(env, "CONNECTOR_PATH_NOT_DIRECTORY", path);
        return false;
      }
      next = openat(current.get(), segment.c_str(), O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
    }
    if (next < 0) {
      throw_errno(env, "CONNECTOR_PATH_NOT_DIRECTORY", path);
      return false;
    }
    current = FileDescriptor(next);
  }
  *output = std::move(current);
  return true;
}

bool open_parent(napi_env env, const std::string& path, FileDescriptor* parent, std::string* leaf) {
  const size_t separator = path.rfind('/');
  if (separator == std::string::npos || separator == path.size() - 1) {
    throw_error(env, "CONNECTOR_PATH_INVALID", "path must name a file beneath an absolute directory");
    return false;
  }
  *leaf = path.substr(separator + 1);
  if (!leaf_name(*leaf)) {
    throw_error(env, "CONNECTOR_PATH_INVALID", "path has an invalid leaf");
    return false;
  }
  const std::string directory = separator == 0 ? "/" : path.substr(0, separator);
  return open_directory(env, directory, false, parent);
}

struct FileSnapshot {
  uint64_t dev;
  uint64_t ino;
  uint64_t size;
  uint64_t mtime_ms;
};

bool read_open_file(napi_env env, int fd, const std::string& path, uint32_t limit, std::string* output,
                    FileSnapshot* snapshot) {
  struct stat stat{};
  if (fstat(fd, &stat) != 0 || !S_ISREG(stat.st_mode)) {
    throw_error(env, "CONNECTOR_PATH_NOT_REGULAR_FILE", "CONNECTOR_PATH_NOT_REGULAR_FILE: " + path);
    return false;
  }
  if (stat.st_size < 0 || static_cast<uint64_t>(stat.st_size) > limit) {
    throw_error(env, "CONNECTOR_PATH_TOO_LARGE", "CONNECTOR_PATH_TOO_LARGE: " + path);
    return false;
  }
  output->resize(static_cast<size_t>(stat.st_size));
  size_t offset = 0;
  while (offset < output->size()) {
    const ssize_t read_bytes = read(fd, output->data() + offset, output->size() - offset);
    if (read_bytes <= 0) {
      throw_error(env, "CONNECTOR_PATH_CHANGED", "CONNECTOR_PATH_CHANGED: " + path);
      return false;
    }
    offset += static_cast<size_t>(read_bytes);
  }
  struct stat after{};
  if (fstat(fd, &after) != 0 || !S_ISREG(after.st_mode) || after.st_dev != stat.st_dev || after.st_ino != stat.st_ino ||
      after.st_size != stat.st_size || mtime_ns(after) != mtime_ns(stat) || change_ns(after) != change_ns(stat)) {
    throw_error(env, "CONNECTOR_PATH_CHANGED", "CONNECTOR_PATH_CHANGED: " + path);
    return false;
  }
  snapshot->dev = static_cast<uint64_t>(after.st_dev);
  snapshot->ino = static_cast<uint64_t>(after.st_ino);
  snapshot->size = static_cast<uint64_t>(after.st_size);
#if defined(__APPLE__)
  snapshot->mtime_ms = static_cast<uint64_t>(after.st_mtimespec.tv_sec) * 1000 +
                       static_cast<uint64_t>(after.st_mtimespec.tv_nsec) / 1000000;
#else
  snapshot->mtime_ms =
      static_cast<uint64_t>(after.st_mtim.tv_sec) * 1000 + static_cast<uint64_t>(after.st_mtim.tv_nsec) / 1000000;
#endif
  return true;
}

bool append_open_file(napi_env env, int fd, const std::string& path, const std::string& content) {
  struct stat stat{};
  if (fstat(fd, &stat) != 0 || !S_ISREG(stat.st_mode)) {
    throw_error(env, "CONNECTOR_PATH_NOT_REGULAR_FILE", "CONNECTOR_PATH_NOT_REGULAR_FILE: " + path);
    return false;
  }
  size_t offset = 0;
  while (offset < content.size()) {
    const ssize_t written = write(fd, content.data() + offset, content.size() - offset);
    if (written <= 0) {
      throw_error(env, "CONNECTOR_PATH_WRITE_FAILED", "CONNECTOR_PATH_WRITE_FAILED: " + path);
      return false;
    }
    offset += static_cast<size_t>(written);
  }
  return true;
}

bool lock_regular_file(napi_env env, int fd, const std::string& path) {
  struct stat stat{};
  if (fstat(fd, &stat) != 0 || !S_ISREG(stat.st_mode)) {
    throw_error(env, "CONNECTOR_PATH_NOT_REGULAR_FILE", "CONNECTOR_PATH_NOT_REGULAR_FILE: " + path);
    return false;
  }
  if (flock(fd, LOCK_EX | LOCK_NB) != 0) {
    if (errno == EWOULDBLOCK || errno == EAGAIN) {
      throw_error(env, "CONNECTOR_PATH_BUSY", "CONNECTOR_PATH_BUSY: " + path);
      return false;
    }
    throw_errno(env, "CONNECTOR_PATH_LOCK_FAILED", path);
    return false;
  }
  return true;
}

napi_value lock_regular_file_no_follow(napi_env env, napi_callback_info info) {
  napi_value args[2];
  size_t count = 2;
  napi_get_cb_info(env, info, &count, args, nullptr, nullptr);
  std::string path;
  std::string expected_content;
  if (count != 2 || !string_argument(env, args[0], &path) || !content_argument(env, args[1], &expected_content))
    return nullptr;
  FileDescriptor parent;
  std::string leaf;
  if (!open_parent(env, path, &parent, &leaf))
    return nullptr;
  FileDescriptor file(openat(parent.get(), leaf.c_str(), O_RDONLY | O_NOFOLLOW | O_CLOEXEC | O_NONBLOCK));
  if (file.get() < 0) {
    throw_errno(env, "CONNECTOR_PATH_NOT_REGULAR_FILE", path);
    return nullptr;
  }
  if (!lock_regular_file(env, file.get(), path))
    return nullptr;
  std::string actual;
  FileSnapshot snapshot{};
  if (!read_open_file(env, file.get(), path, static_cast<uint32_t>(expected_content.size()), &actual, &snapshot))
    return nullptr;
  if (actual != expected_content) {
    throw_error(env, "CONNECTOR_PATH_CONTENT_MISMATCH", "CONNECTOR_PATH_CONTENT_MISMATCH: " + path);
    return nullptr;
  }
  napi_value result;
  napi_create_int32(env, file.release(), &result);
  return result;
}

napi_value acquire_process_fence(napi_env env, napi_callback_info info) {
  napi_value args[2];
  size_t count = 2;
  napi_get_cb_info(env, info, &count, args, nullptr, nullptr);
  std::string path;
  if (count != 1 || !string_argument(env, args[0], &path)) {
    throw_error(env, "CONNECTOR_PATH_INVALID", "process fence requires one path");
    return nullptr;
  }
  FileDescriptor parent;
  std::string leaf;
  if (!open_parent(env, path, &parent, &leaf))
    return nullptr;
  FileDescriptor file(openat(parent.get(), leaf.c_str(), O_RDWR | O_CREAT | O_NOFOLLOW | O_CLOEXEC | O_NONBLOCK, 0600));
  if (file.get() < 0) {
    throw_errno(env, "CONNECTOR_PROCESS_FENCE_UNAVAILABLE", path);
    return nullptr;
  }
  struct stat status{};
  if (fstat(file.get(), &status) != 0 || !S_ISREG(status.st_mode) || status.st_nlink != 1 || status.st_size != 0) {
    throw_error(env, "CONNECTOR_PROCESS_FENCE_INVALID", "process fence must be an empty, single-link regular file");
    return nullptr;
  }
  if (flock(file.get(), LOCK_EX | LOCK_NB) != 0) {
    if (errno == EWOULDBLOCK || errno == EAGAIN) {
      napi_value busy;
      napi_get_null(env, &busy);
      return busy;
    }
    throw_errno(env, "CONNECTOR_PROCESS_FENCE_UNAVAILABLE", path);
    return nullptr;
  }
  // flock follows the open file description through spawn's descriptor duplication.
  // No explicit LOCK_UN: the last parent/child close is the release proof.
  napi_value result;
  napi_create_int32(env, file.release(), &result);
  return result;
}

napi_value assert_directory(napi_env env, napi_callback_info info) {
  napi_value args[1];
  size_t count = 1;
  napi_get_cb_info(env, info, &count, args, nullptr, nullptr);
  std::string path;
  if (count != 1 || !string_argument(env, args[0], &path))
    return nullptr;
  FileDescriptor directory;
  if (!open_directory(env, path, false, &directory))
    return nullptr;
  napi_value result;
  napi_get_undefined(env, &result);
  return result;
}

napi_value ensure_directory(napi_env env, napi_callback_info info) {
  napi_value args[1];
  size_t count = 1;
  napi_get_cb_info(env, info, &count, args, nullptr, nullptr);
  std::string path;
  if (count != 1 || !string_argument(env, args[0], &path))
    return nullptr;
  FileDescriptor directory;
  if (!open_directory(env, path, true, &directory))
    return nullptr;
  napi_value result;
  napi_get_undefined(env, &result);
  return result;
}

napi_value read_file(napi_env env, napi_callback_info info) {
  napi_value args[2];
  size_t count = 2;
  napi_get_cb_info(env, info, &count, args, nullptr, nullptr);
  std::string path;
  uint32_t limit = 0;
  if (count != 2 || !string_argument(env, args[0], &path) || !uint_argument(env, args[1], &limit))
    return nullptr;
  FileDescriptor parent;
  std::string leaf;
  if (!open_parent(env, path, &parent, &leaf))
    return nullptr;
  FileDescriptor file(openat(parent.get(), leaf.c_str(), O_RDONLY | O_NOFOLLOW | O_CLOEXEC | O_NONBLOCK));
  if (file.get() < 0) {
    throw_errno(env, "CONNECTOR_PATH_NOT_REGULAR_FILE", path);
    return nullptr;
  }
  std::string content;
  FileSnapshot snapshot{};
  if (!read_open_file(env, file.get(), path, limit, &content, &snapshot))
    return nullptr;
  if (!valid_utf8_bytes(content)) {
    throw_error(env, "CONNECTOR_PATH_INVALID_UTF8", "file is not valid UTF-8");
    return nullptr;
  }
  napi_value result;
  napi_create_object(env, &result);
  napi_value value;
  napi_create_string_utf8(env, content.data(), content.size(), &value);
  napi_set_named_property(env, result, "content", value);
  napi_create_bigint_uint64(env, snapshot.dev, &value);
  napi_set_named_property(env, result, "dev", value);
  napi_create_bigint_uint64(env, snapshot.ino, &value);
  napi_set_named_property(env, result, "ino", value);
  napi_create_uint32(env, static_cast<uint32_t>(snapshot.size), &value);
  napi_set_named_property(env, result, "size", value);
  napi_create_double(env, static_cast<double>(snapshot.mtime_ms), &value);
  napi_set_named_property(env, result, "mtimeMs", value);
  return result;
}

napi_value open_regular_file_no_follow(napi_env env, napi_callback_info info) {
  napi_value args[8];
  size_t count = 8;
  napi_get_cb_info(env, info, &count, args, nullptr, nullptr);
  std::string path;
  bool require_single_link = false;
  if ((count != 7 && count != 8) || !string_argument(env, args[0], &path) ||
      !bool_argument(env, args[6], &require_single_link))
    return nullptr;
  FileDescriptor parent;
  std::string leaf;
  DirectoryScanHandle* scan = nullptr;
  if (count == 8) {
    scan = directory_scan_handle(env, args[7]);
    if (scan == nullptr)
      return nullptr;
    if (!leaf_name(path)) {
      throw_error(env, "CONNECTOR_PATH_INVALID", "path has an invalid leaf");
      return nullptr;
    }
    leaf = path;
    path = scan->path + "/" + path;
  } else if (!open_parent(env, path, &parent, &leaf)) {
    return nullptr;
  }
  FileDescriptor file(openat(scan == nullptr ? parent.get() : scan->directory.get(), leaf.c_str(),
                             O_RDONLY | O_NOFOLLOW | O_CLOEXEC | O_NONBLOCK));
  if (file.get() < 0) {
    throw_errno(env, "CONNECTOR_PATH_NOT_REGULAR_FILE", path);
    return nullptr;
  }
  struct stat status{};
  if (fstat(file.get(), &status) != 0 || !S_ISREG(status.st_mode) || (require_single_link && status.st_nlink != 1)) {
    throw_error(env, "CONNECTOR_PATH_NOT_REGULAR_FILE", "regular file identity is invalid: " + path);
    return nullptr;
  }
  if (!expected_regular_identity(env, status, args[1], args[2], args[3], args[4], args[5], path))
    return nullptr;
  napi_value result;
  napi_create_int32(env, file.release(), &result);
  return result;
}

napi_value append_bounded_file(napi_env env, napi_callback_info info) {
  napi_value args[4];
  size_t count = 4;
  napi_get_cb_info(env, info, &count, args, nullptr, nullptr);
  std::string path;
  std::string content;
  uint32_t max_bytes = 0;
  uint32_t retained_bytes = 0;
  if (count != 4 || !string_argument(env, args[0], &path) || !content_argument(env, args[1], &content) ||
      !uint_argument(env, args[2], &max_bytes) || !uint_argument(env, args[3], &retained_bytes) || max_bytes == 0 ||
      retained_bytes == 0 || retained_bytes > max_bytes || content.size() > UINT32_MAX - max_bytes) {
    throw_error(env, "CONNECTOR_PATH_INVALID", "expected a bounded diagnostics append");
    return nullptr;
  }
  FileDescriptor parent;
  std::string leaf;
  if (!open_parent(env, path, &parent, &leaf))
    return nullptr;
  FileDescriptor file(openat(parent.get(), leaf.c_str(), O_RDWR | O_CREAT | O_NOFOLLOW | O_CLOEXEC, 0600));
  if (file.get() < 0) {
    throw_errno(env, "CONNECTOR_PATH_NOT_REGULAR_FILE", path);
    return nullptr;
  }
  if (!lock_regular_file(env, file.get(), path))
    return nullptr;
  if (lseek(file.get(), 0, SEEK_END) < 0) {
    throw_errno(env, "CONNECTOR_PATH_WRITE_FAILED", path);
    return nullptr;
  }
  if (!append_open_file(env, file.get(), path, content))
    return nullptr;
  struct stat stat{};
  if (fstat(file.get(), &stat) != 0) {
    throw_errno(env, "CONNECTOR_PATH_WRITE_FAILED", path);
    return nullptr;
  }
  if (static_cast<uint64_t>(stat.st_size) > max_bytes) {
    if (lseek(file.get(), 0, SEEK_SET) < 0) {
      throw_errno(env, "CONNECTOR_PATH_WRITE_FAILED", path);
      return nullptr;
    }
    std::string existing;
    FileSnapshot snapshot{};
    if (!read_open_file(env, file.get(), path, max_bytes + static_cast<uint32_t>(content.size()), &existing, &snapshot))
      return nullptr;
    const std::string retained = retained_complete_lines(existing, retained_bytes);
    if (ftruncate(file.get(), 0) != 0) {
      throw_errno(env, "CONNECTOR_PATH_WRITE_FAILED", path);
      return nullptr;
    }
    if (lseek(file.get(), 0, SEEK_SET) < 0) {
      throw_errno(env, "CONNECTOR_PATH_WRITE_FAILED", path);
      return nullptr;
    }
    if (!append_open_file(env, file.get(), path, retained))
      return nullptr;
  }
  if (fsync(file.get()) != 0) {
    throw_errno(env, "CONNECTOR_PATH_WRITE_FAILED", path);
    return nullptr;
  }
  napi_value result;
  napi_get_undefined(env, &result);
  return result;
}

void remove_temporary_file(int parent, const std::string& temporary) {
  const int preserved = errno;
  unlinkat(parent, temporary.c_str(), 0);
  errno = preserved;
}

bool regular_or_missing_at(napi_env env, int parent, const std::string& leaf, const std::string& path) {
  struct stat status{};
  if (fstatat(parent, leaf.c_str(), &status, AT_SYMLINK_NOFOLLOW) == 0) {
    if (!S_ISREG(status.st_mode)) {
      throw_error(env, "CONNECTOR_PATH_NOT_REGULAR_FILE", "CONNECTOR_PATH_NOT_REGULAR_FILE: " + path);
      return false;
    }
    return true;
  }
  if (errno == ENOENT)
    return true;
  throw_errno(env, "CONNECTOR_PATH_NOT_REGULAR_FILE", path);
  return false;
}

napi_value replace_file(napi_env env, napi_callback_info info) {
  napi_value args[2];
  size_t count = 2;
  napi_get_cb_info(env, info, &count, args, nullptr, nullptr);
  std::string path;
  std::string content;
  if (count != 2 || !string_argument(env, args[0], &path) || !content_argument(env, args[1], &content))
    return nullptr;
  FileDescriptor parent;
  std::string leaf;
  if (!open_parent(env, path, &parent, &leaf))
    return nullptr;
  const std::string temporary = "." + leaf + ".sapilume-" + std::to_string(getpid()) + "-" +
                                std::to_string(temporary_file_nonce.fetch_add(1, std::memory_order_relaxed)) + ".tmp";
  FileDescriptor file(
      openat(parent.get(), temporary.c_str(), O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW | O_CLOEXEC, 0600));
  if (file.get() < 0) {
    throw_errno(env, "CONNECTOR_PATH_WRITE_FAILED", path);
    return nullptr;
  }
  if (!append_open_file(env, file.get(), path, content)) {
    remove_temporary_file(parent.get(), temporary);
    return nullptr;
  }
  if (fsync(file.get()) != 0) {
    throw_errno(env, "CONNECTOR_PATH_WRITE_FAILED", path);
    remove_temporary_file(parent.get(), temporary);
    return nullptr;
  }
  if (!regular_or_missing_at(env, parent.get(), leaf, path)) {
    remove_temporary_file(parent.get(), temporary);
    return nullptr;
  }
  if (renameat(parent.get(), temporary.c_str(), parent.get(), leaf.c_str()) != 0) {
    throw_errno(env, "CONNECTOR_PATH_WRITE_FAILED", path);
    remove_temporary_file(parent.get(), temporary);
    return nullptr;
  }
  napi_value result;
  napi_get_undefined(env, &result);
  return result;
}

napi_value replace_file_if_exact(napi_env env, napi_callback_info info) {
  napi_value args[3];
  size_t count = 3;
  napi_get_cb_info(env, info, &count, args, nullptr, nullptr);
  std::string path;
  std::string expected_content;
  std::string content;
  if (count != 3 || !string_argument(env, args[0], &path) || !content_argument(env, args[1], &expected_content) ||
      !content_argument(env, args[2], &content))
    return nullptr;
  FileDescriptor parent;
  std::string leaf;
  if (!open_parent(env, path, &parent, &leaf))
    return nullptr;
  FileDescriptor expected(openat(parent.get(), leaf.c_str(), O_RDONLY | O_NOFOLLOW | O_CLOEXEC | O_NONBLOCK));
  if (expected.get() < 0) {
    throw_errno(env, "CONNECTOR_PATH_CHANGED", path);
    return nullptr;
  }
  if (!lock_regular_file(env, expected.get(), path))
    return nullptr;
  std::string actual;
  FileSnapshot expected_snapshot{};
  if (!read_open_file(env, expected.get(), path, static_cast<uint32_t>(expected_content.size()), &actual,
                      &expected_snapshot))
    return nullptr;
  if (actual != expected_content) {
    throw_error(env, "CONNECTOR_PATH_CHANGED", "CONNECTOR_PATH_CHANGED: " + path);
    return nullptr;
  }
  const std::string temporary = "." + leaf + ".sapilume-" + std::to_string(getpid()) + "-" +
                                std::to_string(temporary_file_nonce.fetch_add(1, std::memory_order_relaxed)) + ".tmp";
  FileDescriptor file(
      openat(parent.get(), temporary.c_str(), O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW | O_CLOEXEC, 0600));
  if (file.get() < 0) {
    throw_errno(env, "CONNECTOR_PATH_WRITE_FAILED", path);
    return nullptr;
  }
  if (!append_open_file(env, file.get(), path, content)) {
    remove_temporary_file(parent.get(), temporary);
    return nullptr;
  }
  if (fsync(file.get()) != 0) {
    throw_errno(env, "CONNECTOR_PATH_WRITE_FAILED", path);
    remove_temporary_file(parent.get(), temporary);
    return nullptr;
  }
  struct stat current{};
  if (fstatat(parent.get(), leaf.c_str(), &current, AT_SYMLINK_NOFOLLOW) != 0 ||
      static_cast<uint64_t>(current.st_dev) != expected_snapshot.dev ||
      static_cast<uint64_t>(current.st_ino) != expected_snapshot.ino ||
      static_cast<uint64_t>(current.st_size) != expected_snapshot.size) {
    throw_error(env, "CONNECTOR_PATH_CHANGED", "CONNECTOR_PATH_CHANGED: " + path);
    remove_temporary_file(parent.get(), temporary);
    return nullptr;
  }
  if (renameat(parent.get(), temporary.c_str(), parent.get(), leaf.c_str()) != 0) {
    throw_errno(env, "CONNECTOR_PATH_WRITE_FAILED", path);
    remove_temporary_file(parent.get(), temporary);
    return nullptr;
  }
  napi_value result;
  napi_get_undefined(env, &result);
  return result;
}

napi_value create_file_if_missing_or_exact(napi_env env, napi_callback_info info) {
  napi_value args[4];
  size_t count = 0;
  napi_get_cb_info(env, info, &count, nullptr, nullptr, nullptr);
  if (count != 2 && count != 4) {
    throw_error(env, "CONNECTOR_PATH_ARGUMENT_INVALID",
                "exact file operation requires content and optionally a parent identity");
    return nullptr;
  }
  napi_get_cb_info(env, info, &count, args, nullptr, nullptr);
  std::string path;
  std::string content;
  if (!string_argument(env, args[0], &path) || !content_argument(env, args[1], &content))
    return nullptr;
  FileDescriptor parent;
  std::string leaf;
  if (!open_parent(env, path, &parent, &leaf))
    return nullptr;
  if (count == 4) {
    uint64_t expected_dev = 0;
    uint64_t expected_ino = 0;
    if (!bigint_argument(env, args[2], &expected_dev) || !bigint_argument(env, args[3], &expected_ino))
      return nullptr;
    struct stat parent_status{};
    if (fstat(parent.get(), &parent_status) != 0) {
      throw_errno(env, "CONNECTOR_PATH_CHANGED", path);
      return nullptr;
    }
    if (!S_ISDIR(parent_status.st_mode) || static_cast<uint64_t>(parent_status.st_dev) != expected_dev ||
        static_cast<uint64_t>(parent_status.st_ino) != expected_ino) {
      throw_error(env, "CONNECTOR_PATH_CHANGED", "CONNECTOR_PATH_CHANGED: " + path);
      return nullptr;
    }
  }
  FileDescriptor existing(openat(parent.get(), leaf.c_str(), O_RDONLY | O_NOFOLLOW | O_CLOEXEC | O_NONBLOCK));
  if (existing.get() >= 0) {
    std::string actual;
    FileSnapshot snapshot{};
    if (!read_open_file(env, existing.get(), path, static_cast<uint32_t>(content.size()), &actual, &snapshot))
      return nullptr;
    if (actual != content) {
      throw_error(env, "CONNECTOR_PATH_CONTENT_MISMATCH", "CONNECTOR_PATH_CONTENT_MISMATCH: " + path);
      return nullptr;
    }
    napi_value result;
    napi_get_boolean(env, false, &result);
    return result;
  }
  if (errno != ENOENT) {
    throw_errno(env, "CONNECTOR_PATH_NOT_REGULAR_FILE", path);
    return nullptr;
  }
  FileDescriptor created(
      openat(parent.get(), leaf.c_str(), O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW | O_CLOEXEC, 0600));
  if (created.get() < 0) {
    throw_errno(env, "CONNECTOR_PATH_CONTENT_MISMATCH", path);
    return nullptr;
  }
  if (!append_open_file(env, created.get(), path, content))
    return nullptr;
  if (fsync(created.get()) != 0) {
    throw_errno(env, "CONNECTOR_PATH_WRITE_FAILED", path);
    return nullptr;
  }
  napi_value result;
  napi_get_boolean(env, true, &result);
  return result;
}

static bool publish_unlink_intent(napi_env env, napi_value callback, int parent, int file, const std::string& path,
                                  const FileSnapshot& snapshot) {
  napi_value witness;
  napi_get_null(env, &witness);
#if defined(__APPLE__)
  struct statfs parent_fs{}, file_fs{};
  struct stat parent_stat{};
  if (fstatfs(parent, &parent_fs) != 0 || fstatfs(file, &file_fs) != 0 || fstat(parent, &parent_stat) != 0) {
    throw_errno(env, "CONNECTOR_PATH_CHANGED", path);
    return false;
  }
  if ((parent_fs.f_flags & MNT_LOCAL) && (file_fs.f_flags & MNT_LOCAL) &&
      std::strcmp(parent_fs.f_fstypename, "apfs") == 0 && std::strcmp(file_fs.f_fstypename, "apfs") == 0 &&
      std::memcmp(&parent_fs.f_fsid, &file_fs.f_fsid, sizeof(fsid_t)) == 0) {
    napi_create_object(env, &witness);
    const auto field = [&](const char* key, const std::string& text) {
      napi_value value;
      napi_create_string_utf8(env, text.c_str(), text.size(), &value);
      napi_set_named_property(env, witness, key, value);
    };
    field("kind", "DARWIN_APFS_UNLINK_V1");
    field("path", path);
    field("parentDev", std::to_string(parent_stat.st_dev));
    field("parentIno", std::to_string(parent_stat.st_ino));
    field("fileDev", std::to_string(snapshot.dev));
    field("fileIno", std::to_string(snapshot.ino));
  }
#else
  (void)parent;
  (void)file;
  (void)path;
  (void)snapshot;
#endif
  napi_value receiver, result;
  napi_get_undefined(env, &receiver);
  if (napi_call_function(env, receiver, callback, 1, &witness, &result) != napi_ok)
    return false;
  napi_valuetype type;
  if (napi_typeof(env, result, &type) != napi_ok || type != napi_undefined) {
    throw_error(env, "CONNECTOR_PATH_ARGUMENT_INVALID",
                "unlink intent must complete synchronously and return undefined");
    return false;
  }
  return true;
}

napi_value remove_file_if_exact(napi_env env, napi_callback_info info) {
  napi_value args[4];
  size_t count = 0;
  napi_get_cb_info(env, info, &count, nullptr, nullptr, nullptr);
  if (count != 2 && count != 3 && count != 4) {
    throw_error(env, "CONNECTOR_PATH_ARGUMENT_INVALID",
                "exact file operation requires content and optionally a parent identity");
    return nullptr;
  }
  napi_get_cb_info(env, info, &count, args, nullptr, nullptr);
  if (count == 3) {
    napi_valuetype type;
    if (napi_typeof(env, args[2], &type) != napi_ok || type != napi_function) {
      throw_error(env, "CONNECTOR_PATH_ARGUMENT_INVALID",
                  "exact file operation requires content and a synchronous intent or complete parent identity");
      return nullptr;
    }
  }
  std::string path;
  std::string content;
  if (!string_argument(env, args[0], &path) || !content_argument(env, args[1], &content))
    return nullptr;
  FileDescriptor parent;
  std::string leaf;
  if (!open_parent(env, path, &parent, &leaf))
    return nullptr;
  if (count == 4) {
    uint64_t expected_dev = 0;
    uint64_t expected_ino = 0;
    if (!bigint_argument(env, args[2], &expected_dev) || !bigint_argument(env, args[3], &expected_ino))
      return nullptr;
    struct stat parent_status{};
    if (fstat(parent.get(), &parent_status) != 0) {
      throw_errno(env, "CONNECTOR_PATH_CHANGED", path);
      return nullptr;
    }
    if (!S_ISDIR(parent_status.st_mode) || static_cast<uint64_t>(parent_status.st_dev) != expected_dev ||
        static_cast<uint64_t>(parent_status.st_ino) != expected_ino) {
      throw_error(env, "CONNECTOR_PATH_CHANGED", "CONNECTOR_PATH_CHANGED: " + path);
      return nullptr;
    }
  }
  FileDescriptor file(openat(parent.get(), leaf.c_str(), O_RDONLY | O_NOFOLLOW | O_CLOEXEC | O_NONBLOCK));
  if (file.get() < 0) {
    throw_errno(env, "CONNECTOR_PATH_NOT_REGULAR_FILE", path);
    return nullptr;
  }
  std::string actual;
  FileSnapshot snapshot{};
  if (!read_open_file(env, file.get(), path, static_cast<uint32_t>(content.size()), &actual, &snapshot))
    return nullptr;
  if (actual != content) {
    throw_error(env, "CONNECTOR_PATH_CONTENT_MISMATCH", "CONNECTOR_PATH_CONTENT_MISMATCH: " + path);
    return nullptr;
  }
  if (count == 3) {
    if (!publish_unlink_intent(env, args[2], parent.get(), file.get(), path, snapshot))
      return nullptr;
    struct stat named{};
    if (fstatat(parent.get(), leaf.c_str(), &named, AT_SYMLINK_NOFOLLOW) != 0 || !S_ISREG(named.st_mode) ||
        static_cast<uint64_t>(named.st_dev) != snapshot.dev || static_cast<uint64_t>(named.st_ino) != snapshot.ino ||
        lseek(file.get(), 0, SEEK_SET) != 0) {
      throw_error(env, "CONNECTOR_PATH_CHANGED", "CONNECTOR_PATH_CHANGED: " + path);
      return nullptr;
    }
    if (!read_open_file(env, file.get(), path, static_cast<uint32_t>(content.size()), &actual, &snapshot))
      return nullptr;
    if (actual != content) {
      throw_error(env, "CONNECTOR_PATH_CHANGED", "CONNECTOR_PATH_CHANGED: " + path);
      return nullptr;
    }
  }
  if (unlinkat(parent.get(), leaf.c_str(), 0) != 0) {
    throw_errno(env, "CONNECTOR_PATH_DELETE_FAILED", path);
    return nullptr;
  }
  napi_value result;
  napi_get_undefined(env, &result);
  return result;
}

bool bigint_argument(napi_env env, napi_value value, uint64_t* output) {
  bool lossless = false;
  if (napi_get_value_bigint_uint64(env, value, output, &lossless) != napi_ok || !lossless) {
    throw_error(env, "CONNECTOR_PATH_INVALID", "expected an unsigned path identity field");
    return false;
  }
  return true;
}

bool bool_argument(napi_env env, napi_value value, bool* output) {
  if (napi_get_value_bool(env, value, output) != napi_ok) {
    throw_error(env, "CONNECTOR_PATH_INVALID", "expected a boolean");
    return false;
  }
  return true;
}

uint64_t mtime_ns(const struct stat& status) {
#if defined(__APPLE__)
  return static_cast<uint64_t>(status.st_mtimespec.tv_sec) * 1000000000ULL +
         static_cast<uint64_t>(status.st_mtimespec.tv_nsec);
#else
  return static_cast<uint64_t>(status.st_mtim.tv_sec) * 1000000000ULL + static_cast<uint64_t>(status.st_mtim.tv_nsec);
#endif
}

uint64_t change_ns(const struct stat& status) {
#if defined(__APPLE__)
  return static_cast<uint64_t>(status.st_ctimespec.tv_sec) * 1000000000ULL +
         static_cast<uint64_t>(status.st_ctimespec.tv_nsec);
#else
  return static_cast<uint64_t>(status.st_ctim.tv_sec) * 1000000000ULL + static_cast<uint64_t>(status.st_ctim.tv_nsec);
#endif
}

} // namespace sapilume::secure_files

#endif
