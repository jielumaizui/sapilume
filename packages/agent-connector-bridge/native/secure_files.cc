#include <node_api.h>

#include <algorithm>
#include <atomic>
#include <cctype>
#include <cerrno>
#include <cmath>
#include <cstdint>
#include <cstring>
#include <cwctype>
#include <string>
#include <utility>
#include <vector>

#ifndef _WIN32
#include <dirent.h>
#include <fcntl.h>
#include <sys/file.h>
#include <sys/stat.h>
#include <sys/statvfs.h>
#include <sys/types.h>
#include <unistd.h>
#if defined(__APPLE__)
#include <sys/attr.h>
#else
#include <sys/syscall.h>
#endif
#else
#include <windows.h>
#include <aclapi.h>
#include <fcntl.h>
#include <io.h>
#include <winternl.h>
#include <secext.h>
#include <taskschd.h>
#endif

namespace {

constexpr size_t kMaximumPathBytes = 32 * 1024;
constexpr size_t kMaximumContentBytes = 8 * 1024 * 1024;

void throw_error(napi_env env, const char* code, const std::string& message) {
  napi_throw_error(env, code, message.c_str());
}

bool bounded_utf8_argument(napi_env env, napi_value value, size_t maximum, std::string* output) {
  size_t length = 0;
  if (napi_get_value_string_utf8(env, value, nullptr, 0, &length) != napi_ok || length > maximum) {
    throw_error(env, "CONNECTOR_PATH_INVALID", "expected bounded UTF-8 input");
    return false;
  }
  std::vector<char> buffer(length + 1);
  if (napi_get_value_string_utf8(env, value, buffer.data(), buffer.size(), &length) != napi_ok) {
    return false;
  }
  output->assign(buffer.data(), length);
  return true;
}

bool string_argument(napi_env env, napi_value value, std::string* output) {
  return bounded_utf8_argument(env, value, kMaximumPathBytes, output);
}

napi_value windows_desktop_unavailable(napi_env env, napi_callback_info) {
  throw_error(env, "WINDOWS_DESKTOP_UNAVAILABLE", "Windows desktop lifecycle is unavailable on this host");
  return nullptr;
}

bool content_argument(napi_env env, napi_value value, std::string* output) {
  return bounded_utf8_argument(env, value, kMaximumContentBytes, output);
}

bool uint_argument(napi_env env, napi_value value, uint32_t* output) {
  if (napi_get_value_uint32(env, value, output) != napi_ok) {
    throw_error(env, "CONNECTOR_PATH_INVALID", "expected a byte limit");
    return false;
  }
  return true;
}

bool path_segments(const std::string& path, std::vector<std::string>* output) {
  if (path.empty()) return false;
#ifndef _WIN32
  if (path.front() != '/') return false;
#if defined(__APPLE__)
  // macOS exposes these fixed system aliases as symlinks. Normalize only
  // these OS-owned prefixes before the no-follow walk; every user-controlled
  // component is still opened with O_NOFOLLOW below.
  std::string normalized = path;
  if (normalized == "/var" || normalized.rfind("/var/", 0) == 0 ||
      normalized == "/tmp" || normalized.rfind("/tmp/", 0) == 0 ||
      normalized == "/etc" || normalized.rfind("/etc/", 0) == 0) {
    normalized = "/private" + normalized;
  }
#else
  const std::string& normalized = path;
#endif
  size_t start = 1;
  while (start <= normalized.size()) {
    const size_t end = normalized.find('/', start);
    const std::string segment = normalized.substr(start, end == std::string::npos ? std::string::npos : end - start);
    if (!segment.empty()) {
      if (segment == "." || segment == "..") return false;
      output->push_back(segment);
    }
    if (end == std::string::npos) break;
    start = end + 1;
  }
  return true;
#else
  return false;
#endif
}

#ifndef _WIN32

std::atomic<uint64_t> temporary_file_nonce {0};

class FileDescriptor {
 public:
  explicit FileDescriptor(int value = -1) : value_(value) {}
  ~FileDescriptor() { if (value_ >= 0) close(value_); }
  FileDescriptor(const FileDescriptor&) = delete;
  FileDescriptor& operator=(const FileDescriptor&) = delete;
  FileDescriptor(FileDescriptor&& other) noexcept : value_(other.release()) {}
  FileDescriptor& operator=(FileDescriptor&& other) noexcept {
    if (this != &other) { if (value_ >= 0) close(value_); value_ = other.release(); }
    return *this;
  }
  int get() const { return value_; }
  int release() { const int value = value_; value_ = -1; return value; }
 private:
  int value_;
};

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
  FileDescriptor current(open("/", O_RDONLY | O_DIRECTORY | O_CLOEXEC));
  if (current.get() < 0) { throw_errno(env, "CONNECTOR_PATH_NOT_DIRECTORY", path); return false; }
  for (const std::string& segment : segments) {
    int next = openat(current.get(), segment.c_str(), O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
    if (next < 0 && errno == ENOENT && create) {
      if (mkdirat(current.get(), segment.c_str(), 0700) < 0 && errno != EEXIST) {
        throw_errno(env, "CONNECTOR_PATH_NOT_DIRECTORY", path);
        return false;
      }
      next = openat(current.get(), segment.c_str(), O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
    }
    if (next < 0) { throw_errno(env, "CONNECTOR_PATH_NOT_DIRECTORY", path); return false; }
    current = FileDescriptor(next);
  }
  *output = std::move(current);
  return true;
}

bool leaf_name(const std::string& leaf);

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

bool read_open_file(napi_env env, int fd, const std::string& path, uint32_t limit, std::string* output, FileSnapshot* snapshot) {
  struct stat stat {};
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
  struct stat after {};
  if (fstat(fd, &after) != 0 || !S_ISREG(after.st_mode) || after.st_dev != stat.st_dev || after.st_ino != stat.st_ino || after.st_size != stat.st_size) {
    throw_error(env, "CONNECTOR_PATH_CHANGED", "CONNECTOR_PATH_CHANGED: " + path);
    return false;
  }
  snapshot->dev = static_cast<uint64_t>(after.st_dev);
  snapshot->ino = static_cast<uint64_t>(after.st_ino);
  snapshot->size = static_cast<uint64_t>(after.st_size);
#if defined(__APPLE__)
  snapshot->mtime_ms = static_cast<uint64_t>(after.st_mtimespec.tv_sec) * 1000 + static_cast<uint64_t>(after.st_mtimespec.tv_nsec) / 1000000;
#else
  snapshot->mtime_ms = static_cast<uint64_t>(after.st_mtim.tv_sec) * 1000 + static_cast<uint64_t>(after.st_mtim.tv_nsec) / 1000000;
#endif
  return true;
}

bool append_open_file(napi_env env, int fd, const std::string& path, const std::string& content) {
  struct stat stat {};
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
  struct stat stat {};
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

std::string retained_complete_lines(const std::string& content, uint32_t retained_bytes) {
  const size_t start = content.size() > retained_bytes ? content.size() - retained_bytes : 0;
  const std::string retained = content.substr(start);
  const size_t first_newline = retained.find('\n');
  return first_newline == std::string::npos ? retained : retained.substr(first_newline + 1);
}

napi_value assert_directory(napi_env env, napi_callback_info info) {
  napi_value args[1]; size_t count = 1;
  napi_get_cb_info(env, info, &count, args, nullptr, nullptr);
  std::string path;
  if (count != 1 || !string_argument(env, args[0], &path)) return nullptr;
  FileDescriptor directory;
  if (!open_directory(env, path, false, &directory)) return nullptr;
  napi_value result; napi_get_undefined(env, &result); return result;
}

napi_value ensure_directory(napi_env env, napi_callback_info info) {
  napi_value args[1]; size_t count = 1;
  napi_get_cb_info(env, info, &count, args, nullptr, nullptr);
  std::string path;
  if (count != 1 || !string_argument(env, args[0], &path)) return nullptr;
  FileDescriptor directory;
  if (!open_directory(env, path, true, &directory)) return nullptr;
  napi_value result; napi_get_undefined(env, &result); return result;
}

napi_value read_file(napi_env env, napi_callback_info info) {
  napi_value args[2]; size_t count = 2;
  napi_get_cb_info(env, info, &count, args, nullptr, nullptr);
  std::string path; uint32_t limit = 0;
  if (count != 2 || !string_argument(env, args[0], &path) || !uint_argument(env, args[1], &limit)) return nullptr;
  FileDescriptor parent; std::string leaf;
  if (!open_parent(env, path, &parent, &leaf)) return nullptr;
  FileDescriptor file(openat(parent.get(), leaf.c_str(), O_RDONLY | O_NOFOLLOW | O_CLOEXEC));
  if (file.get() < 0) { throw_errno(env, "CONNECTOR_PATH_NOT_REGULAR_FILE", path); return nullptr; }
  std::string content; FileSnapshot snapshot {};
  if (!read_open_file(env, file.get(), path, limit, &content, &snapshot)) return nullptr;
  napi_value result; napi_create_object(env, &result);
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

napi_value append_bounded_file(napi_env env, napi_callback_info info) {
  napi_value args[4]; size_t count = 4;
  napi_get_cb_info(env, info, &count, args, nullptr, nullptr);
  std::string path; std::string content; uint32_t max_bytes = 0; uint32_t retained_bytes = 0;
  if (count != 4 || !string_argument(env, args[0], &path) || !content_argument(env, args[1], &content) ||
      !uint_argument(env, args[2], &max_bytes) || !uint_argument(env, args[3], &retained_bytes) ||
      max_bytes == 0 || retained_bytes == 0 || retained_bytes > max_bytes || content.size() > UINT32_MAX - max_bytes) {
    throw_error(env, "CONNECTOR_PATH_INVALID", "expected a bounded diagnostics append");
    return nullptr;
  }
  FileDescriptor parent; std::string leaf;
  if (!open_parent(env, path, &parent, &leaf)) return nullptr;
  FileDescriptor file(openat(parent.get(), leaf.c_str(), O_RDWR | O_CREAT | O_NOFOLLOW | O_CLOEXEC, 0600));
  if (file.get() < 0) { throw_errno(env, "CONNECTOR_PATH_NOT_REGULAR_FILE", path); return nullptr; }
  if (!lock_regular_file(env, file.get(), path)) return nullptr;
  if (lseek(file.get(), 0, SEEK_END) < 0) { throw_errno(env, "CONNECTOR_PATH_WRITE_FAILED", path); return nullptr; }
  if (!append_open_file(env, file.get(), path, content)) return nullptr;
  struct stat stat {};
  if (fstat(file.get(), &stat) != 0) { throw_errno(env, "CONNECTOR_PATH_WRITE_FAILED", path); return nullptr; }
  if (static_cast<uint64_t>(stat.st_size) > max_bytes) {
    if (lseek(file.get(), 0, SEEK_SET) < 0) { throw_errno(env, "CONNECTOR_PATH_WRITE_FAILED", path); return nullptr; }
    std::string existing; FileSnapshot snapshot {};
    if (!read_open_file(env, file.get(), path, max_bytes + static_cast<uint32_t>(content.size()), &existing, &snapshot)) return nullptr;
    const std::string retained = retained_complete_lines(existing, retained_bytes);
    if (ftruncate(file.get(), 0) != 0) { throw_errno(env, "CONNECTOR_PATH_WRITE_FAILED", path); return nullptr; }
    if (lseek(file.get(), 0, SEEK_SET) < 0) { throw_errno(env, "CONNECTOR_PATH_WRITE_FAILED", path); return nullptr; }
    if (!append_open_file(env, file.get(), path, retained)) return nullptr;
  }
  if (fsync(file.get()) != 0) { throw_errno(env, "CONNECTOR_PATH_WRITE_FAILED", path); return nullptr; }
  napi_value result; napi_get_undefined(env, &result); return result;
}

void remove_temporary_file(int parent, const std::string& temporary) {
  const int preserved = errno;
  unlinkat(parent, temporary.c_str(), 0);
  errno = preserved;
}

bool regular_or_missing_at(napi_env env, int parent, const std::string& leaf, const std::string& path) {
  struct stat status {};
  if (fstatat(parent, leaf.c_str(), &status, AT_SYMLINK_NOFOLLOW) == 0) {
    if (!S_ISREG(status.st_mode)) {
      throw_error(env, "CONNECTOR_PATH_NOT_REGULAR_FILE", "CONNECTOR_PATH_NOT_REGULAR_FILE: " + path);
      return false;
    }
    return true;
  }
  if (errno == ENOENT) return true;
  throw_errno(env, "CONNECTOR_PATH_NOT_REGULAR_FILE", path);
  return false;
}

napi_value replace_file(napi_env env, napi_callback_info info) {
  napi_value args[2]; size_t count = 2;
  napi_get_cb_info(env, info, &count, args, nullptr, nullptr);
  std::string path; std::string content;
  if (count != 2 || !string_argument(env, args[0], &path) || !content_argument(env, args[1], &content)) return nullptr;
  FileDescriptor parent; std::string leaf;
  if (!open_parent(env, path, &parent, &leaf)) return nullptr;
  const std::string temporary = "." + leaf + ".sapilume-" + std::to_string(getpid()) + "-" +
      std::to_string(temporary_file_nonce.fetch_add(1, std::memory_order_relaxed)) + ".tmp";
  FileDescriptor file(openat(parent.get(), temporary.c_str(), O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW | O_CLOEXEC, 0600));
  if (file.get() < 0) { throw_errno(env, "CONNECTOR_PATH_WRITE_FAILED", path); return nullptr; }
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
  napi_value result; napi_get_undefined(env, &result); return result;
}

napi_value create_file_if_missing_or_exact(napi_env env, napi_callback_info info) {
  napi_value args[2]; size_t count = 2;
  napi_get_cb_info(env, info, &count, args, nullptr, nullptr);
  std::string path; std::string content;
  if (count != 2 || !string_argument(env, args[0], &path) || !content_argument(env, args[1], &content)) return nullptr;
  FileDescriptor parent; std::string leaf;
  if (!open_parent(env, path, &parent, &leaf)) return nullptr;
  FileDescriptor existing(openat(parent.get(), leaf.c_str(), O_RDONLY | O_NOFOLLOW | O_CLOEXEC));
  if (existing.get() >= 0) {
    std::string actual; FileSnapshot snapshot {};
    if (!read_open_file(env, existing.get(), path, static_cast<uint32_t>(content.size()), &actual, &snapshot)) return nullptr;
    if (actual != content) {
      throw_error(env, "CONNECTOR_PATH_CONTENT_MISMATCH", "CONNECTOR_PATH_CONTENT_MISMATCH: " + path);
      return nullptr;
    }
    napi_value result; napi_get_boolean(env, false, &result); return result;
  }
  if (errno != ENOENT) { throw_errno(env, "CONNECTOR_PATH_NOT_REGULAR_FILE", path); return nullptr; }
  FileDescriptor created(openat(parent.get(), leaf.c_str(), O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW | O_CLOEXEC, 0600));
  if (created.get() < 0) { throw_errno(env, "CONNECTOR_PATH_CONTENT_MISMATCH", path); return nullptr; }
  if (!append_open_file(env, created.get(), path, content)) return nullptr;
  if (fsync(created.get()) != 0) { throw_errno(env, "CONNECTOR_PATH_WRITE_FAILED", path); return nullptr; }
  napi_value result; napi_get_boolean(env, true, &result); return result;
}

napi_value remove_file_if_exact(napi_env env, napi_callback_info info) {
  napi_value args[2]; size_t count = 2;
  napi_get_cb_info(env, info, &count, args, nullptr, nullptr);
  std::string path; std::string content;
  if (count != 2 || !string_argument(env, args[0], &path) || !content_argument(env, args[1], &content)) return nullptr;
  FileDescriptor parent; std::string leaf;
  if (!open_parent(env, path, &parent, &leaf)) return nullptr;
  FileDescriptor file(openat(parent.get(), leaf.c_str(), O_RDONLY | O_NOFOLLOW | O_CLOEXEC));
  if (file.get() < 0) { throw_errno(env, "CONNECTOR_PATH_NOT_REGULAR_FILE", path); return nullptr; }
  std::string actual; FileSnapshot snapshot {};
  if (!read_open_file(env, file.get(), path, static_cast<uint32_t>(content.size()), &actual, &snapshot)) return nullptr;
  if (actual != content) {
    throw_error(env, "CONNECTOR_PATH_CONTENT_MISMATCH", "CONNECTOR_PATH_CONTENT_MISMATCH: " + path);
    return nullptr;
  }
  if (unlinkat(parent.get(), leaf.c_str(), 0) != 0) { throw_errno(env, "CONNECTOR_PATH_DELETE_FAILED", path); return nullptr; }
  napi_value result; napi_get_undefined(env, &result); return result;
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

bool leaf_name(const std::string& leaf) {
  if (leaf.empty() || leaf.size() > 255 || leaf == "." || leaf == ".." || leaf.back() == '.' || leaf.back() == ' '
      || leaf.find_first_of("\\\\/:*?\"<>|") != std::string::npos || leaf.find('\0') != std::string::npos) return false;
  std::string stem = leaf.substr(0, leaf.find('.'));
  std::transform(stem.begin(), stem.end(), stem.begin(), [](unsigned char value) {
    return static_cast<char>(std::toupper(value));
  });
  if (stem == "CON" || stem == "PRN" || stem == "AUX" || stem == "NUL") return false;
  if (stem.size() == 4 && (stem.rfind("COM", 0) == 0 || stem.rfind("LPT", 0) == 0)
      && stem[3] >= '1' && stem[3] <= '9') return false;
  return true;
}

uint64_t mtime_ns(const struct stat& status) {
#if defined(__APPLE__)
  return static_cast<uint64_t>(status.st_mtimespec.tv_sec) * 1000000000ULL + static_cast<uint64_t>(status.st_mtimespec.tv_nsec);
#else
  return static_cast<uint64_t>(status.st_mtim.tv_sec) * 1000000000ULL + static_cast<uint64_t>(status.st_mtim.tv_nsec);
#endif
}

bool owner_only_directory(napi_env env, int fd, const std::string& path, bool repair) {
  struct stat status {};
  if (fstat(fd, &status) != 0 || !S_ISDIR(status.st_mode)) {
    throw_error(env, "CONNECTOR_PATH_NOT_DIRECTORY", "CONNECTOR_PATH_NOT_DIRECTORY: " + path);
    return false;
  }
  if (status.st_uid != geteuid()) {
    throw_error(env, "CONNECTOR_PATH_OWNER_ONLY_INVALID", "directory is not owned by the current user: " + path);
    return false;
  }
  if (repair && fchmod(fd, 0700) != 0) {
    throw_errno(env, "CONNECTOR_PATH_OWNER_ONLY_INVALID", path);
    return false;
  }
  if ((status.st_mode & 07777) != 0700) {
    if (!repair) {
      throw_error(env, "CONNECTOR_PATH_OWNER_ONLY_INVALID", "directory is not owner-only: " + path);
      return false;
    }
    if (fstat(fd, &status) != 0 || (status.st_mode & 07777) != 0700) {
      throw_error(env, "CONNECTOR_PATH_OWNER_ONLY_INVALID", "directory permissions could not be sealed: " + path);
      return false;
    }
  }
  return true;
}

/** A user-visible publish parent may be readable, but no other uid may edit names in it. */
bool publish_directory(napi_env env, int fd, const std::string& path) {
  struct stat status {};
  if (fstat(fd, &status) != 0 || !S_ISDIR(status.st_mode)) {
    throw_error(env, "CONNECTOR_PATH_NOT_DIRECTORY", "CONNECTOR_PATH_NOT_DIRECTORY: " + path);
    return false;
  }
  if (status.st_uid != geteuid() || (status.st_mode & 0022) != 0) {
    throw_error(env, "CONNECTOR_PATH_PUBLISH_DIRECTORY_INVALID", "publication directory is writable by another user: " + path);
    return false;
  }
  return true;
}

bool owner_only_regular_file(napi_env env, int fd, const std::string& path, bool require_single_link, struct stat* output) {
  struct stat status {};
  if (fstat(fd, &status) != 0 || !S_ISREG(status.st_mode)) {
    throw_error(env, "CONNECTOR_PATH_NOT_REGULAR_FILE", "CONNECTOR_PATH_NOT_REGULAR_FILE: " + path);
    return false;
  }
  if (status.st_uid != geteuid() || (status.st_mode & 07777) != 0600) {
    throw_error(env, "CONNECTOR_PATH_OWNER_ONLY_INVALID", "regular file is not owner-only: " + path);
    return false;
  }
  if (require_single_link && status.st_nlink != 1) {
    throw_error(env, "CONNECTOR_PATH_OWNER_ONLY_INVALID", "regular file has an unexpected hard link: " + path);
    return false;
  }
  *output = status;
  return true;
}

bool owner_only_artifact_regular_file(napi_env env, int fd, const std::string& path,
                                      bool executable, struct stat* output) {
  struct stat status {};
  if (fstat(fd, &status) != 0 || !S_ISREG(status.st_mode)) {
    throw_error(env, "CONNECTOR_PATH_NOT_REGULAR_FILE", "CONNECTOR_PATH_NOT_REGULAR_FILE: " + path);
    return false;
  }
  const mode_t expected_mode = executable ? 0700 : 0600;
  if (status.st_uid != geteuid() || (status.st_mode & 07777) != expected_mode || status.st_nlink != 1) {
    throw_error(env, "CONNECTOR_PATH_OWNER_ONLY_INVALID", "artifact file is not owner-only: " + path);
    return false;
  }
  *output = status;
  return true;
}

napi_value directory_identity_value(napi_env env, const std::string& path, const struct stat& status) {
  napi_value result; napi_create_object(env, &result);
  napi_value value;
  napi_create_string_utf8(env, path.data(), path.size(), &value); napi_set_named_property(env, result, "path", value);
  napi_create_bigint_uint64(env, static_cast<uint64_t>(status.st_dev), &value); napi_set_named_property(env, result, "dev", value);
  napi_create_bigint_uint64(env, static_cast<uint64_t>(status.st_ino), &value); napi_set_named_property(env, result, "ino", value);
  return result;
}

napi_value regular_file_identity_value(napi_env env, const std::string& path, const struct stat& status) {
  napi_value result = directory_identity_value(env, path, status);
  napi_value value;
  napi_create_double(env, static_cast<double>(status.st_size), &value); napi_set_named_property(env, result, "size", value);
  napi_create_bigint_uint64(env, mtime_ns(status), &value); napi_set_named_property(env, result, "mtimeNs", value);
  return result;
}

bool expected_regular_identity(napi_env env, const struct stat& status, napi_value dev, napi_value ino, napi_value size, napi_value mtime, const std::string& path) {
  uint64_t expected_dev = 0; uint64_t expected_ino = 0; uint64_t expected_mtime = 0;
  double expected_size = 0;
  if (!bigint_argument(env, dev, &expected_dev) || !bigint_argument(env, ino, &expected_ino)
      || napi_get_value_double(env, size, &expected_size) != napi_ok || !bigint_argument(env, mtime, &expected_mtime)
      || expected_size < 0 || expected_size > static_cast<double>(INT64_MAX) || std::floor(expected_size) != expected_size) {
    throw_error(env, "CONNECTOR_PATH_INVALID", "invalid regular file identity");
    return false;
  }
  if (static_cast<uint64_t>(status.st_dev) != expected_dev || static_cast<uint64_t>(status.st_ino) != expected_ino
      || static_cast<uint64_t>(status.st_size) != static_cast<uint64_t>(expected_size) || mtime_ns(status) != expected_mtime) {
    throw_error(env, "CONNECTOR_PATH_CHANGED", "CONNECTOR_PATH_CHANGED: " + path);
    return false;
  }
  return true;
}

napi_value describe_directory(napi_env env, napi_callback_info info) {
  napi_value args[2]; size_t count = 2;
  napi_get_cb_info(env, info, &count, args, nullptr, nullptr);
  std::string path; bool owner_only = false;
  if (count != 2 || !string_argument(env, args[0], &path) || !bool_argument(env, args[1], &owner_only)) return nullptr;
  FileDescriptor directory;
  if (!open_directory(env, path, false, &directory)) return nullptr;
  if (owner_only && !owner_only_directory(env, directory.get(), path, false)) return nullptr;
  struct stat status {};
  if (fstat(directory.get(), &status) != 0 || !S_ISDIR(status.st_mode)) { throw_errno(env, "CONNECTOR_PATH_NOT_DIRECTORY", path); return nullptr; }
  return directory_identity_value(env, path, status);
}

napi_value describe_publish_directory(napi_env env, napi_callback_info info) {
  napi_value args[1]; size_t count = 1;
  napi_get_cb_info(env, info, &count, args, nullptr, nullptr);
  std::string path;
  if (count != 1 || !string_argument(env, args[0], &path)) return nullptr;
  FileDescriptor directory;
  if (!open_directory(env, path, false, &directory) || !publish_directory(env, directory.get(), path)) return nullptr;
  struct stat status {};
  if (fstat(directory.get(), &status) != 0) { throw_errno(env, "CONNECTOR_PATH_NOT_DIRECTORY", path); return nullptr; }
  return directory_identity_value(env, path, status);
}

napi_value ensure_owner_only_directory(napi_env env, napi_callback_info info) {
  napi_value args[1]; size_t count = 1;
  napi_get_cb_info(env, info, &count, args, nullptr, nullptr);
  std::string path;
  if (count != 1 || !string_argument(env, args[0], &path)) return nullptr;
  FileDescriptor directory;
  if (!open_directory(env, path, true, &directory) || !owner_only_directory(env, directory.get(), path, true)) return nullptr;
  struct stat status {};
  if (fstat(directory.get(), &status) != 0) { throw_errno(env, "CONNECTOR_PATH_NOT_DIRECTORY", path); return nullptr; }
  return directory_identity_value(env, path, status);
}

napi_value create_owner_only_directory(napi_env env, napi_callback_info info) {
  napi_value args[4]; size_t count = 4;
  napi_get_cb_info(env, info, &count, args, nullptr, nullptr);
  std::string parent_path; std::string leaf;
  uint64_t expected_dev = 0; uint64_t expected_ino = 0;
  if (count != 4 || !string_argument(env, args[0], &parent_path) || !bigint_argument(env, args[1], &expected_dev)
      || !bigint_argument(env, args[2], &expected_ino) || !string_argument(env, args[3], &leaf) || !leaf_name(leaf)) {
    throw_error(env, "CONNECTOR_PATH_INVALID", "expected an owner-only directory leaf");
    return nullptr;
  }
  FileDescriptor parent;
  if (!open_directory(env, parent_path, false, &parent)) return nullptr;
  struct stat parent_status {};
  if (fstat(parent.get(), &parent_status) != 0) {
    throw_errno(env, "CONNECTOR_PATH_NOT_DIRECTORY", parent_path);
    return nullptr;
  }
  if (static_cast<uint64_t>(parent_status.st_dev) != expected_dev
      || static_cast<uint64_t>(parent_status.st_ino) != expected_ino) {
    throw_error(env, "CONNECTOR_PATH_CHANGED", "CONNECTOR_PATH_CHANGED: " + parent_path);
    return nullptr;
  }
  if (!owner_only_directory(env, parent.get(), parent_path, false)) return nullptr;
  if (mkdirat(parent.get(), leaf.c_str(), 0700) != 0) { throw_errno(env, "CONNECTOR_PATH_CREATE_FAILED", parent_path + "/" + leaf); return nullptr; }
  FileDescriptor directory(openat(parent.get(), leaf.c_str(), O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC));
  const std::string path = parent_path + "/" + leaf;
  if (directory.get() < 0) { throw_errno(env, "CONNECTOR_PATH_CREATE_FAILED", path); return nullptr; }
  if (!owner_only_directory(env, directory.get(), path, true)) return nullptr;
  struct stat status {};
  if (fstat(directory.get(), &status) != 0) { throw_errno(env, "CONNECTOR_PATH_NOT_DIRECTORY", path); return nullptr; }
  if (fsync(parent.get()) != 0) { throw_errno(env, "CONNECTOR_PATH_CREATE_FAILED", path); return nullptr; }
  return directory_identity_value(env, path, status);
}

napi_value publish_owner_only_directory(napi_env env, napi_callback_info info) {
  napi_value args[6]; size_t count = 6;
  napi_get_cb_info(env, info, &count, args, nullptr, nullptr);
  std::string staging_path; std::string destination_path;
  uint64_t expected_dev = 0; uint64_t expected_ino = 0; uint64_t expected_parent_dev = 0; uint64_t expected_parent_ino = 0;
  if (count != 6 || !string_argument(env, args[0], &staging_path) || !string_argument(env, args[1], &destination_path)
      || !bigint_argument(env, args[2], &expected_dev) || !bigint_argument(env, args[3], &expected_ino)
      || !bigint_argument(env, args[4], &expected_parent_dev) || !bigint_argument(env, args[5], &expected_parent_ino)) return nullptr;
  FileDescriptor staging_parent; FileDescriptor destination_parent; std::string staging_leaf; std::string destination_leaf;
  if (!open_parent(env, staging_path, &staging_parent, &staging_leaf)
      || !open_parent(env, destination_path, &destination_parent, &destination_leaf)) return nullptr;
  struct stat staging_parent_status {}; struct stat destination_parent_status {};
  if (fstat(staging_parent.get(), &staging_parent_status) != 0 || fstat(destination_parent.get(), &destination_parent_status) != 0
      || static_cast<uint64_t>(staging_parent_status.st_dev) != expected_parent_dev
      || static_cast<uint64_t>(staging_parent_status.st_ino) != expected_parent_ino
      || staging_parent_status.st_dev != destination_parent_status.st_dev || staging_parent_status.st_ino != destination_parent_status.st_ino
      || !owner_only_directory(env, staging_parent.get(), staging_path, false)) {
    throw_error(env, "CONNECTOR_PATH_CHANGED", "staging and destination do not share the expected owner-only parent");
    return nullptr;
  }
  FileDescriptor staging(openat(staging_parent.get(), staging_leaf.c_str(), O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC));
  struct stat staging_status {};
  if (staging.get() < 0 || !owner_only_directory(env, staging.get(), staging_path, false) || fstat(staging.get(), &staging_status) != 0
      || static_cast<uint64_t>(staging_status.st_dev) != expected_dev || static_cast<uint64_t>(staging_status.st_ino) != expected_ino) {
    throw_error(env, "CONNECTOR_PATH_CHANGED", "staging directory identity changed before publication");
    return nullptr;
  }
  struct stat destination_status {};
  if (fstatat(destination_parent.get(), destination_leaf.c_str(), &destination_status, AT_SYMLINK_NOFOLLOW) == 0 || errno != ENOENT) {
    throw_error(env, "CONNECTOR_PATH_DESTINATION_EXISTS", "destination directory already exists: " + destination_path);
    return nullptr;
  }
#if defined(__APPLE__)
  if (renameatx_np(staging_parent.get(), staging_leaf.c_str(), destination_parent.get(), destination_leaf.c_str(), RENAME_EXCL) != 0) {
#else
  if (syscall(SYS_renameat2, staging_parent.get(), staging_leaf.c_str(), destination_parent.get(), destination_leaf.c_str(), 1) != 0) {
#endif
    throw_errno(env, "CONNECTOR_PATH_PUBLISH_FAILED", destination_path);
    return nullptr;
  }
  FileDescriptor published(openat(destination_parent.get(), destination_leaf.c_str(), O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC));
  struct stat published_status {};
  if (published.get() < 0 || !owner_only_directory(env, published.get(), destination_path, false)
      || fstat(published.get(), &published_status) != 0 || published_status.st_dev != staging_status.st_dev || published_status.st_ino != staging_status.st_ino
      || fsync(destination_parent.get()) != 0) {
    throw_error(env, "CONNECTOR_PATH_PUBLISH_FAILED", "published directory identity could not be verified: " + destination_path);
    return nullptr;
  }
  return directory_identity_value(env, destination_path, published_status);
}

napi_value describe_owner_only_regular_file(napi_env env, napi_callback_info info) {
  napi_value args[2]; size_t count = 2;
  napi_get_cb_info(env, info, &count, args, nullptr, nullptr);
  std::string path; bool require_single_link = false;
  if (count != 2 || !string_argument(env, args[0], &path) || !bool_argument(env, args[1], &require_single_link)) return nullptr;
  FileDescriptor parent; std::string leaf;
  if (!open_parent(env, path, &parent, &leaf)) return nullptr;
  FileDescriptor file(openat(parent.get(), leaf.c_str(), O_RDONLY | O_NOFOLLOW | O_CLOEXEC));
  if (file.get() < 0) { throw_errno(env, "CONNECTOR_PATH_NOT_REGULAR_FILE", path); return nullptr; }
  struct stat status {};
  if (!owner_only_regular_file(env, file.get(), path, require_single_link, &status)) return nullptr;
  return regular_file_identity_value(env, path, status);
}

napi_value create_owner_only_regular_file(napi_env env, napi_callback_info info) {
  napi_value args[4]; size_t count = 4;
  napi_get_cb_info(env, info, &count, args, nullptr, nullptr);
  std::string parent_path; std::string leaf;
  uint64_t expected_dev = 0; uint64_t expected_ino = 0;
  if (count != 4 || !string_argument(env, args[0], &parent_path) || !bigint_argument(env, args[1], &expected_dev)
      || !bigint_argument(env, args[2], &expected_ino) || !string_argument(env, args[3], &leaf) || !leaf_name(leaf)) {
    throw_error(env, "CONNECTOR_PATH_INVALID", "expected one canonical regular-file leaf");
    return nullptr;
  }
  FileDescriptor parent;
  if (!open_directory(env, parent_path, false, &parent)) return nullptr;
  struct stat parent_status {};
  if (fstat(parent.get(), &parent_status) != 0 || static_cast<uint64_t>(parent_status.st_dev) != expected_dev
      || static_cast<uint64_t>(parent_status.st_ino) != expected_ino) {
    throw_error(env, "CONNECTOR_PATH_CHANGED", "CONNECTOR_PATH_CHANGED: " + parent_path);
    return nullptr;
  }
  // Creation is the mutation that closes the path-check/create window.  Do
  // not rely on the TypeScript caller's earlier directory probe: verify the
  // same descriptor immediately before naming the new leaf.
  if (!publish_directory(env, parent.get(), parent_path)) return nullptr;
  const std::string path = parent_path + "/" + leaf;
  FileDescriptor file(openat(parent.get(), leaf.c_str(), O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW | O_CLOEXEC, 0600));
  if (file.get() < 0) { throw_errno(env, "CONNECTOR_PATH_CREATE_FAILED", path); return nullptr; }
  struct stat status {};
  if (!owner_only_regular_file(env, file.get(), path, true, &status)) return nullptr;
  napi_value result; napi_create_int32(env, file.release(), &result); return result;
}

napi_value ensure_owner_only_scratch_directory(napi_env env, napi_callback_info info) {
  return ensure_owner_only_directory(env, info);
}

napi_value describe_owner_only_scratch_directory(napi_env env, napi_callback_info info) {
  napi_value args[1]; size_t count = 1;
  napi_get_cb_info(env, info, &count, args, nullptr, nullptr);
  std::string path;
  if (count != 1 || !string_argument(env, args[0], &path)) return nullptr;
  FileDescriptor directory;
  if (!open_directory(env, path, false, &directory) || !owner_only_directory(env, directory.get(), path, false)) return nullptr;
  struct stat status {};
  if (fstat(directory.get(), &status) != 0) { throw_errno(env, "CONNECTOR_PATH_NOT_DIRECTORY", path); return nullptr; }
  return directory_identity_value(env, path, status);
}

napi_value create_owner_only_scratch_directory(napi_env env, napi_callback_info info) {
  return create_owner_only_directory(env, info);
}

napi_value create_owner_only_scratch_regular_file(napi_env env, napi_callback_info info) {
  return create_owner_only_regular_file(env, info);
}

napi_value stabilize_owner_only_scratch_regular_file(napi_env env, napi_callback_info info) {
  return describe_owner_only_regular_file(env, info);
}

napi_value open_owner_only_regular_file(napi_env env, napi_callback_info info) {
  napi_value args[6]; size_t count = 6;
  napi_get_cb_info(env, info, &count, args, nullptr, nullptr);
  std::string path; bool require_single_link = false;
  if (count != 6 || !string_argument(env, args[0], &path)
      || !bool_argument(env, args[5], &require_single_link)) return nullptr;
  FileDescriptor parent; std::string leaf;
  if (!open_parent(env, path, &parent, &leaf)) return nullptr;
  FileDescriptor file(openat(parent.get(), leaf.c_str(), O_RDONLY | O_NOFOLLOW | O_CLOEXEC));
  if (file.get() < 0) { throw_errno(env, "CONNECTOR_PATH_NOT_REGULAR_FILE", path); return nullptr; }
  struct stat status {};
  if (!owner_only_regular_file(env, file.get(), path, require_single_link, &status)
      || !expected_regular_identity(env, status, args[1], args[2], args[3], args[4], path)) return nullptr;
  napi_value result; napi_create_int32(env, file.release(), &result); return result;
}

napi_value remove_owner_only_regular_file(napi_env env, napi_callback_info info) {
  napi_value args[5]; size_t count = 5;
  napi_get_cb_info(env, info, &count, args, nullptr, nullptr);
  std::string path;
  if (count != 5 || !string_argument(env, args[0], &path)) return nullptr;
  FileDescriptor parent; std::string leaf;
  if (!open_parent(env, path, &parent, &leaf)) return nullptr;
  if (!publish_directory(env, parent.get(), path)) return nullptr;
  FileDescriptor file(openat(parent.get(), leaf.c_str(), O_RDONLY | O_NOFOLLOW | O_CLOEXEC));
  if (file.get() < 0) { throw_errno(env, "CONNECTOR_PATH_NOT_REGULAR_FILE", path); return nullptr; }
  struct stat status {};
  if (!owner_only_regular_file(env, file.get(), path, false, &status)
      || !expected_regular_identity(env, status, args[1], args[2], args[3], args[4], path)) return nullptr;
  if (unlinkat(parent.get(), leaf.c_str(), 0) != 0 || fsync(parent.get()) != 0) { throw_errno(env, "CONNECTOR_PATH_DELETE_FAILED", path); return nullptr; }
  napi_value result; napi_get_undefined(env, &result); return result;
}

napi_value remove_owner_only_artifact_regular_file(napi_env env, napi_callback_info info) {
  napi_value args[6]; size_t count = 6;
  napi_get_cb_info(env, info, &count, args, nullptr, nullptr);
  std::string path; bool executable = false;
  if (count != 6 || !string_argument(env, args[0], &path) || !bool_argument(env, args[5], &executable)) return nullptr;
  FileDescriptor parent; std::string leaf;
  if (!open_parent(env, path, &parent, &leaf)) return nullptr;
  if (!publish_directory(env, parent.get(), path)) return nullptr;
  FileDescriptor file(openat(parent.get(), leaf.c_str(), O_RDONLY | O_NOFOLLOW | O_CLOEXEC));
  if (file.get() < 0) { throw_errno(env, "CONNECTOR_PATH_NOT_REGULAR_FILE", path); return nullptr; }
  struct stat status {};
  if (!owner_only_artifact_regular_file(env, file.get(), path, executable, &status)
      || !expected_regular_identity(env, status, args[1], args[2], args[3], args[4], path)) return nullptr;
  if (unlinkat(parent.get(), leaf.c_str(), 0) != 0 || fsync(parent.get()) != 0) {
    throw_errno(env, "CONNECTOR_PATH_DELETE_FAILED", path);
    return nullptr;
  }
  napi_value result; napi_get_undefined(env, &result); return result;
}

napi_value leaf_is_absent(napi_env env, napi_callback_info info) {
  napi_value args[3]; size_t count = 3;
  napi_get_cb_info(env, info, &count, args, nullptr, nullptr);
  std::string path; uint64_t expected_dev = 0; uint64_t expected_ino = 0;
  if (count != 3 || !string_argument(env, args[0], &path) || !bigint_argument(env, args[1], &expected_dev)
      || !bigint_argument(env, args[2], &expected_ino)) return nullptr;
  FileDescriptor parent; std::string leaf;
  if (!open_parent(env, path, &parent, &leaf)) return nullptr;
  if (!publish_directory(env, parent.get(), path)) return nullptr;
  struct stat parent_status {};
  if (fstat(parent.get(), &parent_status) != 0 || static_cast<uint64_t>(parent_status.st_dev) != expected_dev
      || static_cast<uint64_t>(parent_status.st_ino) != expected_ino) {
    throw_error(env, "CONNECTOR_PATH_CHANGED", "CONNECTOR_PATH_CHANGED: " + path);
    return nullptr;
  }
  struct stat status {};
  const int result = fstatat(parent.get(), leaf.c_str(), &status, AT_SYMLINK_NOFOLLOW);
  if (result != 0 && errno != ENOENT) { throw_errno(env, "CONNECTOR_PATH_NOT_REGULAR_FILE", path); return nullptr; }
  napi_value value; napi_get_boolean(env, result != 0, &value); return value;
}

napi_value publish_owner_only_regular_file(napi_env env, napi_callback_info info) {
  napi_value args[8]; size_t count = 8;
  napi_get_cb_info(env, info, &count, args, nullptr, nullptr);
  std::string staging_path; std::string destination_path;
  uint64_t expected_parent_dev = 0; uint64_t expected_parent_ino = 0;
  if (count != 8 || !string_argument(env, args[0], &staging_path) || !string_argument(env, args[1], &destination_path)
      || !bigint_argument(env, args[6], &expected_parent_dev) || !bigint_argument(env, args[7], &expected_parent_ino)) return nullptr;
  FileDescriptor staging_parent; FileDescriptor destination_parent; std::string staging_leaf; std::string destination_leaf;
  if (!open_parent(env, staging_path, &staging_parent, &staging_leaf) || !open_parent(env, destination_path, &destination_parent, &destination_leaf)) return nullptr;
  struct stat staging_parent_status {}; struct stat destination_parent_status {};
  if (fstat(staging_parent.get(), &staging_parent_status) != 0 || fstat(destination_parent.get(), &destination_parent_status) != 0
      || staging_parent_status.st_dev != destination_parent_status.st_dev || staging_parent_status.st_ino != destination_parent_status.st_ino) {
    throw_error(env, "CONNECTOR_PATH_CHANGED", "staging and destination do not share one held parent");
    return nullptr;
  }
  if (static_cast<uint64_t>(destination_parent_status.st_dev) != expected_parent_dev
      || static_cast<uint64_t>(destination_parent_status.st_ino) != expected_parent_ino) {
    throw_error(env, "CONNECTOR_PATH_CHANGED", "CONNECTOR_PATH_CHANGED: " + destination_path);
    return nullptr;
  }
  if (!publish_directory(env, staging_parent.get(), staging_path)
      || !publish_directory(env, destination_parent.get(), destination_path)) return nullptr;
  FileDescriptor staging(openat(staging_parent.get(), staging_leaf.c_str(), O_RDONLY | O_NOFOLLOW | O_CLOEXEC));
  if (staging.get() < 0) { throw_errno(env, "CONNECTOR_PATH_NOT_REGULAR_FILE", staging_path); return nullptr; }
  struct stat status {};
  if (!owner_only_regular_file(env, staging.get(), staging_path, true, &status)
      || !expected_regular_identity(env, status, args[2], args[3], args[4], args[5], staging_path)) return nullptr;
  struct stat destination_status {};
  if (fstatat(destination_parent.get(), destination_leaf.c_str(), &destination_status, AT_SYMLINK_NOFOLLOW) == 0 || errno != ENOENT) {
    throw_error(env, "CONNECTOR_PATH_DESTINATION_EXISTS", "destination leaf already exists: " + destination_path);
    return nullptr;
  }
  if (linkat(staging_parent.get(), staging_leaf.c_str(), destination_parent.get(), destination_leaf.c_str(), 0) != 0) {
    throw_errno(env, "CONNECTOR_PATH_PUBLISH_FAILED", destination_path); return nullptr;
  }
  FileDescriptor published(openat(destination_parent.get(), destination_leaf.c_str(), O_RDONLY | O_NOFOLLOW | O_CLOEXEC));
  struct stat published_status {};
  if (published.get() < 0 || !owner_only_regular_file(env, published.get(), destination_path, false, &published_status)
      || published_status.st_dev != status.st_dev || published_status.st_ino != status.st_ino
      || fsync(staging.get()) != 0 || fsync(destination_parent.get()) != 0) {
    throw_errno(env, "CONNECTOR_PATH_PUBLISH_FAILED", destination_path); return nullptr;
  }
  return regular_file_identity_value(env, destination_path, published_status);
}

napi_value available_bytes(napi_env env, napi_callback_info info) {
  napi_value args[1]; size_t count = 1;
  napi_get_cb_info(env, info, &count, args, nullptr, nullptr);
  std::string path;
  if (count != 1 || !string_argument(env, args[0], &path)) return nullptr;
  FileDescriptor directory;
  if (!open_directory(env, path, false, &directory)) return nullptr;
  struct statvfs filesystem {};
  if (fstatvfs(directory.get(), &filesystem) != 0) { throw_errno(env, "CONNECTOR_PATH_NOT_DIRECTORY", path); return nullptr; }
  const uint64_t block_size = filesystem.f_frsize == 0 ? filesystem.f_bsize : filesystem.f_frsize;
  if (block_size == 0) {
    throw_error(env, "CONNECTOR_PATH_NOT_DIRECTORY", "filesystem did not report a block size: " + path);
    return nullptr;
  }
  const uint64_t bytes = filesystem.f_bavail > UINT64_MAX / block_size
      ? UINT64_MAX : static_cast<uint64_t>(filesystem.f_bavail) * block_size;
  napi_value value; napi_create_bigint_uint64(env, bytes, &value); return value;
}

napi_value owner_only_directory_entries(napi_env env, napi_callback_info info) {
  napi_value args[2]; size_t count = 2;
  napi_get_cb_info(env, info, &count, args, nullptr, nullptr);
  std::string path; uint32_t max_entries = 0;
  if (count != 2 || !string_argument(env, args[0], &path)
      || napi_get_value_uint32(env, args[1], &max_entries) != napi_ok || max_entries == 0) {
    throw_error(env, "CONNECTOR_PATH_INVALID", "expected a positive directory entry limit");
    return nullptr;
  }
  FileDescriptor directory;
  if (!open_directory(env, path, false, &directory) || !owner_only_directory(env, directory.get(), path, false)) return nullptr;
  const int duplicate = dup(directory.get());
  if (duplicate < 0) { throw_errno(env, "CONNECTOR_PATH_NOT_DIRECTORY", path); return nullptr; }
  DIR* stream = fdopendir(duplicate);
  if (stream == nullptr) {
    close(duplicate);
    throw_errno(env, "CONNECTOR_PATH_NOT_DIRECTORY", path);
    return nullptr;
  }
  napi_value result; napi_create_array(env, &result);
  uint32_t index = 0;
  errno = 0;
  while (dirent* entry = readdir(stream)) {
    const std::string leaf(entry->d_name);
    if (leaf == "." || leaf == "..") continue;
    if (!leaf_name(leaf)) {
      closedir(stream);
      throw_error(env, "CONNECTOR_PATH_INVALID", "directory contains a non-canonical leaf: " + path);
      return nullptr;
    }
    if (index >= max_entries) {
      closedir(stream);
      throw_error(env, "CONNECTOR_PATH_LIMIT_EXCEEDED", "directory entry limit exceeded: " + path);
      return nullptr;
    }
    napi_value value; napi_create_string_utf8(env, leaf.data(), leaf.size(), &value);
    napi_set_element(env, result, index, value);
    index += 1;
  }
  const int read_error = errno;
  if (closedir(stream) != 0 || read_error != 0) {
    throw_errno(env, "CONNECTOR_PATH_NOT_DIRECTORY", path);
    return nullptr;
  }
  return result;
}

napi_value owner_only_scratch_directory_entries(napi_env env, napi_callback_info info) {
  return owner_only_directory_entries(env, info);
}

napi_value sync_directory(napi_env env, napi_callback_info info) {
  napi_value args[1]; size_t count = 1;
  napi_get_cb_info(env, info, &count, args, nullptr, nullptr);
  std::string path;
  if (count != 1 || !string_argument(env, args[0], &path)) return nullptr;
  FileDescriptor directory;
  if (!open_directory(env, path, false, &directory)) return nullptr;
  if (fsync(directory.get()) != 0) { throw_errno(env, "CONNECTOR_PATH_WRITE_FAILED", path); return nullptr; }
  napi_value result; napi_get_undefined(env, &result); return result;
}

napi_value sync_regular_file(napi_env env, napi_callback_info info) {
  napi_value args[1]; size_t count = 1;
  napi_get_cb_info(env, info, &count, args, nullptr, nullptr);
  std::string path;
  if (count != 1 || !string_argument(env, args[0], &path)) return nullptr;
  FileDescriptor parent; std::string leaf;
  if (!open_parent(env, path, &parent, &leaf)) return nullptr;
  FileDescriptor file(openat(parent.get(), leaf.c_str(), O_RDONLY | O_NOFOLLOW | O_CLOEXEC));
  if (file.get() < 0) { throw_errno(env, "CONNECTOR_PATH_NOT_REGULAR_FILE", path); return nullptr; }
  struct stat status {};
  if (fstat(file.get(), &status) != 0 || !S_ISREG(status.st_mode)) {
    throw_error(env, "CONNECTOR_PATH_NOT_REGULAR_FILE", "CONNECTOR_PATH_NOT_REGULAR_FILE: " + path);
    return nullptr;
  }
  if (fsync(file.get()) != 0) { throw_errno(env, "CONNECTOR_PATH_WRITE_FAILED", path); return nullptr; }
  napi_value result; napi_get_undefined(env, &result); return result;
}

napi_value remove_owner_only_directory(napi_env env, napi_callback_info info) {
  napi_value args[5]; size_t count = 5;
  napi_get_cb_info(env, info, &count, args, nullptr, nullptr);
  std::string path; uint64_t expected_dev = 0; uint64_t expected_ino = 0; uint64_t expected_parent_dev = 0; uint64_t expected_parent_ino = 0;
  if (count != 5 || !string_argument(env, args[0], &path)
      || !bigint_argument(env, args[1], &expected_dev) || !bigint_argument(env, args[2], &expected_ino)
      || !bigint_argument(env, args[3], &expected_parent_dev) || !bigint_argument(env, args[4], &expected_parent_ino)) return nullptr;
  FileDescriptor parent; std::string leaf;
  if (!open_parent(env, path, &parent, &leaf)) return nullptr;
  struct stat parent_status {};
  if (fstat(parent.get(), &parent_status) != 0 || static_cast<uint64_t>(parent_status.st_dev) != expected_parent_dev
      || static_cast<uint64_t>(parent_status.st_ino) != expected_parent_ino) {
    throw_error(env, "CONNECTOR_PATH_CHANGED", "CONNECTOR_PATH_CHANGED: " + path);
    return nullptr;
  }
  FileDescriptor directory(openat(parent.get(), leaf.c_str(), O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC));
  if (directory.get() < 0) { throw_errno(env, "CONNECTOR_PATH_NOT_DIRECTORY", path); return nullptr; }
  struct stat status {};
  if (!owner_only_directory(env, directory.get(), path, false) || fstat(directory.get(), &status) != 0) return nullptr;
  if (static_cast<uint64_t>(status.st_dev) != expected_dev || static_cast<uint64_t>(status.st_ino) != expected_ino) {
    throw_error(env, "CONNECTOR_PATH_CHANGED", "CONNECTOR_PATH_CHANGED: " + path);
    return nullptr;
  }
  if (unlinkat(parent.get(), leaf.c_str(), AT_REMOVEDIR) != 0 || fsync(parent.get()) != 0) {
    throw_errno(env, "CONNECTOR_PATH_DELETE_FAILED", path);
    return nullptr;
  }
  napi_value result; napi_get_undefined(env, &result); return result;
}

napi_value remove_owner_only_scratch_directory(napi_env env, napi_callback_info info) {
  return remove_owner_only_directory(env, info);
}

#else

constexpr ULONG kFileOpen = 0x00000001;
constexpr ULONG kFileCreate = 0x00000002;
constexpr ULONG kFileOpenIf = 0x00000003;
constexpr ULONG_PTR kFileCreated = 0x00000002;
constexpr ULONG kFileDirectoryFile = 0x00000001;
constexpr ULONG kFileNonDirectoryFile = 0x00000040;
constexpr ULONG kFileOpenReparsePoint = 0x00200000;
constexpr ULONG kFileSynchronousIoNonAlert = 0x00000020;

using NtCreateFileFunction = NTSTATUS(NTAPI *)(
    PHANDLE, ACCESS_MASK, POBJECT_ATTRIBUTES, PIO_STATUS_BLOCK, PLARGE_INTEGER,
    ULONG, ULONG, ULONG, ULONG, PVOID, ULONG);
using RtlNtStatusToDosErrorFunction = ULONG(WINAPI *)(NTSTATUS);

void throw_windows_error(napi_env env, const char* code, const std::string& path, DWORD error);

class WindowsHandle {
 public:
  explicit WindowsHandle(HANDLE value = INVALID_HANDLE_VALUE) : value_(value) {}
  ~WindowsHandle() { if (value_ != INVALID_HANDLE_VALUE) CloseHandle(value_); }
  WindowsHandle(const WindowsHandle&) = delete;
  WindowsHandle& operator=(const WindowsHandle&) = delete;
  WindowsHandle(WindowsHandle&& other) noexcept : value_(other.release()) {}
  WindowsHandle& operator=(WindowsHandle&& other) noexcept {
    if (this != &other) { if (value_ != INVALID_HANDLE_VALUE) CloseHandle(value_); value_ = other.release(); }
    return *this;
  }
  HANDLE get() const { return value_; }
  HANDLE release() { const HANDLE value = value_; value_ = INVALID_HANDLE_VALUE; return value; }
 private:
  HANDLE value_;
};

class WindowsMutexLock {
 public:
  WindowsMutexLock() = default;
  ~WindowsMutexLock() {
    if (acquired_) ReleaseMutex(handle_);
    if (handle_ != nullptr) CloseHandle(handle_);
  }
  WindowsMutexLock(const WindowsMutexLock&) = delete;
  WindowsMutexLock& operator=(const WindowsMutexLock&) = delete;
  bool acquire(napi_env env, const wchar_t* name, const char* code, const char* scope) {
    handle_ = CreateMutexW(nullptr, FALSE, name);
    if (handle_ == nullptr) {
      throw_windows_error(env, code, scope, GetLastError());
      return false;
    }
    const DWORD result = WaitForSingleObject(handle_, 10'000);
    if (result != WAIT_OBJECT_0 && result != WAIT_ABANDONED) {
      throw_windows_error(env, code, scope, result == WAIT_FAILED ? GetLastError() : ERROR_TIMEOUT);
      return false;
    }
    acquired_ = true;
    return true;
  }
 private:
  HANDLE handle_ = nullptr;
  bool acquired_ = false;
};

std::atomic<uint64_t> windows_temporary_file_nonce {0};

void throw_windows_error(napi_env env, const char* code, const std::string& path, DWORD error) {
  if (error == ERROR_FILE_NOT_FOUND || error == ERROR_PATH_NOT_FOUND) {
    throw_error(env, "ENOENT", "ENOENT: " + path);
    return;
  }
  throw_error(env, code, std::string(code) + ": " + path + " (Windows error " + std::to_string(error) + ")");
}

bool utf8_to_wide(napi_env env, const std::string& input, std::wstring* output) {
  const int length = MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, input.data(), static_cast<int>(input.size()), nullptr, 0);
  if (length <= 0) {
    throw_error(env, "CONNECTOR_PATH_INVALID", "path must be valid UTF-8");
    return false;
  }
  output->resize(static_cast<size_t>(length));
  if (MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, input.data(), static_cast<int>(input.size()), output->data(), length) != length) {
    throw_error(env, "CONNECTOR_PATH_INVALID", "path must be valid UTF-8");
    return false;
  }
  return true;
}

bool windows_leaf_name(napi_env env, const std::string& leaf, std::wstring* output);

bool windows_segments(napi_env env, const std::string& path, std::wstring* root, std::vector<std::wstring>* output) {
  std::wstring wide;
  if (!utf8_to_wide(env, path, &wide)) return false;
  if (wide.size() < 3 || !iswalpha(wide[0]) || wide[1] != L':' || (wide[2] != L'\\' && wide[2] != L'/')) {
    throw_error(env, "CONNECTOR_PATH_NOT_DIRECTORY", "path must be absolute on a local Windows volume");
    return false;
  }
  *root = L"\\\\??\\" + wide.substr(0, 3);
  size_t start = 3;
  while (start <= wide.size()) {
    const size_t end = wide.find_first_of(L"\\\\/", start);
    const std::wstring segment = wide.substr(start, end == std::wstring::npos ? std::wstring::npos : end - start);
    if (!segment.empty()) {
      if (segment == L"." || segment == L"..") {
        throw_error(env, "CONNECTOR_PATH_INVALID", "path must be normalized");
        return false;
      }
      output->push_back(segment);
    }
    if (end == std::wstring::npos) break;
    start = end + 1;
  }
  return true;
}

NtCreateFileFunction nt_create_file() {
  const HMODULE module = GetModuleHandleW(L"ntdll.dll");
  return module == nullptr ? nullptr : reinterpret_cast<NtCreateFileFunction>(GetProcAddress(module, "NtCreateFile"));
}

DWORD nt_status_to_windows_error(NTSTATUS status) {
  const HMODULE module = GetModuleHandleW(L"ntdll.dll");
  const auto convert = module == nullptr
      ? nullptr
      : reinterpret_cast<RtlNtStatusToDosErrorFunction>(GetProcAddress(module, "RtlNtStatusToDosError"));
  return convert == nullptr ? ERROR_GEN_FAILURE : convert(status);
}

bool reparse_free(napi_env env, HANDLE handle, const std::string& path, const char* code) {
  FILE_ATTRIBUTE_TAG_INFO attributes {};
  if (!GetFileInformationByHandleEx(handle, FileAttributeTagInfo, &attributes, sizeof(attributes))) {
    throw_windows_error(env, code, path, GetLastError());
    return false;
  }
  if ((attributes.FileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) != 0) {
    throw_error(env, code, std::string(code) + ": " + path);
    return false;
  }
  return true;
}

bool nt_open(napi_env env, NtCreateFileFunction create_file, HANDLE root, const std::wstring& name, ACCESS_MASK access,
             ULONG disposition, ULONG options, const std::string& display_path, const char* code, WindowsHandle* output,
             ULONG_PTR* creation_information = nullptr) {
  if (create_file == nullptr) {
    throw_error(env, "CONNECTOR_PATH_PLATFORM_UNAVAILABLE", "NtCreateFile is unavailable");
    return false;
  }
  if (name.size() * sizeof(wchar_t) > USHRT_MAX) {
    throw_error(env, "CONNECTOR_PATH_INVALID", "path is too long");
    return false;
  }
  UNICODE_STRING object_name {};
  object_name.Buffer = const_cast<PWSTR>(name.data());
  object_name.Length = static_cast<USHORT>(name.size() * sizeof(wchar_t));
  object_name.MaximumLength = object_name.Length;
  OBJECT_ATTRIBUTES attributes {};
  attributes.Length = sizeof(attributes);
  attributes.RootDirectory = root;
  attributes.ObjectName = &object_name;
  attributes.Attributes = OBJ_CASE_INSENSITIVE;
  IO_STATUS_BLOCK status_block {};
  HANDLE handle = INVALID_HANDLE_VALUE;
  const NTSTATUS status = create_file(
      &handle, access, &attributes, &status_block, nullptr, FILE_ATTRIBUTE_NORMAL,
      FILE_SHARE_READ | FILE_SHARE_WRITE, disposition,
      options | kFileOpenReparsePoint | kFileSynchronousIoNonAlert, nullptr, 0);
  if (status < 0 || handle == INVALID_HANDLE_VALUE) {
    throw_windows_error(env, code, display_path, nt_status_to_windows_error(status));
    return false;
  }
  *output = WindowsHandle(handle);
  if (creation_information != nullptr) *creation_information = status_block.Information;
  return true;
}

bool windows_regular_or_missing_at(napi_env env, HANDLE parent, const std::wstring& leaf, const std::string& path) {
  const NtCreateFileFunction create_file = nt_create_file();
  if (create_file == nullptr) {
    throw_error(env, "CONNECTOR_PATH_PLATFORM_UNAVAILABLE", "NtCreateFile is unavailable");
    return false;
  }
  if (leaf.size() * sizeof(wchar_t) > USHRT_MAX) {
    throw_error(env, "CONNECTOR_PATH_INVALID", "path is too long");
    return false;
  }
  UNICODE_STRING object_name {};
  object_name.Buffer = const_cast<PWSTR>(leaf.data());
  object_name.Length = static_cast<USHORT>(leaf.size() * sizeof(wchar_t));
  object_name.MaximumLength = object_name.Length;
  OBJECT_ATTRIBUTES attributes {};
  attributes.Length = sizeof(attributes);
  attributes.RootDirectory = parent;
  attributes.ObjectName = &object_name;
  attributes.Attributes = OBJ_CASE_INSENSITIVE;
  IO_STATUS_BLOCK status_block {};
  HANDLE handle = INVALID_HANDLE_VALUE;
  const NTSTATUS status = create_file(
      &handle, FILE_READ_ATTRIBUTES | SYNCHRONIZE, &attributes, &status_block, nullptr, FILE_ATTRIBUTE_NORMAL,
      FILE_SHARE_READ | FILE_SHARE_WRITE, kFileOpen,
      kFileNonDirectoryFile | kFileOpenReparsePoint | kFileSynchronousIoNonAlert, nullptr, 0);
  if (status < 0 || handle == INVALID_HANDLE_VALUE) {
    const DWORD error = nt_status_to_windows_error(status);
    if (error == ERROR_FILE_NOT_FOUND || error == ERROR_PATH_NOT_FOUND) return true;
    throw_windows_error(env, "CONNECTOR_PATH_NOT_REGULAR_FILE", path, error);
    return false;
  }
  WindowsHandle file(handle);
  return reparse_free(env, file.get(), path, "CONNECTOR_PATH_NOT_REGULAR_FILE");
}

bool open_windows_directory(napi_env env, const std::string& path, bool create, WindowsHandle* output,
                            ACCESS_MASK extra_access = 0) {
  std::wstring root_name;
  std::vector<std::wstring> segments;
  if (!windows_segments(env, path, &root_name, &segments)) return false;
  const NtCreateFileFunction create_file = nt_create_file();
  WindowsHandle current;
  if (!nt_open(env, create_file, nullptr, root_name,
               FILE_LIST_DIRECTORY | FILE_TRAVERSE | FILE_READ_ATTRIBUTES | SYNCHRONIZE | extra_access,
               kFileOpen, kFileDirectoryFile, path, "CONNECTOR_PATH_NOT_DIRECTORY", &current) ||
      !reparse_free(env, current.get(), path, "CONNECTOR_PATH_NOT_DIRECTORY")) return false;
  for (const std::wstring& segment : segments) {
    WindowsHandle next;
    const ACCESS_MASK access = FILE_LIST_DIRECTORY | FILE_TRAVERSE | FILE_READ_ATTRIBUTES | SYNCHRONIZE | extra_access |
        (create ? FILE_ADD_SUBDIRECTORY : 0);
    if (!nt_open(env, create_file, current.get(), segment, access, create ? kFileOpenIf : kFileOpen,
                 kFileDirectoryFile, path, "CONNECTOR_PATH_NOT_DIRECTORY", &next) ||
        !reparse_free(env, next.get(), path, "CONNECTOR_PATH_NOT_DIRECTORY")) return false;
    current = std::move(next);
  }
  *output = std::move(current);
  return true;
}

bool open_windows_parent(napi_env env, const std::string& path, WindowsHandle* parent, std::wstring* leaf) {
  std::wstring root_name;
  std::vector<std::wstring> segments;
  if (!windows_segments(env, path, &root_name, &segments)) return false;
  if (segments.empty()) {
    throw_error(env, "CONNECTOR_PATH_INVALID", "path must name a file beneath an absolute directory");
    return false;
  }
  *leaf = segments.back();
  const size_t separator = path.find_last_of("\\\\/");
  std::wstring checked_leaf;
  if (separator == std::string::npos || !windows_leaf_name(env, path.substr(separator + 1), &checked_leaf)
      || checked_leaf != *leaf) return false;
  segments.pop_back();
  const NtCreateFileFunction create_file = nt_create_file();
  WindowsHandle current;
  if (!nt_open(env, create_file, nullptr, root_name,
               FILE_LIST_DIRECTORY | FILE_TRAVERSE | FILE_READ_ATTRIBUTES | SYNCHRONIZE,
               kFileOpen, kFileDirectoryFile, path, "CONNECTOR_PATH_NOT_DIRECTORY", &current) ||
      !reparse_free(env, current.get(), path, "CONNECTOR_PATH_NOT_DIRECTORY")) return false;
  for (const std::wstring& segment : segments) {
    WindowsHandle next;
    if (!nt_open(env, create_file, current.get(), segment,
                 FILE_LIST_DIRECTORY | FILE_TRAVERSE | FILE_READ_ATTRIBUTES | SYNCHRONIZE,
                 kFileOpen, kFileDirectoryFile, path, "CONNECTOR_PATH_NOT_DIRECTORY", &next) ||
        !reparse_free(env, next.get(), path, "CONNECTOR_PATH_NOT_DIRECTORY")) return false;
    current = std::move(next);
  }
  *parent = std::move(current);
  return true;
}

struct WindowsFileSnapshot {
  uint64_t dev;
  uint64_t ino;
  uint64_t size;
  uint64_t mtime_ms;
  uint64_t mtime_ns;
  uint32_t links;
};

bool windows_snapshot(napi_env env, HANDLE file, const std::string& path, WindowsFileSnapshot* output) {
  BY_HANDLE_FILE_INFORMATION information {};
  if (!GetFileInformationByHandle(file, &information)) {
    throw_windows_error(env, "CONNECTOR_PATH_NOT_REGULAR_FILE", path, GetLastError());
    return false;
  }
  if ((information.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) != 0) {
    throw_error(env, "CONNECTOR_PATH_NOT_REGULAR_FILE", "CONNECTOR_PATH_NOT_REGULAR_FILE: " + path);
    return false;
  }
  ULARGE_INTEGER size {};
  size.HighPart = information.nFileSizeHigh;
  size.LowPart = information.nFileSizeLow;
  ULARGE_INTEGER index {};
  index.HighPart = information.nFileIndexHigh;
  index.LowPart = information.nFileIndexLow;
  ULARGE_INTEGER write_time {};
  write_time.HighPart = information.ftLastWriteTime.dwHighDateTime;
  write_time.LowPart = information.ftLastWriteTime.dwLowDateTime;
  constexpr uint64_t kWindowsToUnixEpochHundredNanoseconds = 116444736000000000ULL;
  output->dev = information.dwVolumeSerialNumber;
  output->ino = index.QuadPart;
  output->size = size.QuadPart;
  output->mtime_ms = write_time.QuadPart < kWindowsToUnixEpochHundredNanoseconds
      ? 0 : (write_time.QuadPart - kWindowsToUnixEpochHundredNanoseconds) / 10000;
  output->mtime_ns = write_time.QuadPart < kWindowsToUnixEpochHundredNanoseconds
      ? 0 : (write_time.QuadPart - kWindowsToUnixEpochHundredNanoseconds) * 100;
  output->links = information.nNumberOfLinks;
  return true;
}

bool bool_argument(napi_env env, napi_value value, bool* output) {
  if (napi_get_value_bool(env, value, output) != napi_ok) {
    throw_error(env, "CONNECTOR_PATH_INVALID", "expected a path kind");
    return false;
  }
  return true;
}

bool bigint_argument(napi_env env, napi_value value, uint64_t* output) {
  bool lossless = false;
  if (napi_get_value_bigint_uint64(env, value, output, &lossless) != napi_ok || !lossless) {
    throw_error(env, "CONNECTOR_PATH_INVALID", "expected an unsigned path identity field");
    return false;
  }
  return true;
}

bool windows_directory_snapshot(napi_env env, HANDLE directory, const std::string& path, WindowsFileSnapshot* output) {
  FILE_ATTRIBUTE_TAG_INFO attributes {};
  if (!GetFileInformationByHandleEx(directory, FileAttributeTagInfo, &attributes, sizeof(attributes))) {
    throw_windows_error(env, "CONNECTOR_PATH_NOT_DIRECTORY", path, GetLastError());
    return false;
  }
  if ((attributes.FileAttributes & FILE_ATTRIBUTE_DIRECTORY) == 0 || (attributes.FileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) != 0) {
    throw_error(env, "CONNECTOR_PATH_NOT_DIRECTORY", "CONNECTOR_PATH_NOT_DIRECTORY: " + path);
    return false;
  }
  return windows_snapshot(env, directory, path, output);
}

napi_value windows_directory_identity_value(napi_env env, const std::string& path, const WindowsFileSnapshot& snapshot) {
  napi_value result; napi_create_object(env, &result);
  napi_value value;
  napi_create_string_utf8(env, path.data(), path.size(), &value); napi_set_named_property(env, result, "path", value);
  napi_create_bigint_uint64(env, snapshot.dev, &value); napi_set_named_property(env, result, "dev", value);
  napi_create_bigint_uint64(env, snapshot.ino, &value); napi_set_named_property(env, result, "ino", value);
  return result;
}

napi_value windows_regular_file_identity_value(napi_env env, const std::string& path, const WindowsFileSnapshot& snapshot) {
  napi_value result = windows_directory_identity_value(env, path, snapshot);
  napi_value value;
  napi_create_double(env, static_cast<double>(snapshot.size), &value); napi_set_named_property(env, result, "size", value);
  napi_create_bigint_uint64(env, snapshot.mtime_ns, &value); napi_set_named_property(env, result, "mtimeNs", value);
  return result;
}

bool expected_windows_regular_identity(napi_env env, const WindowsFileSnapshot& snapshot,
                                       napi_value dev, napi_value ino, napi_value size, napi_value mtime,
                                       const std::string& path) {
  uint64_t expected_dev = 0; uint64_t expected_ino = 0; uint64_t expected_mtime = 0;
  double expected_size = 0;
  if (!bigint_argument(env, dev, &expected_dev) || !bigint_argument(env, ino, &expected_ino)
      || napi_get_value_double(env, size, &expected_size) != napi_ok || !bigint_argument(env, mtime, &expected_mtime)
      || expected_size < 0 || expected_size > static_cast<double>(INT64_MAX) || std::floor(expected_size) != expected_size) {
    throw_error(env, "CONNECTOR_PATH_INVALID", "invalid regular file identity");
    return false;
  }
  if (snapshot.dev != expected_dev || snapshot.ino != expected_ino
      || snapshot.size != static_cast<uint64_t>(expected_size) || snapshot.mtime_ns != expected_mtime) {
    throw_error(env, "CONNECTOR_PATH_CHANGED", "CONNECTOR_PATH_CHANGED: " + path);
    return false;
  }
  return true;
}

bool windows_native_descriptor(napi_env env, WindowsHandle* handle, bool writable,
                               const std::string& path, napi_value* output) {
  const HANDLE raw = handle->release();
  const intptr_t descriptor = _open_osfhandle(reinterpret_cast<intptr_t>(raw), _O_BINARY | (writable ? _O_RDWR : _O_RDONLY));
  if (descriptor == -1) {
    CloseHandle(raw);
    throw_windows_error(env, "CONNECTOR_PATH_OPEN_FAILED", path, GetLastError());
    return false;
  }
  napi_create_int32(env, static_cast<int32_t>(descriptor), output);
  return true;
}

bool flush_windows_handle(napi_env env, HANDLE handle, const std::string& path, bool directory) {
  if (FlushFileBuffers(handle)) return true;
  const DWORD error = GetLastError();
  if (directory && (error == ERROR_ACCESS_DENIED || error == ERROR_INVALID_FUNCTION)) return true;
  throw_windows_error(env, "CONNECTOR_PATH_WRITE_FAILED", path, error);
  return false;
}

bool current_user_sid(napi_env env, const std::string& path, std::vector<BYTE>* output) {
  WindowsHandle token;
  HANDLE raw_token = INVALID_HANDLE_VALUE;
  if (!OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &raw_token)) {
    throw_windows_error(env, "WINDOWS_OWNER_ONLY_DACL_UNAVAILABLE", path, GetLastError());
    return false;
  }
  token = WindowsHandle(raw_token);
  DWORD bytes = 0;
  GetTokenInformation(token.get(), TokenUser, nullptr, 0, &bytes);
  if (GetLastError() != ERROR_INSUFFICIENT_BUFFER || bytes < sizeof(TOKEN_USER)) {
    throw_windows_error(env, "WINDOWS_OWNER_ONLY_DACL_UNAVAILABLE", path, GetLastError());
    return false;
  }
  std::vector<BYTE> token_bytes(bytes);
  if (!GetTokenInformation(token.get(), TokenUser, token_bytes.data(), bytes, &bytes)) {
    throw_windows_error(env, "WINDOWS_OWNER_ONLY_DACL_UNAVAILABLE", path, GetLastError());
    return false;
  }
  const auto* user = reinterpret_cast<const TOKEN_USER*>(token_bytes.data());
  if (!IsValidSid(user->User.Sid)) {
    throw_error(env, "WINDOWS_OWNER_ONLY_DACL_UNAVAILABLE", "current Windows user SID is invalid");
    return false;
  }
  output->resize(GetLengthSid(user->User.Sid));
  if (!CopySid(static_cast<DWORD>(output->size()), output->data(), user->User.Sid)) {
    throw_windows_error(env, "WINDOWS_OWNER_ONLY_DACL_UNAVAILABLE", path, GetLastError());
    return false;
  }
  return true;
}

bool well_known_sid(napi_env env, const std::string& path, WELL_KNOWN_SID_TYPE type, std::vector<BYTE>* output) {
  DWORD bytes = SECURITY_MAX_SID_SIZE;
  output->resize(bytes);
  if (!CreateWellKnownSid(type, nullptr, output->data(), &bytes)) {
    throw_windows_error(env, "WINDOWS_OWNER_ONLY_DACL_UNAVAILABLE", path, GetLastError());
    return false;
  }
  output->resize(bytes);
  return true;
}

bool verify_windows_owner_only_dacl(napi_env env, HANDLE file, const std::string& path) {
  std::vector<BYTE> user;
  std::vector<BYTE> system;
  std::vector<BYTE> administrators;
  if (!current_user_sid(env, path, &user) || !well_known_sid(env, path, WinLocalSystemSid, &system)
      || !well_known_sid(env, path, WinBuiltinAdministratorsSid, &administrators)) return false;
  PSECURITY_DESCRIPTOR descriptor = nullptr;
  PSID owner = nullptr;
  PACL dacl = nullptr;
  const DWORD result = GetSecurityInfo(file, SE_FILE_OBJECT, OWNER_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION,
                                       &owner, nullptr, &dacl, nullptr, &descriptor);
  if (result != ERROR_SUCCESS) {
    throw_windows_error(env, "WINDOWS_OWNER_ONLY_DACL_INVALID", path, result);
    return false;
  }
  const auto release_descriptor = [&descriptor]() { if (descriptor != nullptr) LocalFree(descriptor); };
  SECURITY_DESCRIPTOR_CONTROL control = 0;
  DWORD revision = 0;
  if (owner == nullptr || !EqualSid(owner, user.data()) || dacl == nullptr
      || !GetSecurityDescriptorControl(descriptor, &control, &revision)
      || (control & SE_DACL_PROTECTED) == 0) {
    release_descriptor();
    throw_error(env, "WINDOWS_OWNER_ONLY_DACL_INVALID", "path does not have the protected Sapilume DACL");
    return false;
  }
  ACL_SIZE_INFORMATION size {};
  if (!GetAclInformation(dacl, &size, sizeof(size), AclSizeInformation) || size.AceCount != 3) {
    release_descriptor();
    throw_error(env, "WINDOWS_OWNER_ONLY_DACL_INVALID", "path has an unexpected DACL entry count");
    return false;
  }
  bool seen_user = false;
  bool seen_system = false;
  bool seen_administrators = false;
  for (DWORD index = 0; index < size.AceCount; index += 1) {
    void* raw = nullptr;
    if (!GetAce(dacl, index, &raw)) {
      release_descriptor();
      throw_windows_error(env, "WINDOWS_OWNER_ONLY_DACL_INVALID", path, GetLastError());
      return false;
    }
    const auto* header = reinterpret_cast<const ACE_HEADER*>(raw);
    if (header->AceType != ACCESS_ALLOWED_ACE_TYPE || header->AceFlags != 0) {
      release_descriptor();
      throw_error(env, "WINDOWS_OWNER_ONLY_DACL_INVALID", "path DACL contains inheritance or a non-allow ACE");
      return false;
    }
    const auto* allowed = reinterpret_cast<const ACCESS_ALLOWED_ACE*>(raw);
    const PSID sid = reinterpret_cast<PSID>(const_cast<DWORD*>(&allowed->SidStart));
    bool* matched = nullptr;
    if (EqualSid(sid, user.data())) matched = &seen_user;
    else if (EqualSid(sid, system.data())) matched = &seen_system;
    else if (EqualSid(sid, administrators.data())) matched = &seen_administrators;
    if (matched == nullptr || *matched || allowed->Mask != FILE_ALL_ACCESS) {
      release_descriptor();
      throw_error(env, "WINDOWS_OWNER_ONLY_DACL_INVALID", "path DACL grants an unexpected principal or access mask");
      return false;
    }
    *matched = true;
  }
  release_descriptor();
  if (!seen_user || !seen_system || !seen_administrators) {
    throw_error(env, "WINDOWS_OWNER_ONLY_DACL_INVALID", "path DACL is missing a required principal");
    return false;
  }
  return true;
}

bool seal_windows_owner_only_dacl(napi_env env, HANDLE file, const std::string& path) {
  std::vector<BYTE> user;
  std::vector<BYTE> system;
  std::vector<BYTE> administrators;
  if (!current_user_sid(env, path, &user) || !well_known_sid(env, path, WinLocalSystemSid, &system)
      || !well_known_sid(env, path, WinBuiltinAdministratorsSid, &administrators)) return false;
  PSECURITY_DESCRIPTOR descriptor = nullptr;
  PSID owner = nullptr;
  const DWORD owner_result = GetSecurityInfo(file, SE_FILE_OBJECT, OWNER_SECURITY_INFORMATION,
                                             &owner, nullptr, nullptr, nullptr, &descriptor);
  if (owner_result != ERROR_SUCCESS) {
    throw_windows_error(env, "WINDOWS_OWNER_ONLY_DACL_UNAVAILABLE", path, owner_result);
    return false;
  }
  const bool owned = owner != nullptr && EqualSid(owner, user.data());
  if (descriptor != nullptr) LocalFree(descriptor);
  if (!owned) {
    throw_error(env, "WINDOWS_OWNER_ONLY_DACL_INVALID", "refusing to seal a path not owned by the current Windows user");
    return false;
  }
  const DWORD acl_bytes = sizeof(ACL) +
      (sizeof(ACCESS_ALLOWED_ACE) - sizeof(DWORD) + GetLengthSid(user.data())) +
      (sizeof(ACCESS_ALLOWED_ACE) - sizeof(DWORD) + GetLengthSid(system.data())) +
      (sizeof(ACCESS_ALLOWED_ACE) - sizeof(DWORD) + GetLengthSid(administrators.data()));
  std::vector<BYTE> bytes(acl_bytes);
  PACL dacl = reinterpret_cast<PACL>(bytes.data());
  if (!InitializeAcl(dacl, acl_bytes, ACL_REVISION)
      || !AddAccessAllowedAceEx(dacl, ACL_REVISION, 0, FILE_ALL_ACCESS, user.data())
      || !AddAccessAllowedAceEx(dacl, ACL_REVISION, 0, FILE_ALL_ACCESS, system.data())
      || !AddAccessAllowedAceEx(dacl, ACL_REVISION, 0, FILE_ALL_ACCESS, administrators.data())) {
    throw_windows_error(env, "WINDOWS_OWNER_ONLY_DACL_UNAVAILABLE", path, GetLastError());
    return false;
  }
  const DWORD result = SetSecurityInfo(file, SE_FILE_OBJECT,
      DACL_SECURITY_INFORMATION | PROTECTED_DACL_SECURITY_INFORMATION, nullptr, nullptr, dacl, nullptr);
  if (result != ERROR_SUCCESS) {
    throw_windows_error(env, "WINDOWS_OWNER_ONLY_DACL_UNAVAILABLE", path, result);
    return false;
  }
  return verify_windows_owner_only_dacl(env, file, path);
}

bool current_user_owns_windows_path(napi_env env, HANDLE file, const std::string& path,
                                    std::vector<BYTE>* user, std::vector<BYTE>* system,
                                    std::vector<BYTE>* administrators) {
  if (!current_user_sid(env, path, user) || !well_known_sid(env, path, WinLocalSystemSid, system)
      || !well_known_sid(env, path, WinBuiltinAdministratorsSid, administrators)) return false;
  PSECURITY_DESCRIPTOR descriptor = nullptr;
  PSID owner = nullptr;
  const DWORD result = GetSecurityInfo(file, SE_FILE_OBJECT, OWNER_SECURITY_INFORMATION,
                                       &owner, nullptr, nullptr, nullptr, &descriptor);
  if (result != ERROR_SUCCESS) {
    throw_windows_error(env, "WINDOWS_OWNER_ONLY_DACL_UNAVAILABLE", path, result);
    return false;
  }
  const bool owned = owner != nullptr && EqualSid(owner, user->data());
  if (descriptor != nullptr) LocalFree(descriptor);
  if (!owned) {
    throw_error(env, "WINDOWS_OWNER_ONLY_DACL_INVALID", "refusing to change a path not owned by the current Windows user");
    return false;
  }
  return true;
}

bool verify_windows_scratch_directory_dacl(napi_env env, HANDLE file, const std::string& path) {
  std::vector<BYTE> user;
  std::vector<BYTE> system;
  std::vector<BYTE> administrators;
  if (!current_user_owns_windows_path(env, file, path, &user, &system, &administrators)) return false;
  PSECURITY_DESCRIPTOR descriptor = nullptr;
  PACL dacl = nullptr;
  const DWORD result = GetSecurityInfo(file, SE_FILE_OBJECT, DACL_SECURITY_INFORMATION,
                                       nullptr, nullptr, &dacl, nullptr, &descriptor);
  if (result != ERROR_SUCCESS) {
    throw_windows_error(env, "WINDOWS_OWNER_ONLY_DACL_INVALID", path, result);
    return false;
  }
  const auto release_descriptor = [&descriptor]() { if (descriptor != nullptr) LocalFree(descriptor); };
  SECURITY_DESCRIPTOR_CONTROL control = 0;
  DWORD revision = 0;
  if (dacl == nullptr || !GetSecurityDescriptorControl(descriptor, &control, &revision)
      || (control & SE_DACL_PROTECTED) == 0) {
    release_descriptor();
    throw_error(env, "WINDOWS_OWNER_ONLY_DACL_INVALID", "scratch directory DACL is not protected");
    return false;
  }
  ACL_SIZE_INFORMATION size {};
  if (!GetAclInformation(dacl, &size, sizeof(size), AclSizeInformation) || size.AceCount != 3) {
    release_descriptor();
    throw_error(env, "WINDOWS_OWNER_ONLY_DACL_INVALID", "scratch directory has an unexpected DACL entry count");
    return false;
  }
  bool seen_user = false;
  bool seen_system = false;
  bool seen_administrators = false;
  constexpr BYTE kScratchInheritance = OBJECT_INHERIT_ACE | CONTAINER_INHERIT_ACE;
  for (DWORD index = 0; index < size.AceCount; index += 1) {
    void* raw = nullptr;
    if (!GetAce(dacl, index, &raw)) {
      release_descriptor();
      throw_windows_error(env, "WINDOWS_OWNER_ONLY_DACL_INVALID", path, GetLastError());
      return false;
    }
    const auto* header = reinterpret_cast<const ACE_HEADER*>(raw);
    if (header->AceType != ACCESS_ALLOWED_ACE_TYPE || header->AceFlags != kScratchInheritance) {
      release_descriptor();
      throw_error(env, "WINDOWS_OWNER_ONLY_DACL_INVALID", "scratch directory DACL has an unexpected ACE profile");
      return false;
    }
    const auto* allowed = reinterpret_cast<const ACCESS_ALLOWED_ACE*>(raw);
    const PSID sid = reinterpret_cast<PSID>(const_cast<DWORD*>(&allowed->SidStart));
    bool* matched = nullptr;
    if (EqualSid(sid, user.data())) matched = &seen_user;
    else if (EqualSid(sid, system.data())) matched = &seen_system;
    else if (EqualSid(sid, administrators.data())) matched = &seen_administrators;
    if (matched == nullptr || *matched || allowed->Mask != FILE_ALL_ACCESS) {
      release_descriptor();
      throw_error(env, "WINDOWS_OWNER_ONLY_DACL_INVALID", "scratch directory DACL grants an unexpected principal or access mask");
      return false;
    }
    *matched = true;
  }
  release_descriptor();
  if (!seen_user || !seen_system || !seen_administrators) {
    throw_error(env, "WINDOWS_OWNER_ONLY_DACL_INVALID", "scratch directory DACL is missing a required principal");
    return false;
  }
  return true;
}

bool seal_windows_scratch_directory_dacl(napi_env env, HANDLE file, const std::string& path) {
  std::vector<BYTE> user;
  std::vector<BYTE> system;
  std::vector<BYTE> administrators;
  if (!current_user_owns_windows_path(env, file, path, &user, &system, &administrators)) return false;
  const DWORD acl_bytes = sizeof(ACL) +
      (sizeof(ACCESS_ALLOWED_ACE) - sizeof(DWORD) + GetLengthSid(user.data())) +
      (sizeof(ACCESS_ALLOWED_ACE) - sizeof(DWORD) + GetLengthSid(system.data())) +
      (sizeof(ACCESS_ALLOWED_ACE) - sizeof(DWORD) + GetLengthSid(administrators.data()));
  std::vector<BYTE> bytes(acl_bytes);
  PACL dacl = reinterpret_cast<PACL>(bytes.data());
  constexpr DWORD kScratchInheritance = OBJECT_INHERIT_ACE | CONTAINER_INHERIT_ACE;
  if (!InitializeAcl(dacl, acl_bytes, ACL_REVISION)
      || !AddAccessAllowedAceEx(dacl, ACL_REVISION, kScratchInheritance, FILE_ALL_ACCESS, user.data())
      || !AddAccessAllowedAceEx(dacl, ACL_REVISION, kScratchInheritance, FILE_ALL_ACCESS, system.data())
      || !AddAccessAllowedAceEx(dacl, ACL_REVISION, kScratchInheritance, FILE_ALL_ACCESS, administrators.data())) {
    throw_windows_error(env, "WINDOWS_OWNER_ONLY_DACL_UNAVAILABLE", path, GetLastError());
    return false;
  }
  const DWORD result = SetSecurityInfo(file, SE_FILE_OBJECT,
      DACL_SECURITY_INFORMATION | PROTECTED_DACL_SECURITY_INFORMATION, nullptr, nullptr, dacl, nullptr);
  if (result != ERROR_SUCCESS) {
    throw_windows_error(env, "WINDOWS_OWNER_ONLY_DACL_UNAVAILABLE", path, result);
    return false;
  }
  return verify_windows_scratch_directory_dacl(env, file, path);
}

bool verify_windows_inherited_scratch_file_dacl(napi_env env, HANDLE file, const std::string& path) {
  std::vector<BYTE> user;
  std::vector<BYTE> system;
  std::vector<BYTE> administrators;
  if (!current_user_owns_windows_path(env, file, path, &user, &system, &administrators)) return false;
  PSECURITY_DESCRIPTOR descriptor = nullptr;
  PACL dacl = nullptr;
  const DWORD result = GetSecurityInfo(file, SE_FILE_OBJECT, DACL_SECURITY_INFORMATION,
                                       nullptr, nullptr, &dacl, nullptr, &descriptor);
  if (result != ERROR_SUCCESS) {
    throw_windows_error(env, "WINDOWS_OWNER_ONLY_DACL_INVALID", path, result);
    return false;
  }
  const auto release_descriptor = [&descriptor]() { if (descriptor != nullptr) LocalFree(descriptor); };
  SECURITY_DESCRIPTOR_CONTROL control = 0;
  DWORD revision = 0;
  if (dacl == nullptr || !GetSecurityDescriptorControl(descriptor, &control, &revision)
      || (control & SE_DACL_PROTECTED) != 0) {
    release_descriptor();
    throw_error(env, "WINDOWS_OWNER_ONLY_DACL_INVALID", "scratch file does not have the inherited DACL profile");
    return false;
  }
  ACL_SIZE_INFORMATION size {};
  if (!GetAclInformation(dacl, &size, sizeof(size), AclSizeInformation) || size.AceCount != 3) {
    release_descriptor();
    throw_error(env, "WINDOWS_OWNER_ONLY_DACL_INVALID", "scratch file has an unexpected DACL entry count");
    return false;
  }
  bool seen_user = false;
  bool seen_system = false;
  bool seen_administrators = false;
  constexpr BYTE kAllowedInheritedFlags = INHERITED_ACE | OBJECT_INHERIT_ACE | CONTAINER_INHERIT_ACE;
  for (DWORD index = 0; index < size.AceCount; index += 1) {
    void* raw = nullptr;
    if (!GetAce(dacl, index, &raw)) {
      release_descriptor();
      throw_windows_error(env, "WINDOWS_OWNER_ONLY_DACL_INVALID", path, GetLastError());
      return false;
    }
    const auto* header = reinterpret_cast<const ACE_HEADER*>(raw);
    if (header->AceType != ACCESS_ALLOWED_ACE_TYPE || (header->AceFlags & INHERITED_ACE) == 0
        || (header->AceFlags & ~kAllowedInheritedFlags) != 0) {
      release_descriptor();
      throw_error(env, "WINDOWS_OWNER_ONLY_DACL_INVALID", "scratch file DACL has an unexpected inherited ACE profile");
      return false;
    }
    const auto* allowed = reinterpret_cast<const ACCESS_ALLOWED_ACE*>(raw);
    const PSID sid = reinterpret_cast<PSID>(const_cast<DWORD*>(&allowed->SidStart));
    bool* matched = nullptr;
    if (EqualSid(sid, user.data())) matched = &seen_user;
    else if (EqualSid(sid, system.data())) matched = &seen_system;
    else if (EqualSid(sid, administrators.data())) matched = &seen_administrators;
    if (matched == nullptr || *matched || allowed->Mask != FILE_ALL_ACCESS) {
      release_descriptor();
      throw_error(env, "WINDOWS_OWNER_ONLY_DACL_INVALID", "scratch file DACL grants an unexpected principal or access mask");
      return false;
    }
    *matched = true;
  }
  release_descriptor();
  if (!seen_user || !seen_system || !seen_administrators) {
    throw_error(env, "WINDOWS_OWNER_ONLY_DACL_INVALID", "scratch file DACL is missing a required principal");
    return false;
  }
  return true;
}

bool open_windows_owner_only_path(napi_env env, const std::string& path, bool directory, ACCESS_MASK access,
                                  WindowsHandle* output) {
  WindowsHandle parent;
  std::wstring leaf;
  if (!open_windows_parent(env, path, &parent, &leaf)) return false;
  if (!nt_open(env, nt_create_file(), parent.get(), leaf, access | FILE_READ_ATTRIBUTES | SYNCHRONIZE,
               kFileOpen, directory ? kFileDirectoryFile : kFileNonDirectoryFile,
               path, "WINDOWS_OWNER_ONLY_DACL_INVALID", output)
      || !reparse_free(env, output->get(), path, "WINDOWS_OWNER_ONLY_DACL_INVALID")) return false;
  return true;
}

napi_value windows_owner_only_path(napi_env env, napi_callback_info info, bool seal) {
  napi_value args[2]; size_t count = 2;
  napi_get_cb_info(env, info, &count, args, nullptr, nullptr);
  std::string path; bool directory = false;
  if (count != 2 || !string_argument(env, args[0], &path) || !bool_argument(env, args[1], &directory)) return nullptr;
  WindowsHandle file;
  const ACCESS_MASK access = READ_CONTROL | (seal ? WRITE_DAC : 0);
  if (!open_windows_owner_only_path(env, path, directory, access, &file)) return nullptr;
  if (!(seal ? seal_windows_owner_only_dacl(env, file.get(), path) : verify_windows_owner_only_dacl(env, file.get(), path))) return nullptr;
  napi_value result; napi_get_undefined(env, &result); return result;
}

napi_value windows_seal_owner_only_path(napi_env env, napi_callback_info info) {
  return windows_owner_only_path(env, info, true);
}

napi_value windows_assert_owner_only_path(napi_env env, napi_callback_info info) {
  return windows_owner_only_path(env, info, false);
}

napi_value windows_describe_directory(napi_env env, napi_callback_info info) {
  napi_value args[2]; size_t count = 2;
  napi_get_cb_info(env, info, &count, args, nullptr, nullptr);
  std::string path; bool owner_only = false;
  if (count != 2 || !string_argument(env, args[0], &path) || !bool_argument(env, args[1], &owner_only)) return nullptr;
  WindowsHandle directory;
  if (!open_windows_directory(env, path, false, &directory, owner_only ? READ_CONTROL : 0)) return nullptr;
  if (owner_only && !verify_windows_owner_only_dacl(env, directory.get(), path)) return nullptr;
  WindowsFileSnapshot snapshot {};
  if (!windows_directory_snapshot(env, directory.get(), path, &snapshot)) return nullptr;
  return windows_directory_identity_value(env, path, snapshot);
}

napi_value windows_describe_publish_directory(napi_env env, napi_callback_info info) {
  napi_value args[1]; size_t count = 1;
  napi_get_cb_info(env, info, &count, args, nullptr, nullptr);
  std::string path;
  if (count != 1 || !string_argument(env, args[0], &path)) return nullptr;
  WindowsHandle directory;
  if (!open_windows_directory(env, path, false, &directory)) return nullptr;
  WindowsFileSnapshot snapshot {};
  if (!windows_directory_snapshot(env, directory.get(), path, &snapshot)) return nullptr;
  return windows_directory_identity_value(env, path, snapshot);
}

napi_value windows_describe_owner_only_scratch_directory(napi_env env, napi_callback_info info) {
  napi_value args[1]; size_t count = 1;
  napi_get_cb_info(env, info, &count, args, nullptr, nullptr);
  std::string path;
  if (count != 1 || !string_argument(env, args[0], &path)) return nullptr;
  WindowsHandle directory;
  if (!open_windows_directory(env, path, false, &directory, READ_CONTROL)
      || !verify_windows_scratch_directory_dacl(env, directory.get(), path)) return nullptr;
  WindowsFileSnapshot snapshot {};
  if (!windows_directory_snapshot(env, directory.get(), path, &snapshot)) return nullptr;
  return windows_directory_identity_value(env, path, snapshot);
}

napi_value windows_ensure_owner_only_directory(napi_env env, napi_callback_info info) {
  napi_value args[1]; size_t count = 1;
  napi_get_cb_info(env, info, &count, args, nullptr, nullptr);
  std::string path;
  if (count != 1 || !string_argument(env, args[0], &path)) return nullptr;
  WindowsHandle directory;
  if (!open_windows_directory(env, path, true, &directory, READ_CONTROL | WRITE_DAC)) return nullptr;
  if (!seal_windows_owner_only_dacl(env, directory.get(), path)) return nullptr;
  WindowsFileSnapshot snapshot {};
  if (!windows_directory_snapshot(env, directory.get(), path, &snapshot)) return nullptr;
  return windows_directory_identity_value(env, path, snapshot);
}

napi_value windows_ensure_owner_only_scratch_directory(napi_env env, napi_callback_info info) {
  napi_value args[1]; size_t count = 1;
  napi_get_cb_info(env, info, &count, args, nullptr, nullptr);
  std::string path;
  if (count != 1 || !string_argument(env, args[0], &path)) return nullptr;
  WindowsHandle directory;
  if (!open_windows_directory(env, path, true, &directory, READ_CONTROL | WRITE_DAC)) return nullptr;
  if (!seal_windows_scratch_directory_dacl(env, directory.get(), path)) return nullptr;
  WindowsFileSnapshot snapshot {};
  if (!windows_directory_snapshot(env, directory.get(), path, &snapshot)) return nullptr;
  return windows_directory_identity_value(env, path, snapshot);
}

bool windows_leaf_name(napi_env env, const std::string& leaf, std::wstring* output) {
  if (!leaf_name(leaf) || !utf8_to_wide(env, leaf, output) || output->empty() || *output == L"." || *output == L".."
      || output->find_first_of(L"\\\\/:*?\"<>|") != std::wstring::npos || output->find(L'\0') != std::wstring::npos) {
    throw_error(env, "CONNECTOR_PATH_INVALID", "expected one canonical path leaf");
    return false;
  }
  return true;
}

bool windows_expected_directory(napi_env env, HANDLE directory, const std::string& path,
                                napi_value dev, napi_value ino, WindowsFileSnapshot* output) {
  uint64_t expected_dev = 0; uint64_t expected_ino = 0;
  if (!bigint_argument(env, dev, &expected_dev) || !bigint_argument(env, ino, &expected_ino)
      || !windows_directory_snapshot(env, directory, path, output)) return false;
  if (output->dev != expected_dev || output->ino != expected_ino) {
    throw_error(env, "CONNECTOR_PATH_CHANGED", "CONNECTOR_PATH_CHANGED: " + path);
    return false;
  }
  return true;
}

napi_value windows_create_owner_only_directory(napi_env env, napi_callback_info info) {
  napi_value args[4]; size_t count = 4;
  napi_get_cb_info(env, info, &count, args, nullptr, nullptr);
  std::string parent_path; std::string leaf_text; std::wstring leaf;
  if (count != 4 || !string_argument(env, args[0], &parent_path) || !string_argument(env, args[3], &leaf_text)
      || !windows_leaf_name(env, leaf_text, &leaf)) return nullptr;
  WindowsHandle parent;
  if (!open_windows_directory(env, parent_path, false, &parent, READ_CONTROL)
      || !verify_windows_owner_only_dacl(env, parent.get(), parent_path)) return nullptr;
  WindowsFileSnapshot parent_snapshot {};
  if (!windows_expected_directory(env, parent.get(), parent_path, args[1], args[2], &parent_snapshot)) return nullptr;
  WindowsHandle directory;
  if (!nt_open(env, nt_create_file(), parent.get(), leaf,
               FILE_LIST_DIRECTORY | FILE_TRAVERSE | FILE_READ_ATTRIBUTES | SYNCHRONIZE | READ_CONTROL | WRITE_DAC,
               kFileCreate, kFileDirectoryFile, parent_path + "\\" + leaf_text, "CONNECTOR_PATH_CREATE_FAILED", &directory)
      || !reparse_free(env, directory.get(), parent_path + "\\" + leaf_text, "CONNECTOR_PATH_CREATE_FAILED")
      || !seal_windows_owner_only_dacl(env, directory.get(), parent_path + "\\" + leaf_text)) return nullptr;
  WindowsFileSnapshot snapshot {};
  if (!windows_directory_snapshot(env, directory.get(), parent_path + "\\" + leaf_text, &snapshot)
      || !flush_windows_handle(env, parent.get(), parent_path, true)) return nullptr;
  return windows_directory_identity_value(env, parent_path + "\\" + leaf_text, snapshot);
}

napi_value windows_publish_owner_only_directory(napi_env env, napi_callback_info info) {
  napi_value args[6]; size_t count = 6;
  napi_get_cb_info(env, info, &count, args, nullptr, nullptr);
  std::string staging_path; std::string destination_path;
  if (count != 6 || !string_argument(env, args[0], &staging_path) || !string_argument(env, args[1], &destination_path)) return nullptr;
  WindowsHandle staging_parent; WindowsHandle destination_parent; std::wstring staging_leaf; std::wstring destination_leaf;
  if (!open_windows_parent(env, staging_path, &staging_parent, &staging_leaf)
      || !open_windows_parent(env, destination_path, &destination_parent, &destination_leaf)) return nullptr;
  WindowsFileSnapshot staging_parent_snapshot {}; WindowsFileSnapshot destination_parent_snapshot {};
  if (!windows_expected_directory(env, staging_parent.get(), staging_path, args[4], args[5], &staging_parent_snapshot)
      || !windows_expected_directory(env, destination_parent.get(), destination_path, args[4], args[5], &destination_parent_snapshot)
      || staging_parent_snapshot.dev != destination_parent_snapshot.dev || staging_parent_snapshot.ino != destination_parent_snapshot.ino
      || !verify_windows_owner_only_dacl(env, destination_parent.get(), destination_path)) return nullptr;
  WindowsHandle staging;
  if (!nt_open(env, nt_create_file(), staging_parent.get(), staging_leaf,
               DELETE | FILE_LIST_DIRECTORY | FILE_TRAVERSE | FILE_READ_ATTRIBUTES | SYNCHRONIZE | READ_CONTROL,
               kFileOpen, kFileDirectoryFile, staging_path, "CONNECTOR_PATH_NOT_DIRECTORY", &staging)
      || !reparse_free(env, staging.get(), staging_path, "CONNECTOR_PATH_NOT_DIRECTORY")
      || !verify_windows_owner_only_dacl(env, staging.get(), staging_path)) return nullptr;
  WindowsFileSnapshot staging_snapshot {};
  if (!windows_expected_directory(env, staging.get(), staging_path, args[2], args[3], &staging_snapshot)) return nullptr;
  bool absent = false;
  if (!windows_leaf_is_absent(env, destination_parent.get(), destination_leaf, destination_path, &absent)) return nullptr;
  if (!absent) { throw_error(env, "CONNECTOR_PATH_DESTINATION_EXISTS", "destination directory already exists: " + destination_path); return nullptr; }
  std::vector<BYTE> rename_bytes(sizeof(FILE_RENAME_INFO) + destination_leaf.size() * sizeof(wchar_t));
  auto* rename = reinterpret_cast<FILE_RENAME_INFO*>(rename_bytes.data());
  rename->ReplaceIfExists = FALSE;
  rename->RootDirectory = destination_parent.get();
  rename->FileNameLength = static_cast<DWORD>(destination_leaf.size() * sizeof(wchar_t));
  std::memcpy(rename->FileName, destination_leaf.data(), rename->FileNameLength);
  if (!SetFileInformationByHandle(staging.get(), FileRenameInfo, rename, static_cast<DWORD>(rename_bytes.size()))) {
    throw_windows_error(env, "CONNECTOR_PATH_PUBLISH_FAILED", destination_path, GetLastError());
    return nullptr;
  }
  WindowsHandle published;
  if (!nt_open(env, nt_create_file(), destination_parent.get(), destination_leaf,
               FILE_LIST_DIRECTORY | FILE_TRAVERSE | FILE_READ_ATTRIBUTES | SYNCHRONIZE | READ_CONTROL,
               kFileOpen, kFileDirectoryFile, destination_path, "CONNECTOR_PATH_PUBLISH_FAILED", &published)
      || !reparse_free(env, published.get(), destination_path, "CONNECTOR_PATH_PUBLISH_FAILED")
      || !verify_windows_owner_only_dacl(env, published.get(), destination_path)) return nullptr;
  WindowsFileSnapshot published_snapshot {};
  if (!windows_directory_snapshot(env, published.get(), destination_path, &published_snapshot)
      || published_snapshot.dev != staging_snapshot.dev || published_snapshot.ino != staging_snapshot.ino
      || !flush_windows_handle(env, destination_parent.get(), destination_path, true)) return nullptr;
  return windows_directory_identity_value(env, destination_path, published_snapshot);
}

napi_value windows_create_owner_only_scratch_directory(napi_env env, napi_callback_info info) {
  napi_value args[4]; size_t count = 4;
  napi_get_cb_info(env, info, &count, args, nullptr, nullptr);
  std::string parent_path; std::string leaf_text; std::wstring leaf;
  if (count != 4 || !string_argument(env, args[0], &parent_path) || !string_argument(env, args[3], &leaf_text)
      || !windows_leaf_name(env, leaf_text, &leaf)) return nullptr;
  WindowsHandle parent;
  if (!open_windows_directory(env, parent_path, false, &parent, READ_CONTROL)
      || !verify_windows_scratch_directory_dacl(env, parent.get(), parent_path)) return nullptr;
  WindowsFileSnapshot parent_snapshot {};
  if (!windows_expected_directory(env, parent.get(), parent_path, args[1], args[2], &parent_snapshot)) return nullptr;
  const std::string path = parent_path + "\\" + leaf_text;
  WindowsHandle directory;
  if (!nt_open(env, nt_create_file(), parent.get(), leaf,
               FILE_LIST_DIRECTORY | FILE_TRAVERSE | FILE_READ_ATTRIBUTES | SYNCHRONIZE | READ_CONTROL | WRITE_DAC,
               kFileCreate, kFileDirectoryFile, path, "CONNECTOR_PATH_CREATE_FAILED", &directory)
      || !reparse_free(env, directory.get(), path, "CONNECTOR_PATH_CREATE_FAILED")
      || !seal_windows_scratch_directory_dacl(env, directory.get(), path)) return nullptr;
  WindowsFileSnapshot snapshot {};
  if (!windows_directory_snapshot(env, directory.get(), path, &snapshot)
      || !flush_windows_handle(env, parent.get(), parent_path, true)) return nullptr;
  return windows_directory_identity_value(env, path, snapshot);
}

napi_value windows_describe_owner_only_regular_file(napi_env env, napi_callback_info info) {
  napi_value args[2]; size_t count = 2;
  napi_get_cb_info(env, info, &count, args, nullptr, nullptr);
  std::string path; bool require_single_link = false;
  if (count != 2 || !string_argument(env, args[0], &path) || !bool_argument(env, args[1], &require_single_link)) return nullptr;
  WindowsHandle file;
  if (!open_windows_owner_only_path(env, path, false, FILE_READ_DATA | READ_CONTROL, &file)
      || !verify_windows_owner_only_dacl(env, file.get(), path)) return nullptr;
  WindowsFileSnapshot snapshot {};
  if (!windows_snapshot(env, file.get(), path, &snapshot)) return nullptr;
  if (require_single_link && snapshot.links != 1) {
    throw_error(env, "CONNECTOR_PATH_OWNER_ONLY_INVALID", "regular file has an unexpected hard link: " + path);
    return nullptr;
  }
  return windows_regular_file_identity_value(env, path, snapshot);
}

napi_value windows_create_owner_only_regular_file(napi_env env, napi_callback_info info) {
  napi_value args[4]; size_t count = 4;
  napi_get_cb_info(env, info, &count, args, nullptr, nullptr);
  std::string parent_path; std::string leaf_text; std::wstring leaf;
  if (count != 4 || !string_argument(env, args[0], &parent_path) || !string_argument(env, args[3], &leaf_text)
      || !windows_leaf_name(env, leaf_text, &leaf)) return nullptr;
  WindowsHandle parent;
  if (!open_windows_directory(env, parent_path, false, &parent, 0)) return nullptr;
  WindowsFileSnapshot parent_snapshot {};
  if (!windows_expected_directory(env, parent.get(), parent_path, args[1], args[2], &parent_snapshot)) return nullptr;
  const std::string path = parent_path + "\\" + leaf_text;
  WindowsHandle file;
  if (!nt_open(env, nt_create_file(), parent.get(), leaf,
               FILE_READ_DATA | FILE_WRITE_DATA | FILE_READ_ATTRIBUTES | SYNCHRONIZE | READ_CONTROL | WRITE_DAC,
               kFileCreate, kFileNonDirectoryFile, path, "CONNECTOR_PATH_CREATE_FAILED", &file)
      || !reparse_free(env, file.get(), path, "CONNECTOR_PATH_CREATE_FAILED")
      || !seal_windows_owner_only_dacl(env, file.get(), path)) return nullptr;
  napi_value result;
  if (!windows_native_descriptor(env, &file, true, path, &result)) return nullptr;
  return result;
}

napi_value windows_create_owner_only_scratch_regular_file(napi_env env, napi_callback_info info) {
  napi_value args[4]; size_t count = 4;
  napi_get_cb_info(env, info, &count, args, nullptr, nullptr);
  std::string parent_path; std::string leaf_text; std::wstring leaf;
  if (count != 4 || !string_argument(env, args[0], &parent_path) || !string_argument(env, args[3], &leaf_text)
      || !windows_leaf_name(env, leaf_text, &leaf)) return nullptr;
  WindowsHandle parent;
  if (!open_windows_directory(env, parent_path, false, &parent, READ_CONTROL)
      || !verify_windows_scratch_directory_dacl(env, parent.get(), parent_path)) return nullptr;
  WindowsFileSnapshot parent_snapshot {};
  if (!windows_expected_directory(env, parent.get(), parent_path, args[1], args[2], &parent_snapshot)) return nullptr;
  const std::string path = parent_path + "\\" + leaf_text;
  WindowsHandle file;
  if (!nt_open(env, nt_create_file(), parent.get(), leaf,
               FILE_READ_DATA | FILE_WRITE_DATA | FILE_READ_ATTRIBUTES | SYNCHRONIZE | READ_CONTROL | WRITE_DAC,
               kFileCreate, kFileNonDirectoryFile, path, "CONNECTOR_PATH_CREATE_FAILED", &file)
      || !reparse_free(env, file.get(), path, "CONNECTOR_PATH_CREATE_FAILED")
      || !verify_windows_inherited_scratch_file_dacl(env, file.get(), path)
      || !seal_windows_owner_only_dacl(env, file.get(), path)) return nullptr;
  napi_value result;
  if (!windows_native_descriptor(env, &file, true, path, &result)) return nullptr;
  return result;
}

bool windows_dacl_is_protected(napi_env env, HANDLE file, const std::string& path, bool* output) {
  PSECURITY_DESCRIPTOR descriptor = nullptr;
  const DWORD result = GetSecurityInfo(file, SE_FILE_OBJECT, DACL_SECURITY_INFORMATION,
                                       nullptr, nullptr, nullptr, nullptr, &descriptor);
  if (result != ERROR_SUCCESS) {
    throw_windows_error(env, "WINDOWS_OWNER_ONLY_DACL_INVALID", path, result);
    return false;
  }
  SECURITY_DESCRIPTOR_CONTROL control = 0;
  DWORD revision = 0;
  const bool described = GetSecurityDescriptorControl(descriptor, &control, &revision) != FALSE;
  if (descriptor != nullptr) LocalFree(descriptor);
  if (!described) {
    throw_windows_error(env, "WINDOWS_OWNER_ONLY_DACL_INVALID", path, GetLastError());
    return false;
  }
  *output = (control & SE_DACL_PROTECTED) != 0;
  return true;
}

napi_value windows_stabilize_owner_only_scratch_regular_file(napi_env env, napi_callback_info info) {
  napi_value args[2]; size_t count = 2;
  napi_get_cb_info(env, info, &count, args, nullptr, nullptr);
  std::string path; bool require_single_link = false;
  if (count != 2 || !string_argument(env, args[0], &path) || !bool_argument(env, args[1], &require_single_link)) return nullptr;
  WindowsHandle file;
  if (!open_windows_owner_only_path(env, path, false, FILE_READ_ATTRIBUTES | READ_CONTROL | WRITE_DAC, &file)) return nullptr;
  bool protected_dacl = false;
  if (!windows_dacl_is_protected(env, file.get(), path, &protected_dacl)) return nullptr;
  if (protected_dacl) {
    if (!verify_windows_owner_only_dacl(env, file.get(), path)) return nullptr;
  } else if (!verify_windows_inherited_scratch_file_dacl(env, file.get(), path)
             || !seal_windows_owner_only_dacl(env, file.get(), path)) return nullptr;
  WindowsFileSnapshot snapshot {};
  if (!windows_snapshot(env, file.get(), path, &snapshot)) return nullptr;
  if (require_single_link && snapshot.links != 1) {
    throw_error(env, "CONNECTOR_PATH_OWNER_ONLY_INVALID", "regular file has an unexpected hard link: " + path);
    return nullptr;
  }
  return windows_regular_file_identity_value(env, path, snapshot);
}

napi_value windows_open_owner_only_regular_file(napi_env env, napi_callback_info info) {
  napi_value args[6]; size_t count = 6;
  napi_get_cb_info(env, info, &count, args, nullptr, nullptr);
  std::string path; bool require_single_link = false;
  if (count != 6 || !string_argument(env, args[0], &path) || !bool_argument(env, args[5], &require_single_link)) return nullptr;
  WindowsHandle file;
  if (!open_windows_owner_only_path(env, path, false, FILE_READ_DATA | READ_CONTROL, &file)
      || !verify_windows_owner_only_dacl(env, file.get(), path)) return nullptr;
  WindowsFileSnapshot snapshot {};
  if (!windows_snapshot(env, file.get(), path, &snapshot)
      || !expected_windows_regular_identity(env, snapshot, args[1], args[2], args[3], args[4], path)) return nullptr;
  napi_value result;
  if (!windows_native_descriptor(env, &file, false, path, &result)) return nullptr;
  return result;
}

napi_value windows_remove_owner_only_regular_file(napi_env env, napi_callback_info info) {
  napi_value args[5]; size_t count = 5;
  napi_get_cb_info(env, info, &count, args, nullptr, nullptr);
  std::string path;
  if (count != 5 || !string_argument(env, args[0], &path)) return nullptr;
  WindowsHandle parent; std::wstring leaf;
  if (!open_windows_parent(env, path, &parent, &leaf)) return nullptr;
  {
    WindowsHandle file;
    if (!nt_open(env, nt_create_file(), parent.get(), leaf,
                 DELETE | FILE_READ_ATTRIBUTES | READ_CONTROL | SYNCHRONIZE,
                 kFileOpen, kFileNonDirectoryFile, path, "CONNECTOR_PATH_NOT_REGULAR_FILE", &file)
        || !reparse_free(env, file.get(), path, "CONNECTOR_PATH_NOT_REGULAR_FILE")
        || !verify_windows_owner_only_dacl(env, file.get(), path)) return nullptr;
    WindowsFileSnapshot snapshot {};
    if (!windows_snapshot(env, file.get(), path, &snapshot)
        || !expected_windows_regular_identity(env, snapshot, args[1], args[2], args[3], args[4], path)) return nullptr;
    FILE_DISPOSITION_INFO disposition { TRUE };
    if (!SetFileInformationByHandle(file.get(), FileDispositionInfo, &disposition, sizeof(disposition))) {
      throw_windows_error(env, "CONNECTOR_PATH_DELETE_FAILED", path, GetLastError());
      return nullptr;
    }
  }
  if (!flush_windows_handle(env, parent.get(), path, true)) return nullptr;
  napi_value result; napi_get_undefined(env, &result); return result;
}

napi_value windows_remove_owner_only_artifact_regular_file(napi_env env, napi_callback_info info) {
  napi_value args[6]; size_t count = 6;
  napi_get_cb_info(env, info, &count, args, nullptr, nullptr);
  std::string path; bool executable = false;
  if (count != 6 || !string_argument(env, args[0], &path) || !bool_argument(env, args[5], &executable)) return nullptr;
  (void)executable;
  WindowsHandle parent; std::wstring leaf;
  if (!open_windows_parent(env, path, &parent, &leaf)) return nullptr;
  {
    WindowsHandle file;
    if (!nt_open(env, nt_create_file(), parent.get(), leaf,
                 DELETE | FILE_READ_ATTRIBUTES | READ_CONTROL | SYNCHRONIZE,
                 kFileOpen, kFileNonDirectoryFile, path, "CONNECTOR_PATH_NOT_REGULAR_FILE", &file)
        || !reparse_free(env, file.get(), path, "CONNECTOR_PATH_NOT_REGULAR_FILE")
        || !verify_windows_owner_only_dacl(env, file.get(), path)) return nullptr;
    WindowsFileSnapshot snapshot {};
    if (!windows_snapshot(env, file.get(), path, &snapshot)
        || snapshot.links != 1
        || !expected_windows_regular_identity(env, snapshot, args[1], args[2], args[3], args[4], path)) {
      if (snapshot.links != 1) {
        throw_error(env, "CONNECTOR_PATH_OWNER_ONLY_INVALID", "artifact file has an unexpected hard link: " + path);
      }
      return nullptr;
    }
    FILE_DISPOSITION_INFO disposition { TRUE };
    if (!SetFileInformationByHandle(file.get(), FileDispositionInfo, &disposition, sizeof(disposition))) {
      throw_windows_error(env, "CONNECTOR_PATH_DELETE_FAILED", path, GetLastError());
      return nullptr;
    }
  }
  if (!flush_windows_handle(env, parent.get(), path, true)) return nullptr;
  napi_value result; napi_get_undefined(env, &result); return result;
}

bool windows_leaf_is_absent(napi_env env, HANDLE parent, const std::wstring& leaf, const std::string& path, bool* output) {
  WindowsHandle file;
  const NtCreateFileFunction create_file = nt_create_file();
  if (create_file == nullptr) {
    throw_error(env, "CONNECTOR_PATH_PLATFORM_UNAVAILABLE", "NtCreateFile is unavailable");
    return false;
  }
  if (leaf.size() * sizeof(wchar_t) > USHRT_MAX) {
    throw_error(env, "CONNECTOR_PATH_INVALID", "path is too long");
    return false;
  }
  UNICODE_STRING object_name {};
  object_name.Buffer = const_cast<PWSTR>(leaf.data());
  object_name.Length = static_cast<USHORT>(leaf.size() * sizeof(wchar_t));
  object_name.MaximumLength = object_name.Length;
  OBJECT_ATTRIBUTES attributes {};
  attributes.Length = sizeof(attributes);
  attributes.RootDirectory = parent;
  attributes.ObjectName = &object_name;
  attributes.Attributes = OBJ_CASE_INSENSITIVE;
  IO_STATUS_BLOCK status_block {};
  HANDLE raw = INVALID_HANDLE_VALUE;
  const NTSTATUS status = create_file(
      &raw, FILE_READ_ATTRIBUTES | SYNCHRONIZE, &attributes, &status_block, nullptr, FILE_ATTRIBUTE_NORMAL,
      FILE_SHARE_READ | FILE_SHARE_WRITE, kFileOpen,
      kFileOpenReparsePoint | kFileSynchronousIoNonAlert, nullptr, 0);
  if (status < 0 || raw == INVALID_HANDLE_VALUE) {
    const DWORD error = nt_status_to_windows_error(status);
    if (error == ERROR_FILE_NOT_FOUND || error == ERROR_PATH_NOT_FOUND) {
      *output = true;
      return true;
    }
    throw_windows_error(env, "CONNECTOR_PATH_NOT_REGULAR_FILE", path, error);
    return false;
  }
  WindowsHandle file(raw);
  *output = false;
  return true;
}

napi_value windows_owner_only_leaf_is_absent(napi_env env, napi_callback_info info) {
  napi_value args[3]; size_t count = 3;
  napi_get_cb_info(env, info, &count, args, nullptr, nullptr);
  std::string path;
  if (count != 3 || !string_argument(env, args[0], &path)) return nullptr;
  WindowsHandle parent; std::wstring leaf;
  if (!open_windows_parent(env, path, &parent, &leaf)) return nullptr;
  WindowsFileSnapshot parent_snapshot {};
  if (!windows_expected_directory(env, parent.get(), path, args[1], args[2], &parent_snapshot)) return nullptr;
  bool absent = false;
  if (!windows_leaf_is_absent(env, parent.get(), leaf, path, &absent)) return nullptr;
  napi_value result; napi_get_boolean(env, absent, &result); return result;
}

napi_value windows_publish_owner_only_regular_file(napi_env env, napi_callback_info info) {
  napi_value args[8]; size_t count = 8;
  napi_get_cb_info(env, info, &count, args, nullptr, nullptr);
  std::string staging_path; std::string destination_path;
  if (count != 8 || !string_argument(env, args[0], &staging_path) || !string_argument(env, args[1], &destination_path)) return nullptr;
  WindowsHandle staging_parent; WindowsHandle destination_parent; std::wstring staging_leaf; std::wstring destination_leaf;
  if (!open_windows_parent(env, staging_path, &staging_parent, &staging_leaf)
      || !open_windows_parent(env, destination_path, &destination_parent, &destination_leaf)) return nullptr;
  WindowsFileSnapshot staging_parent_snapshot {}; WindowsFileSnapshot destination_parent_snapshot {};
  if (!windows_directory_snapshot(env, staging_parent.get(), staging_path, &staging_parent_snapshot)
      || !windows_expected_directory(env, destination_parent.get(), destination_path, args[6], args[7], &destination_parent_snapshot)
      || staging_parent_snapshot.dev != destination_parent_snapshot.dev || staging_parent_snapshot.ino != destination_parent_snapshot.ino) {
    throw_error(env, "CONNECTOR_PATH_CHANGED", "staging and destination do not share one held parent");
    return nullptr;
  }
  WindowsHandle staging;
  if (!nt_open(env, nt_create_file(), staging_parent.get(), staging_leaf,
               FILE_READ_DATA | FILE_READ_ATTRIBUTES | FILE_WRITE_ATTRIBUTES | SYNCHRONIZE | READ_CONTROL,
               kFileOpen, kFileNonDirectoryFile, staging_path, "CONNECTOR_PATH_NOT_REGULAR_FILE", &staging)
      || !reparse_free(env, staging.get(), staging_path, "CONNECTOR_PATH_NOT_REGULAR_FILE")
      || !verify_windows_owner_only_dacl(env, staging.get(), staging_path)) return nullptr;
  WindowsFileSnapshot staging_snapshot {};
  if (!windows_snapshot(env, staging.get(), staging_path, &staging_snapshot)
      || staging_snapshot.links != 1
      || !expected_windows_regular_identity(env, staging_snapshot, args[2], args[3], args[4], args[5], staging_path)) return nullptr;
  bool absent = false;
  if (!windows_leaf_is_absent(env, destination_parent.get(), destination_leaf, destination_path, &absent)) return nullptr;
  if (!absent) {
    throw_error(env, "CONNECTOR_PATH_DESTINATION_EXISTS", "destination leaf already exists: " + destination_path);
    return nullptr;
  }
  std::vector<BYTE> link_bytes(sizeof(FILE_LINK_INFO) + destination_leaf.size() * sizeof(wchar_t));
  auto* link = reinterpret_cast<FILE_LINK_INFO*>(link_bytes.data());
  link->ReplaceIfExists = FALSE;
  link->RootDirectory = destination_parent.get();
  link->FileNameLength = static_cast<DWORD>(destination_leaf.size() * sizeof(wchar_t));
  std::memcpy(link->FileName, destination_leaf.data(), link->FileNameLength);
  if (!SetFileInformationByHandle(staging.get(), FileLinkInfo, link, static_cast<DWORD>(link_bytes.size()))) {
    throw_windows_error(env, "CONNECTOR_PATH_PUBLISH_FAILED", destination_path, GetLastError());
    return nullptr;
  }
  WindowsHandle published;
  if (!nt_open(env, nt_create_file(), destination_parent.get(), destination_leaf,
               FILE_READ_DATA | FILE_READ_ATTRIBUTES | SYNCHRONIZE | READ_CONTROL,
               kFileOpen, kFileNonDirectoryFile, destination_path, "CONNECTOR_PATH_PUBLISH_FAILED", &published)
      || !reparse_free(env, published.get(), destination_path, "CONNECTOR_PATH_PUBLISH_FAILED")
      || !verify_windows_owner_only_dacl(env, published.get(), destination_path)) return nullptr;
  WindowsFileSnapshot published_snapshot {};
  if (!windows_snapshot(env, published.get(), destination_path, &published_snapshot)
      || published_snapshot.dev != staging_snapshot.dev || published_snapshot.ino != staging_snapshot.ino
      || !flush_windows_handle(env, staging.get(), staging_path, false)
      || !flush_windows_handle(env, destination_parent.get(), destination_path, true)) return nullptr;
  return windows_regular_file_identity_value(env, destination_path, published_snapshot);
}

napi_value windows_available_bytes(napi_env env, napi_callback_info info) {
  napi_value args[1]; size_t count = 1;
  napi_get_cb_info(env, info, &count, args, nullptr, nullptr);
  std::string path;
  if (count != 1 || !string_argument(env, args[0], &path)) return nullptr;
  WindowsHandle directory;
  if (!open_windows_directory(env, path, false, &directory)) return nullptr;
  DWORD length = GetFinalPathNameByHandleW(directory.get(), nullptr, 0, FILE_NAME_NORMALIZED | VOLUME_NAME_DOS);
  if (length == 0 || length > 32 * 1024) {
    throw_windows_error(env, "CONNECTOR_PATH_NOT_DIRECTORY", path, GetLastError());
    return nullptr;
  }
  std::vector<wchar_t> final_path(length + 1);
  const DWORD written = GetFinalPathNameByHandleW(directory.get(), final_path.data(), static_cast<DWORD>(final_path.size()),
                                                   FILE_NAME_NORMALIZED | VOLUME_NAME_DOS);
  if (written == 0 || written >= final_path.size()) {
    throw_windows_error(env, "CONNECTOR_PATH_NOT_DIRECTORY", path, GetLastError());
    return nullptr;
  }
  ULARGE_INTEGER available {};
  if (!GetDiskFreeSpaceExW(final_path.data(), &available, nullptr, nullptr)) {
    throw_windows_error(env, "CONNECTOR_PATH_NOT_DIRECTORY", path, GetLastError());
    return nullptr;
  }
  napi_value result; napi_create_bigint_uint64(env, available.QuadPart, &result); return result;
}

 napi_value windows_owner_only_directory_entries_profile(napi_env env, napi_callback_info info, bool scratch) {
  napi_value args[2]; size_t count = 2;
  napi_get_cb_info(env, info, &count, args, nullptr, nullptr);
  std::string path; uint32_t max_entries = 0;
  if (count != 2 || !string_argument(env, args[0], &path)
      || napi_get_value_uint32(env, args[1], &max_entries) != napi_ok || max_entries == 0) {
    throw_error(env, "CONNECTOR_PATH_INVALID", "expected a positive directory entry limit");
    return nullptr;
  }
  WindowsHandle directory;
  if (!open_windows_directory(env, path, false, &directory, READ_CONTROL)
      || !(scratch ? verify_windows_scratch_directory_dacl(env, directory.get(), path)
                    : verify_windows_owner_only_dacl(env, directory.get(), path))) return nullptr;
  DWORD length = GetFinalPathNameByHandleW(directory.get(), nullptr, 0, FILE_NAME_NORMALIZED | VOLUME_NAME_DOS);
  if (length == 0 || length > 32 * 1024) {
    throw_windows_error(env, "CONNECTOR_PATH_NOT_DIRECTORY", path, GetLastError());
    return nullptr;
  }
  std::vector<wchar_t> directory_path(length + 1);
  const DWORD written = GetFinalPathNameByHandleW(directory.get(), directory_path.data(), static_cast<DWORD>(directory_path.size()),
                                                   FILE_NAME_NORMALIZED | VOLUME_NAME_DOS);
  if (written == 0 || written >= directory_path.size()) {
    throw_windows_error(env, "CONNECTOR_PATH_NOT_DIRECTORY", path, GetLastError());
    return nullptr;
  }
  std::wstring pattern(directory_path.data(), written);
  if (!pattern.empty() && pattern.back() != L'\\') pattern.push_back(L'\\');
  pattern.push_back(L'*');
  WIN32_FIND_DATAW entry {};
  HANDLE search = FindFirstFileW(pattern.c_str(), &entry);
  if (search == INVALID_HANDLE_VALUE) {
    const DWORD error = GetLastError();
    if (error == ERROR_FILE_NOT_FOUND) {
      napi_value empty; napi_create_array(env, &empty); return empty;
    }
    throw_windows_error(env, "CONNECTOR_PATH_NOT_DIRECTORY", path, error);
    return nullptr;
  }
  napi_value result; napi_create_array(env, &result);
  uint32_t index = 0;
  do {
    const std::wstring leaf(entry.cFileName);
    if (leaf == L"." || leaf == L"..") continue;
    const int bytes = WideCharToMultiByte(CP_UTF8, WC_ERR_INVALID_CHARS, leaf.data(), static_cast<int>(leaf.size()), nullptr, 0, nullptr, nullptr);
    if (bytes <= 0 || static_cast<size_t>(bytes) > kMaximumPathBytes) {
      FindClose(search);
      throw_error(env, "CONNECTOR_PATH_INVALID", "directory contains a non-UTF-8 leaf: " + path);
      return nullptr;
    }
    std::string utf8(static_cast<size_t>(bytes), '\0');
    if (WideCharToMultiByte(CP_UTF8, WC_ERR_INVALID_CHARS, leaf.data(), static_cast<int>(leaf.size()), utf8.data(), bytes, nullptr, nullptr) != bytes) {
      FindClose(search);
      throw_error(env, "CONNECTOR_PATH_INVALID", "directory contains a non-UTF-8 leaf: " + path);
      return nullptr;
    }
    if (index >= max_entries) {
      FindClose(search);
      throw_error(env, "CONNECTOR_PATH_LIMIT_EXCEEDED", "directory entry limit exceeded: " + path);
      return nullptr;
    }
    napi_value value; napi_create_string_utf8(env, utf8.data(), utf8.size(), &value);
    napi_set_element(env, result, index, value);
    index += 1;
  } while (FindNextFileW(search, &entry));
  const DWORD final_error = GetLastError();
  FindClose(search);
  if (final_error != ERROR_NO_MORE_FILES) {
    throw_windows_error(env, "CONNECTOR_PATH_NOT_DIRECTORY", path, final_error);
    return nullptr;
  }
  return result;
}

napi_value windows_owner_only_directory_entries(napi_env env, napi_callback_info info) {
  return windows_owner_only_directory_entries_profile(env, info, false);
}

napi_value windows_owner_only_scratch_directory_entries(napi_env env, napi_callback_info info) {
  return windows_owner_only_directory_entries_profile(env, info, true);
}

napi_value windows_sync_directory(napi_env env, napi_callback_info info) {
  napi_value args[1]; size_t count = 1;
  napi_get_cb_info(env, info, &count, args, nullptr, nullptr);
  std::string path;
  if (count != 1 || !string_argument(env, args[0], &path)) return nullptr;
  WindowsHandle directory;
  if (!open_windows_directory(env, path, false, &directory)
      || !flush_windows_handle(env, directory.get(), path, true)) return nullptr;
  napi_value result; napi_get_undefined(env, &result); return result;
}

napi_value windows_sync_regular_file(napi_env env, napi_callback_info info) {
  napi_value args[1]; size_t count = 1;
  napi_get_cb_info(env, info, &count, args, nullptr, nullptr);
  std::string path;
  if (count != 1 || !string_argument(env, args[0], &path)) return nullptr;
  WindowsHandle parent; std::wstring leaf;
  if (!open_windows_parent(env, path, &parent, &leaf)) return nullptr;
  WindowsHandle file;
  if (!nt_open(env, nt_create_file(), parent.get(), leaf,
               FILE_READ_ATTRIBUTES | SYNCHRONIZE, kFileOpen, kFileNonDirectoryFile,
               path, "CONNECTOR_PATH_NOT_REGULAR_FILE", &file)
      || !reparse_free(env, file.get(), path, "CONNECTOR_PATH_NOT_REGULAR_FILE")
      || !flush_windows_handle(env, file.get(), path, false)) return nullptr;
  napi_value result; napi_get_undefined(env, &result); return result;
}

 napi_value windows_remove_owner_only_directory_profile(napi_env env, napi_callback_info info, bool scratch) {
  napi_value args[5]; size_t count = 5;
  napi_get_cb_info(env, info, &count, args, nullptr, nullptr);
  std::string path;
  if (count != 5 || !string_argument(env, args[0], &path)) return nullptr;
  WindowsHandle parent; std::wstring leaf;
  if (!open_windows_parent(env, path, &parent, &leaf)) return nullptr;
  WindowsFileSnapshot parent_snapshot {};
  if (!windows_expected_directory(env, parent.get(), path, args[3], args[4], &parent_snapshot)) return nullptr;
  {
    WindowsHandle directory;
    if (!nt_open(env, nt_create_file(), parent.get(), leaf,
                 DELETE | FILE_LIST_DIRECTORY | FILE_TRAVERSE | FILE_READ_ATTRIBUTES | SYNCHRONIZE | READ_CONTROL,
                 kFileOpen, kFileDirectoryFile, path, "CONNECTOR_PATH_NOT_DIRECTORY", &directory)
        || !reparse_free(env, directory.get(), path, "CONNECTOR_PATH_NOT_DIRECTORY")
        || !(scratch ? verify_windows_scratch_directory_dacl(env, directory.get(), path)
                      : verify_windows_owner_only_dacl(env, directory.get(), path))) return nullptr;
    WindowsFileSnapshot snapshot {};
    if (!windows_expected_directory(env, directory.get(), path, args[1], args[2], &snapshot)) return nullptr;
    FILE_DISPOSITION_INFO disposition { TRUE };
    if (!SetFileInformationByHandle(directory.get(), FileDispositionInfo, &disposition, sizeof(disposition))) {
      throw_windows_error(env, "CONNECTOR_PATH_DELETE_FAILED", path, GetLastError());
      return nullptr;
    }
  }
  if (!flush_windows_handle(env, parent.get(), path, true)) return nullptr;
  napi_value result; napi_get_undefined(env, &result); return result;
}

napi_value windows_remove_owner_only_directory(napi_env env, napi_callback_info info) {
  return windows_remove_owner_only_directory_profile(env, info, false);
}

napi_value windows_remove_owner_only_scratch_directory(napi_env env, napi_callback_info info) {
  return windows_remove_owner_only_directory_profile(env, info, true);
}

bool read_windows_file(napi_env env, HANDLE file, const std::string& path, uint32_t limit, std::string* content, WindowsFileSnapshot* snapshot) {
  if (!windows_snapshot(env, file, path, snapshot)) return false;
  if (snapshot->size > limit) {
    throw_error(env, "CONNECTOR_PATH_TOO_LARGE", "CONNECTOR_PATH_TOO_LARGE: " + path);
    return false;
  }
  content->resize(static_cast<size_t>(snapshot->size));
  size_t offset = 0;
  while (offset < content->size()) {
    DWORD read_bytes = 0;
    const DWORD requested = static_cast<DWORD>(std::min<size_t>(content->size() - offset, 1 << 20));
    if (!ReadFile(file, content->data() + offset, requested, &read_bytes, nullptr) || read_bytes == 0) {
      throw_windows_error(env, "CONNECTOR_PATH_CHANGED", path, GetLastError());
      return false;
    }
    offset += read_bytes;
  }
  WindowsFileSnapshot after {};
  if (!windows_snapshot(env, file, path, &after) || after.dev != snapshot->dev || after.ino != snapshot->ino || after.size != snapshot->size) {
    throw_error(env, "CONNECTOR_PATH_CHANGED", "CONNECTOR_PATH_CHANGED: " + path);
    return false;
  }
  *snapshot = after;
  return true;
}

bool write_windows_file(napi_env env, HANDLE file, const std::string& path, const std::string& content) {
  size_t offset = 0;
  while (offset < content.size()) {
    DWORD written = 0;
    const DWORD requested = static_cast<DWORD>(std::min<size_t>(content.size() - offset, 1 << 20));
    if (!WriteFile(file, content.data() + offset, requested, &written, nullptr) || written == 0) {
      throw_windows_error(env, "CONNECTOR_PATH_WRITE_FAILED", path, GetLastError());
      return false;
    }
    offset += written;
  }
  return true;
}

bool seek_windows_file(napi_env env, HANDLE file, const std::string& path, LONGLONG distance, DWORD origin) {
  LARGE_INTEGER offset {};
  offset.QuadPart = distance;
  if (!SetFilePointerEx(file, offset, nullptr, origin)) {
    throw_windows_error(env, "CONNECTOR_PATH_WRITE_FAILED", path, GetLastError());
    return false;
  }
  return true;
}

bool lock_windows_regular_file(napi_env env, HANDLE file, const std::string& path) {
  WindowsFileSnapshot snapshot {};
  if (!windows_snapshot(env, file, path, &snapshot)) return false;
  OVERLAPPED range {};
  if (!LockFileEx(file, LOCKFILE_EXCLUSIVE_LOCK | LOCKFILE_FAIL_IMMEDIATELY, 0, MAXDWORD, MAXDWORD, &range)) {
    const DWORD error = GetLastError();
    if (error == ERROR_LOCK_VIOLATION) {
      throw_error(env, "CONNECTOR_PATH_BUSY", "CONNECTOR_PATH_BUSY: " + path);
      return false;
    }
    throw_windows_error(env, "CONNECTOR_PATH_LOCK_FAILED", path, error);
    return false;
  }
  return true;
}

napi_value windows_assert_directory(napi_env env, napi_callback_info info) {
  napi_value args[1]; size_t count = 1;
  napi_get_cb_info(env, info, &count, args, nullptr, nullptr);
  std::string path;
  if (count != 1 || !string_argument(env, args[0], &path)) return nullptr;
  WindowsHandle directory;
  if (!open_windows_directory(env, path, false, &directory)) return nullptr;
  napi_value result; napi_get_undefined(env, &result); return result;
}

napi_value windows_ensure_directory(napi_env env, napi_callback_info info) {
  napi_value args[1]; size_t count = 1;
  napi_get_cb_info(env, info, &count, args, nullptr, nullptr);
  std::string path;
  if (count != 1 || !string_argument(env, args[0], &path)) return nullptr;
  WindowsHandle directory;
  if (!open_windows_directory(env, path, true, &directory)) return nullptr;
  napi_value result; napi_get_undefined(env, &result); return result;
}

napi_value windows_read_file(napi_env env, napi_callback_info info) {
  napi_value args[2]; size_t count = 2;
  napi_get_cb_info(env, info, &count, args, nullptr, nullptr);
  std::string path; uint32_t limit = 0;
  if (count != 2 || !string_argument(env, args[0], &path) || !uint_argument(env, args[1], &limit)) return nullptr;
  WindowsHandle parent; std::wstring leaf;
  if (!open_windows_parent(env, path, &parent, &leaf)) return nullptr;
  WindowsHandle file;
  if (!nt_open(env, nt_create_file(), parent.get(), leaf,
               FILE_READ_DATA | FILE_READ_ATTRIBUTES | SYNCHRONIZE,
               kFileOpen, kFileNonDirectoryFile, path, "CONNECTOR_PATH_NOT_REGULAR_FILE", &file) ||
      !reparse_free(env, file.get(), path, "CONNECTOR_PATH_NOT_REGULAR_FILE")) return nullptr;
  std::string content; WindowsFileSnapshot snapshot {};
  if (!read_windows_file(env, file.get(), path, limit, &content, &snapshot)) return nullptr;
  napi_value result; napi_create_object(env, &result); napi_value value;
  napi_create_string_utf8(env, content.data(), content.size(), &value); napi_set_named_property(env, result, "content", value);
  napi_create_bigint_uint64(env, snapshot.dev, &value); napi_set_named_property(env, result, "dev", value);
  napi_create_bigint_uint64(env, snapshot.ino, &value); napi_set_named_property(env, result, "ino", value);
  napi_create_uint32(env, static_cast<uint32_t>(snapshot.size), &value); napi_set_named_property(env, result, "size", value);
  napi_create_double(env, static_cast<double>(snapshot.mtime_ms), &value); napi_set_named_property(env, result, "mtimeMs", value);
  return result;
}

napi_value windows_append_bounded_file(napi_env env, napi_callback_info info) {
  napi_value args[4]; size_t count = 4;
  napi_get_cb_info(env, info, &count, args, nullptr, nullptr);
  std::string path; std::string content; uint32_t max_bytes = 0; uint32_t retained_bytes = 0;
  if (count != 4 || !string_argument(env, args[0], &path) || !content_argument(env, args[1], &content) ||
      !uint_argument(env, args[2], &max_bytes) || !uint_argument(env, args[3], &retained_bytes) ||
      max_bytes == 0 || retained_bytes == 0 || retained_bytes > max_bytes || content.size() > UINT32_MAX - max_bytes) {
    throw_error(env, "CONNECTOR_PATH_INVALID", "expected a bounded diagnostics append");
    return nullptr;
  }
  WindowsHandle parent; std::wstring leaf;
  if (!open_windows_parent(env, path, &parent, &leaf)) return nullptr;
  WindowsHandle file;
  if (!nt_open(env, nt_create_file(), parent.get(), leaf,
               FILE_READ_DATA | FILE_WRITE_DATA | FILE_READ_ATTRIBUTES | SYNCHRONIZE,
               kFileOpenIf, kFileNonDirectoryFile, path, "CONNECTOR_PATH_NOT_REGULAR_FILE", &file) ||
      !reparse_free(env, file.get(), path, "CONNECTOR_PATH_NOT_REGULAR_FILE")) return nullptr;
  if (!lock_windows_regular_file(env, file.get(), path)) return nullptr;
  if (!seek_windows_file(env, file.get(), path, 0, FILE_END)) return nullptr;
  if (!write_windows_file(env, file.get(), path, content)) return nullptr;
  WindowsFileSnapshot snapshot {};
  if (!windows_snapshot(env, file.get(), path, &snapshot)) return nullptr;
  if (snapshot.size > max_bytes) {
    if (!seek_windows_file(env, file.get(), path, 0, FILE_BEGIN)) return nullptr;
    std::string existing; WindowsFileSnapshot read_snapshot {};
    if (!read_windows_file(env, file.get(), path, max_bytes + static_cast<uint32_t>(content.size()), &existing, &read_snapshot)) return nullptr;
    const std::string retained = retained_complete_lines(existing, retained_bytes);
    if (!seek_windows_file(env, file.get(), path, 0, FILE_BEGIN)) return nullptr;
    if (!SetEndOfFile(file.get())) { throw_windows_error(env, "CONNECTOR_PATH_WRITE_FAILED", path, GetLastError()); return nullptr; }
    if (!write_windows_file(env, file.get(), path, retained)) return nullptr;
  }
  if (!FlushFileBuffers(file.get())) { throw_windows_error(env, "CONNECTOR_PATH_WRITE_FAILED", path, GetLastError()); return nullptr; }
  napi_value result; napi_get_undefined(env, &result); return result;
}

napi_value windows_replace_file(napi_env env, napi_callback_info info) {
  napi_value args[2]; size_t count = 2;
  napi_get_cb_info(env, info, &count, args, nullptr, nullptr);
  std::string path; std::string content;
  if (count != 2 || !string_argument(env, args[0], &path) || !content_argument(env, args[1], &content)) return nullptr;
  WindowsHandle parent; std::wstring leaf;
  if (!open_windows_parent(env, path, &parent, &leaf)) return nullptr;
  const std::wstring temporary = L"." + leaf + L".sapilume-" + std::to_wstring(GetCurrentProcessId()) + L"-" +
      std::to_wstring(windows_temporary_file_nonce.fetch_add(1, std::memory_order_relaxed)) + L".tmp";
  WindowsHandle file;
  if (!nt_open(env, nt_create_file(), parent.get(), temporary,
               FILE_WRITE_DATA | FILE_READ_ATTRIBUTES | SYNCHRONIZE | DELETE,
               kFileCreate, kFileNonDirectoryFile, path, "CONNECTOR_PATH_WRITE_FAILED", &file) ||
      !reparse_free(env, file.get(), path, "CONNECTOR_PATH_WRITE_FAILED")) return nullptr;
  if (!write_windows_file(env, file.get(), path, content) || !FlushFileBuffers(file.get())) {
    FILE_DISPOSITION_INFO discard { TRUE };
    SetFileInformationByHandle(file.get(), FileDispositionInfo, &discard, sizeof(discard));
    return nullptr;
  }
  if (!windows_regular_or_missing_at(env, parent.get(), leaf, path)) {
    FILE_DISPOSITION_INFO discard { TRUE };
    SetFileInformationByHandle(file.get(), FileDispositionInfo, &discard, sizeof(discard));
    return nullptr;
  }
  std::vector<unsigned char> rename_bytes(sizeof(FILE_RENAME_INFO) + leaf.size() * sizeof(wchar_t));
  auto* rename = reinterpret_cast<FILE_RENAME_INFO*>(rename_bytes.data());
  rename->ReplaceIfExists = TRUE;
  rename->RootDirectory = parent.get();
  rename->FileNameLength = static_cast<DWORD>(leaf.size() * sizeof(wchar_t));
  std::memcpy(rename->FileName, leaf.data(), rename->FileNameLength);
  if (!SetFileInformationByHandle(file.get(), FileRenameInfo, rename, static_cast<DWORD>(rename_bytes.size()))) {
    throw_windows_error(env, "CONNECTOR_PATH_WRITE_FAILED", path, GetLastError());
    FILE_DISPOSITION_INFO discard { TRUE };
    SetFileInformationByHandle(file.get(), FileDispositionInfo, &discard, sizeof(discard));
    return nullptr;
  }
  napi_value result; napi_get_undefined(env, &result); return result;
}

napi_value windows_create_file_if_missing_or_exact(napi_env env, napi_callback_info info) {
  napi_value args[2]; size_t count = 2;
  napi_get_cb_info(env, info, &count, args, nullptr, nullptr);
  std::string path; std::string content;
  if (count != 2 || !string_argument(env, args[0], &path) || !content_argument(env, args[1], &content)) return nullptr;
  WindowsHandle parent; std::wstring leaf;
  if (!open_windows_parent(env, path, &parent, &leaf)) return nullptr;
  WindowsHandle file; ULONG_PTR creation_information = 0;
  if (!nt_open(env, nt_create_file(), parent.get(), leaf,
               FILE_READ_DATA | FILE_WRITE_DATA | FILE_READ_ATTRIBUTES | SYNCHRONIZE,
               kFileOpenIf, kFileNonDirectoryFile, path, "CONNECTOR_PATH_NOT_REGULAR_FILE", &file, &creation_information) ||
      !reparse_free(env, file.get(), path, "CONNECTOR_PATH_NOT_REGULAR_FILE")) return nullptr;
  if (creation_information == kFileCreated) {
    if (!write_windows_file(env, file.get(), path, content)) return nullptr;
    if (!FlushFileBuffers(file.get())) { throw_windows_error(env, "CONNECTOR_PATH_WRITE_FAILED", path, GetLastError()); return nullptr; }
    napi_value result; napi_get_boolean(env, true, &result); return result;
  }
  std::string actual; WindowsFileSnapshot snapshot {};
  if (!read_windows_file(env, file.get(), path, static_cast<uint32_t>(content.size()), &actual, &snapshot)) return nullptr;
  if (actual != content) {
    throw_error(env, "CONNECTOR_PATH_CONTENT_MISMATCH", "CONNECTOR_PATH_CONTENT_MISMATCH: " + path);
    return nullptr;
  }
  napi_value result; napi_get_boolean(env, false, &result); return result;
}

napi_value windows_remove_file_if_exact(napi_env env, napi_callback_info info) {
  napi_value args[2]; size_t count = 2;
  napi_get_cb_info(env, info, &count, args, nullptr, nullptr);
  std::string path; std::string content;
  if (count != 2 || !string_argument(env, args[0], &path) || !content_argument(env, args[1], &content)) return nullptr;
  WindowsHandle parent; std::wstring leaf;
  if (!open_windows_parent(env, path, &parent, &leaf)) return nullptr;
  WindowsHandle file;
  if (!nt_open(env, nt_create_file(), parent.get(), leaf,
               DELETE | FILE_READ_DATA | FILE_READ_ATTRIBUTES | SYNCHRONIZE,
               kFileOpen, kFileNonDirectoryFile, path, "CONNECTOR_PATH_NOT_REGULAR_FILE", &file) ||
      !reparse_free(env, file.get(), path, "CONNECTOR_PATH_NOT_REGULAR_FILE")) return nullptr;
  std::string actual; WindowsFileSnapshot snapshot {};
  if (!read_windows_file(env, file.get(), path, static_cast<uint32_t>(content.size()), &actual, &snapshot)) return nullptr;
  if (actual != content) {
    throw_error(env, "CONNECTOR_PATH_CONTENT_MISMATCH", "CONNECTOR_PATH_CONTENT_MISMATCH: " + path);
    return nullptr;
  }
  FILE_DISPOSITION_INFO disposition { TRUE };
  if (!SetFileInformationByHandle(file.get(), FileDispositionInfo, &disposition, sizeof(disposition))) {
    throw_windows_error(env, "CONNECTOR_PATH_DELETE_FAILED", path, GetLastError());
    return nullptr;
  }
  napi_value result; napi_get_undefined(env, &result); return result;
}

class ComApartment {
 public:
  ComApartment() : result_(CoInitializeEx(nullptr, COINIT_MULTITHREADED)) {}
  ~ComApartment() { if (SUCCEEDED(result_)) CoUninitialize(); }
  HRESULT result() const { return result_; }
 private:
  HRESULT result_;
};

template <typename T>
class ComPointer {
 public:
  ComPointer() = default;
  ~ComPointer() { if (value_ != nullptr) value_->Release(); }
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
  ~Bstr() { if (value_ != nullptr) SysFreeString(value_); }
  BSTR get() const { return value_; }
 private:
  BSTR value_;
};

bool wide_to_utf8(napi_env env, const std::wstring& input, std::string* output) {
  if (input.empty()) { output->clear(); return true; }
  const int size = WideCharToMultiByte(CP_UTF8, WC_ERR_INVALID_CHARS, input.data(), static_cast<int>(input.size()), nullptr, 0, nullptr, nullptr);
  if (size <= 0) { throw_error(env, "WINDOWS_CORE_SERVICE_INVALID", "Task Scheduler returned invalid Unicode"); return false; }
  output->resize(static_cast<size_t>(size));
  if (WideCharToMultiByte(CP_UTF8, WC_ERR_INVALID_CHARS, input.data(), static_cast<int>(input.size()), output->data(), size, nullptr, nullptr) != size) {
    throw_error(env, "WINDOWS_CORE_SERVICE_INVALID", "Task Scheduler returned invalid Unicode");
    return false;
  }
  return true;
}

bool task_error(napi_env env, const char* code, const std::string& definition_ref, HRESULT result) {
  throw_error(env, code, std::string(code) + ": " + definition_ref + " (HRESULT " + std::to_string(static_cast<unsigned long>(result)) + ")");
  return false;
}

bool connected_task_root(napi_env env, const std::string& definition_ref, ComPointer<ITaskService>* service, ComPointer<ITaskFolder>* root) {
  const HRESULT created = CoCreateInstance(CLSID_TaskScheduler, nullptr, CLSCTX_INPROC_SERVER, IID_ITaskService, reinterpret_cast<void**>(service->out()));
  if (FAILED(created)) return task_error(env, "WINDOWS_CORE_SERVICE_UNAVAILABLE", definition_ref, created);
  VARIANT empty; VariantInit(&empty);
  const HRESULT connected = service->get()->Connect(empty, empty, empty, empty);
  if (FAILED(connected)) return task_error(env, "WINDOWS_CORE_SERVICE_UNAVAILABLE", definition_ref, connected);
  const Bstr root_name(L"\\");
  const HRESULT opened = service->get()->GetFolder(root_name.get(), root->out());
  if (FAILED(opened)) return task_error(env, "WINDOWS_CORE_SERVICE_UNAVAILABLE", definition_ref, opened);
  return true;
}

bool task_leaf(napi_env env, const std::string& definition_ref, std::wstring* output);

bool task_by_ref(napi_env env, ITaskFolder* root, const std::string& definition_ref, ComPointer<IRegisteredTask>* output, bool* exists) {
  std::wstring name;
  if (!task_leaf(env, definition_ref, &name)) return false;
  const Bstr task_name(name);
  const HRESULT result = root->GetTask(task_name.get(), output->out());
  if (result == HRESULT_FROM_WIN32(ERROR_FILE_NOT_FOUND)) { *exists = false; return true; }
  if (FAILED(result)) return task_error(env, "WINDOWS_CORE_SERVICE_QUERY_FAILED", definition_ref, result);
  *exists = true;
  return true;
}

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

bool task_leaf(napi_env env, const std::string& definition_ref, std::wstring* output) {
  std::wstring reference;
  if (!utf8_to_wide(env, definition_ref, &reference)) return false;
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
  std::wstring expected;
  if (!current_user_identity(env, &expected)) return false;
  *matches = CompareStringOrdinal(identity.data(), static_cast<int>(identity.size()),
      expected.data(), static_cast<int>(expected.size()), TRUE) == CSTR_EQUAL;
  return true;
}

bool is_current_user_task(napi_env env, const WindowsTaskDescription& task, const std::string& definition_ref) {
  if (!task.principal_current_user) {
    throw_error(env, "WINDOWS_CORE_SERVICE_FOREIGN_DEFINITION", "refusing to manage a task owned by another Windows user: " + definition_ref);
    return false;
  }
  return true;
}

bool bstr_to_utf8(napi_env env, BSTR value, std::string* output) {
  return wide_to_utf8(env, value == nullptr ? std::wstring() : std::wstring(value, SysStringLen(value)), output);
}

bool describe_task(napi_env env, const std::string& definition_ref, IRegisteredTask* task, WindowsTaskDescription* output) {
  ComPointer<ITaskDefinition> definition;
  HRESULT result = task->get_Definition(definition.out());
  if (FAILED(result)) return task_error(env, "WINDOWS_CORE_SERVICE_QUERY_FAILED", definition_ref, result);
  ComPointer<IPrincipal> principal;
  result = definition.get()->get_Principal(principal.out());
  if (FAILED(result)) return task_error(env, "WINDOWS_CORE_SERVICE_QUERY_FAILED", definition_ref, result);
  BSTR user_identity = nullptr;
  result = principal.get()->get_UserId(&user_identity);
  const bool identity_ok = SUCCEEDED(result) && user_identity != nullptr && SysStringLen(user_identity) > 0;
  if (identity_ok) output->user_identity.assign(user_identity, SysStringLen(user_identity));
  if (user_identity != nullptr) SysFreeString(user_identity);
  if (!identity_ok) {
    throw_error(env, "WINDOWS_CORE_SERVICE_FOREIGN_DEFINITION", "Task does not name a per-user Sapilume principal");
    return false;
  }
  if (!matches_current_user_identity(env, output->user_identity, &output->principal_current_user)) return false;
  TASK_LOGON_TYPE logon_type = TASK_LOGON_NONE;
  result = principal.get()->get_LogonType(&logon_type);
  if (FAILED(result)) return task_error(env, "WINDOWS_CORE_SERVICE_QUERY_FAILED", definition_ref, result);
  output->interactive_token_logon = logon_type == TASK_LOGON_INTERACTIVE_TOKEN;
  TASK_RUNLEVEL_TYPE run_level = TASK_RUNLEVEL_LUA;
  result = principal.get()->get_RunLevel(&run_level);
  if (FAILED(result)) return task_error(env, "WINDOWS_CORE_SERVICE_QUERY_FAILED", definition_ref, result);
  output->least_privilege_run_level = run_level == TASK_RUNLEVEL_LUA;
  ComPointer<IRegistrationInfo> registration;
  result = definition.get()->get_RegistrationInfo(registration.out());
  if (FAILED(result)) return task_error(env, "WINDOWS_CORE_SERVICE_QUERY_FAILED", definition_ref, result);
  BSTR metadata = nullptr;
  result = registration.get()->get_Data(&metadata);
  if (FAILED(result)) return task_error(env, "WINDOWS_CORE_SERVICE_QUERY_FAILED", definition_ref, result);
  const bool metadata_ok = bstr_to_utf8(env, metadata, &output->metadata);
  if (metadata != nullptr) SysFreeString(metadata);
  if (!metadata_ok) return false;
  ComPointer<ITaskSettings> settings;
  result = definition.get()->get_Settings(settings.out());
  if (FAILED(result)) return task_error(env, "WINDOWS_CORE_SERVICE_QUERY_FAILED", definition_ref, result);
  BSTR execution_time_limit = nullptr;
  result = settings.get()->get_ExecutionTimeLimit(&execution_time_limit);
  const bool execution_time_limit_ok = SUCCEEDED(result) && bstr_to_utf8(env, execution_time_limit, &output->execution_time_limit);
  if (execution_time_limit != nullptr) SysFreeString(execution_time_limit);
  if (!execution_time_limit_ok) return task_error(env, "WINDOWS_CORE_SERVICE_QUERY_FAILED", definition_ref, result);
  result = settings.get()->get_MultipleInstances(&output->multiple_instances);
  if (FAILED(result)) return task_error(env, "WINDOWS_CORE_SERVICE_QUERY_FAILED", definition_ref, result);
  VARIANT_BOOL boolean_value = VARIANT_FALSE;
  result = settings.get()->get_Enabled(&boolean_value);
  if (SUCCEEDED(result)) output->task_enabled = boolean_value == VARIANT_TRUE;
  if (SUCCEEDED(result)) result = settings.get()->get_AllowDemandStart(&boolean_value);
  if (SUCCEEDED(result)) output->allow_demand_start = boolean_value == VARIANT_TRUE;
  if (SUCCEEDED(result)) result = settings.get()->get_StartWhenAvailable(&boolean_value);
  if (SUCCEEDED(result)) output->start_when_available = boolean_value == VARIANT_TRUE;
  if (SUCCEEDED(result)) result = settings.get()->get_DisallowStartIfOnBatteries(&boolean_value);
  if (SUCCEEDED(result)) output->disallow_start_if_on_batteries = boolean_value == VARIANT_TRUE;
  if (SUCCEEDED(result)) result = settings.get()->get_StopIfGoingOnBatteries(&boolean_value);
  if (SUCCEEDED(result)) output->stop_if_going_on_batteries = boolean_value == VARIANT_TRUE;
  if (SUCCEEDED(result)) result = settings.get()->get_RunOnlyIfIdle(&boolean_value);
  if (SUCCEEDED(result)) output->run_only_if_idle = boolean_value == VARIANT_TRUE;
  if (SUCCEEDED(result)) result = settings.get()->get_RunOnlyIfNetworkAvailable(&boolean_value);
  if (SUCCEEDED(result)) output->run_only_if_network_available = boolean_value == VARIANT_TRUE;
  if (SUCCEEDED(result)) result = settings.get()->get_WakeToRun(&boolean_value);
  if (SUCCEEDED(result)) output->wake_to_run = boolean_value == VARIANT_TRUE;
  if (SUCCEEDED(result)) result = settings.get()->get_AllowHardTerminate(&boolean_value);
  if (SUCCEEDED(result)) output->allow_hard_terminate = boolean_value == VARIANT_TRUE;
  if (SUCCEEDED(result)) result = settings.get()->get_Hidden(&boolean_value);
  if (SUCCEEDED(result)) output->task_hidden = boolean_value == VARIANT_TRUE;
  if (FAILED(result)) return task_error(env, "WINDOWS_CORE_SERVICE_QUERY_FAILED", definition_ref, result);
  ComPointer<ITriggerCollection> triggers;
  result = definition.get()->get_Triggers(triggers.out());
  LONG trigger_count = 0;
  if (SUCCEEDED(result)) result = triggers.get()->get_Count(&trigger_count);
  if (FAILED(result)) return task_error(env, "WINDOWS_CORE_SERVICE_QUERY_FAILED", definition_ref, result);
  if (trigger_count == 1) {
    VARIANT trigger_index; VariantInit(&trigger_index); trigger_index.vt = VT_I4; trigger_index.lVal = 1;
    ComPointer<ITrigger> trigger;
    result = triggers.get()->get_Item(trigger_index, trigger.out());
    ComPointer<ILogonTrigger> logon_trigger;
    if (SUCCEEDED(result)) result = trigger.get()->QueryInterface(IID_ILogonTrigger, reinterpret_cast<void**>(logon_trigger.out()));
    if (SUCCEEDED(result)) {
      BSTR trigger_user = nullptr;
      result = logon_trigger.get()->get_UserId(&trigger_user);
      std::wstring trigger_identity;
      const bool trigger_identity_present = SUCCEEDED(result) && trigger_user != nullptr && SysStringLen(trigger_user) > 0;
      if (trigger_identity_present) trigger_identity.assign(trigger_user, SysStringLen(trigger_user));
      if (trigger_user != nullptr) SysFreeString(trigger_user);
      bool trigger_current_user = false;
      if (trigger_identity_present && !matches_current_user_identity(env, trigger_identity, &trigger_current_user)) return false;
      VARIANT_BOOL trigger_enabled = VARIANT_FALSE;
      if (SUCCEEDED(result)) result = trigger.get()->get_Enabled(&trigger_enabled);
      if (SUCCEEDED(result)) output->single_current_user_logon_trigger = trigger_identity_present &&
          trigger_current_user && trigger_enabled == VARIANT_TRUE;
      BSTR trigger_delay = nullptr;
      if (SUCCEEDED(result)) result = logon_trigger.get()->get_Delay(&trigger_delay);
      std::string trigger_delay_text;
      const bool trigger_delay_ok = SUCCEEDED(result) && bstr_to_utf8(env, trigger_delay, &trigger_delay_text);
      if (trigger_delay != nullptr) SysFreeString(trigger_delay);
      if (!trigger_delay_ok) return false;
      output->zero_delay_logon_trigger = trigger_delay_text.empty() || trigger_delay_text == "PT0S";
      BSTR trigger_limit = nullptr;
      result = trigger.get()->get_ExecutionTimeLimit(&trigger_limit);
      std::string trigger_limit_text;
      const bool trigger_limit_ok = SUCCEEDED(result) && bstr_to_utf8(env, trigger_limit, &trigger_limit_text);
      if (trigger_limit != nullptr) SysFreeString(trigger_limit);
      if (!trigger_limit_ok) return false;
      output->unbounded_logon_trigger = trigger_limit_text == "PT0S";
      BSTR start_boundary = nullptr; BSTR end_boundary = nullptr;
      result = trigger.get()->get_StartBoundary(&start_boundary);
      std::string start_boundary_text;
      const bool start_boundary_ok = SUCCEEDED(result) && bstr_to_utf8(env, start_boundary, &start_boundary_text);
      if (start_boundary != nullptr) SysFreeString(start_boundary);
      if (!start_boundary_ok) return false;
      output->no_logon_trigger_start_boundary = start_boundary_text.empty();
      result = trigger.get()->get_EndBoundary(&end_boundary);
      std::string end_boundary_text;
      const bool end_boundary_ok = SUCCEEDED(result) && bstr_to_utf8(env, end_boundary, &end_boundary_text);
      if (end_boundary != nullptr) SysFreeString(end_boundary);
      if (!end_boundary_ok) return false;
      output->no_logon_trigger_end_boundary = end_boundary_text.empty();
      ComPointer<IRepetitionPattern> repetition;
      result = trigger.get()->get_Repetition(repetition.out());
      if (SUCCEEDED(result) && repetition.get() != nullptr) {
        BSTR interval = nullptr; BSTR duration = nullptr; VARIANT_BOOL stop_at_duration_end = VARIANT_FALSE;
        result = repetition.get()->get_Interval(&interval);
        std::string interval_text;
        const bool interval_ok = SUCCEEDED(result) && bstr_to_utf8(env, interval, &interval_text);
        if (interval != nullptr) SysFreeString(interval);
        if (!interval_ok) return false;
        result = repetition.get()->get_Duration(&duration);
        std::string duration_text;
        const bool duration_ok = SUCCEEDED(result) && bstr_to_utf8(env, duration, &duration_text);
        if (duration != nullptr) SysFreeString(duration);
        if (!duration_ok) return false;
        result = repetition.get()->get_StopAtDurationEnd(&stop_at_duration_end);
        if (SUCCEEDED(result)) output->no_logon_trigger_repetition = interval_text.empty() &&
            duration_text.empty() && stop_at_duration_end == VARIANT_FALSE;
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
  if (FAILED(result)) return task_error(env, "WINDOWS_CORE_SERVICE_QUERY_FAILED", definition_ref, result);
  LONG count = 0;
  result = actions.get()->get_Count(&count);
  if (FAILED(result) || count != 1) {
    throw_error(env, "WINDOWS_CORE_SERVICE_FOREIGN_DEFINITION", "Task does not have exactly one Sapilume action");
    return false;
  }
  VARIANT index; VariantInit(&index); index.vt = VT_I4; index.lVal = 1;
  ComPointer<IAction> action;
  result = actions.get()->get_Item(index, action.out());
  if (FAILED(result)) return task_error(env, "WINDOWS_CORE_SERVICE_QUERY_FAILED", definition_ref, result);
  ComPointer<IExecAction> executable;
  result = action.get()->QueryInterface(IID_IExecAction, reinterpret_cast<void**>(executable.out()));
  if (FAILED(result)) {
    throw_error(env, "WINDOWS_CORE_SERVICE_FOREIGN_DEFINITION", "Task action is not an executable action");
    return false;
  }
  BSTR program = nullptr; BSTR arguments = nullptr; BSTR directory = nullptr;
  result = executable.get()->get_Path(&program);
  if (SUCCEEDED(result)) result = executable.get()->get_Arguments(&arguments);
  if (SUCCEEDED(result)) result = executable.get()->get_WorkingDirectory(&directory);
  const bool values_ok = SUCCEEDED(result) && bstr_to_utf8(env, program, &output->program) &&
      bstr_to_utf8(env, arguments, &output->arguments) && bstr_to_utf8(env, directory, &output->working_directory);
  if (program != nullptr) SysFreeString(program);
  if (arguments != nullptr) SysFreeString(arguments);
  if (directory != nullptr) SysFreeString(directory);
  if (!values_ok) return task_error(env, "WINDOWS_CORE_SERVICE_QUERY_FAILED", definition_ref, result);
  TASK_STATE state = TASK_STATE_UNKNOWN;
  result = task->get_State(&state);
  if (FAILED(result) || state != TASK_STATE_RUNNING) return true;
  ComPointer<IRunningTaskCollection> running;
  result = task->GetInstances(0, running.out());
  if (FAILED(result)) return task_error(env, "WINDOWS_CORE_SERVICE_QUERY_FAILED", definition_ref, result);
  LONG running_count = 0;
  result = running.get()->get_Count(&running_count);
  if (FAILED(result) || running_count == 0) return true;
  VARIANT running_index; VariantInit(&running_index); running_index.vt = VT_I4; running_index.lVal = 1;
  ComPointer<IRunningTask> instance;
  result = running.get()->get_Item(running_index, instance.out());
  if (FAILED(result)) return task_error(env, "WINDOWS_CORE_SERVICE_QUERY_FAILED", definition_ref, result);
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
      !actual.stop_if_going_on_batteries && !actual.run_only_if_idle &&
      !actual.run_only_if_network_available && !actual.wake_to_run && actual.allow_hard_terminate &&
      !actual.task_hidden && actual.single_current_user_logon_trigger &&
      actual.zero_delay_logon_trigger && actual.unbounded_logon_trigger &&
      actual.no_logon_trigger_start_boundary && actual.no_logon_trigger_end_boundary &&
      actual.no_logon_trigger_repetition;
}

bool native_task_arguments(napi_env env, napi_callback_info info, size_t expected, std::vector<std::string>* values) {
  napi_value args[9]; size_t count = expected;
  napi_get_cb_info(env, info, &count, args, nullptr, nullptr);
  if (count != expected) { throw_error(env, "WINDOWS_CORE_SERVICE_INVALID", "invalid Windows Core service arguments"); return false; }
  values->clear(); values->reserve(expected);
  for (size_t index = 0; index < expected; ++index) {
    std::string value;
    if (!string_argument(env, args[index], &value)) return false;
    values->push_back(std::move(value));
  }
  return true;
}

bool credential_target(napi_env env, const std::string& value, std::wstring* output) {
  if (value.empty() || value.find('\0') != std::string::npos) {
    throw_error(env, "WINDOWS_CREDENTIAL_INVALID", "credential target must be a non-empty deterministic name");
    return false;
  }
  if (!utf8_to_wide(env, value, output)) return false;
  if (output->size() > CRED_MAX_GENERIC_TARGET_NAME_LENGTH) {
    throw_error(env, "WINDOWS_CREDENTIAL_INVALID", "credential target exceeds Credential Manager's Generic Credential limit");
    return false;
  }
  return true;
}

constexpr wchar_t kCredentialMutationMutex[] = L"Local\\Sapilume.CredentialManager.Mutation";
constexpr wchar_t kCoreTaskMutationMutex[] = L"Local\\Sapilume.CoreTask.Mutation";

napi_value windows_read_credential(napi_env env, napi_callback_info info) {
  std::vector<std::string> values;
  if (!native_task_arguments(env, info, 1, &values)) return nullptr;
  std::wstring target;
  if (!credential_target(env, values[0], &target)) return nullptr;
  PCREDENTIALW credential = nullptr;
  if (!CredReadW(target.c_str(), CRED_TYPE_GENERIC, 0, &credential)) {
    if (GetLastError() == ERROR_NOT_FOUND) { napi_value result; napi_get_null(env, &result); return result; }
    throw_windows_error(env, "WINDOWS_CREDENTIAL_READ_FAILED", values[0], GetLastError()); return nullptr;
  }
  if (credential->CredentialBlob == nullptr || credential->CredentialBlobSize == 0) {
    CredFree(credential);
    throw_error(env, "WINDOWS_CREDENTIAL_INVALID", "credential secret must not be empty");
    return nullptr;
  }
  std::string secret(reinterpret_cast<const char*>(credential->CredentialBlob), credential->CredentialBlobSize);
  CredFree(credential);
  std::wstring verified;
  if (!utf8_to_wide(env, secret, &verified)) return nullptr;
  napi_value result; napi_create_string_utf8(env, secret.data(), secret.size(), &result); return result;
}

napi_value windows_create_credential(napi_env env, napi_callback_info info) {
  std::vector<std::string> values;
  if (!native_task_arguments(env, info, 2, &values)) return nullptr;
  if (values[1].empty()) {
    throw_error(env, "WINDOWS_CREDENTIAL_INVALID", "credential secret must not be empty"); return nullptr;
  }
  if (values[1].size() > CRED_MAX_CREDENTIAL_BLOB_SIZE) {
    throw_error(env, "WINDOWS_CREDENTIAL_INVALID", "credential secret exceeds Credential Manager's Generic Credential limit"); return nullptr;
  }
  std::wstring target;
  if (!credential_target(env, values[0], &target)) return nullptr;
  WindowsMutexLock lock;
  if (!lock.acquire(env, kCredentialMutationMutex, "WINDOWS_CREDENTIAL_LOCK_FAILED", "credential mutation lock")) return nullptr;
  PCREDENTIALW existing = nullptr;
  if (CredReadW(target.c_str(), CRED_TYPE_GENERIC, 0, &existing)) {
    CredFree(existing);
    throw_error(env, "SECURE_CREDENTIAL_ALREADY_EXISTS", "SECURE_CREDENTIAL_ALREADY_EXISTS"); return nullptr;
  }
  const DWORD read_error = GetLastError();
  if (read_error != ERROR_NOT_FOUND) { throw_windows_error(env, "WINDOWS_CREDENTIAL_READ_FAILED", values[0], read_error); return nullptr; }
  CREDENTIALW credential {};
  credential.Type = CRED_TYPE_GENERIC;
  credential.TargetName = const_cast<LPWSTR>(target.c_str());
  credential.CredentialBlobSize = static_cast<DWORD>(values[1].size());
  credential.CredentialBlob = reinterpret_cast<LPBYTE>(values[1].data());
  credential.Persist = CRED_PERSIST_LOCAL_MACHINE;
  if (!CredWriteW(&credential, 0)) { throw_windows_error(env, "WINDOWS_CREDENTIAL_CREATE_FAILED", values[0], GetLastError()); return nullptr; }
  PCREDENTIALW round_trip = nullptr;
  if (!CredReadW(target.c_str(), CRED_TYPE_GENERIC, 0, &round_trip)) {
    const DWORD read_back_error = GetLastError();
    CredDeleteW(target.c_str(), CRED_TYPE_GENERIC, 0);
    throw_windows_error(env, "SECURE_CREDENTIAL_VERIFICATION_FAILED", values[0], read_back_error);
    return nullptr;
  }
  const bool same = round_trip->CredentialBlobSize == values[1].size() &&
      round_trip->CredentialBlob != nullptr &&
      std::memcmp(round_trip->CredentialBlob, values[1].data(), values[1].size()) == 0;
  CredFree(round_trip);
  if (!same) {
    CredDeleteW(target.c_str(), CRED_TYPE_GENERIC, 0);
    throw_error(env, "SECURE_CREDENTIAL_VERIFICATION_FAILED", "credential round-trip verification failed after create");
    return nullptr;
  }
  napi_value result; napi_get_undefined(env, &result); return result;
}

napi_value windows_delete_credential(napi_env env, napi_callback_info info) {
  std::vector<std::string> values;
  if (!native_task_arguments(env, info, 1, &values)) return nullptr;
  std::wstring target;
  if (!credential_target(env, values[0], &target)) return nullptr;
  WindowsMutexLock lock;
  if (!lock.acquire(env, kCredentialMutationMutex, "WINDOWS_CREDENTIAL_LOCK_FAILED", "credential mutation lock")) return nullptr;
  if (!CredDeleteW(target.c_str(), CRED_TYPE_GENERIC, 0) && GetLastError() != ERROR_NOT_FOUND) {
    throw_windows_error(env, "WINDOWS_CREDENTIAL_DELETE_FAILED", values[0], GetLastError()); return nullptr;
  }
  napi_value result; napi_get_undefined(env, &result); return result;
}

napi_value windows_describe_core_task(napi_env env, napi_callback_info info) {
  std::vector<std::string> values;
  if (!native_task_arguments(env, info, 1, &values)) return nullptr;
  ComApartment apartment;
  if (FAILED(apartment.result()) && apartment.result() != RPC_E_CHANGED_MODE) {
    return task_error(env, "WINDOWS_CORE_SERVICE_UNAVAILABLE", values[0], apartment.result()), nullptr;
  }
  ComPointer<ITaskService> service; ComPointer<ITaskFolder> root;
  if (!connected_task_root(env, values[0], &service, &root)) return nullptr;
  ComPointer<IRegisteredTask> task; bool exists = false;
  if (!task_by_ref(env, root.get(), values[0], &task, &exists)) return nullptr;
  if (!exists) { napi_value result; napi_get_null(env, &result); return result; }
  WindowsTaskDescription description;
  if (!describe_task(env, values[0], task.get(), &description)) return nullptr;
  napi_value result; napi_create_object(env, &result); napi_value value;
  napi_create_string_utf8(env, description.program.data(), description.program.size(), &value); napi_set_named_property(env, result, "program", value);
  napi_create_string_utf8(env, description.arguments.data(), description.arguments.size(), &value); napi_set_named_property(env, result, "arguments", value);
  napi_create_string_utf8(env, description.working_directory.data(), description.working_directory.size(), &value); napi_set_named_property(env, result, "workingDirectory", value);
  napi_create_string_utf8(env, description.metadata.data(), description.metadata.size(), &value); napi_set_named_property(env, result, "metadata", value);
  napi_create_string_utf8(env, description.execution_time_limit.data(), description.execution_time_limit.size(), &value); napi_set_named_property(env, result, "executionTimeLimit", value);
  napi_create_int32(env, static_cast<int32_t>(description.multiple_instances), &value); napi_set_named_property(env, result, "multipleInstances", value);
  napi_get_boolean(env, description.principal_current_user, &value); napi_set_named_property(env, result, "principalCurrentUser", value);
  napi_get_boolean(env, description.interactive_token_logon, &value); napi_set_named_property(env, result, "interactiveTokenLogon", value);
  napi_get_boolean(env, description.least_privilege_run_level, &value); napi_set_named_property(env, result, "leastPrivilegeRunLevel", value);
  napi_get_boolean(env, description.task_enabled, &value); napi_set_named_property(env, result, "taskEnabled", value);
  napi_get_boolean(env, description.allow_demand_start, &value); napi_set_named_property(env, result, "allowDemandStart", value);
  napi_get_boolean(env, description.start_when_available, &value); napi_set_named_property(env, result, "startWhenAvailable", value);
  napi_get_boolean(env, description.disallow_start_if_on_batteries, &value); napi_set_named_property(env, result, "disallowStartIfOnBatteries", value);
  napi_get_boolean(env, description.stop_if_going_on_batteries, &value); napi_set_named_property(env, result, "stopIfGoingOnBatteries", value);
  napi_get_boolean(env, description.run_only_if_idle, &value); napi_set_named_property(env, result, "runOnlyIfIdle", value);
  napi_get_boolean(env, description.run_only_if_network_available, &value); napi_set_named_property(env, result, "runOnlyIfNetworkAvailable", value);
  napi_get_boolean(env, description.wake_to_run, &value); napi_set_named_property(env, result, "wakeToRun", value);
  napi_get_boolean(env, description.allow_hard_terminate, &value); napi_set_named_property(env, result, "allowHardTerminate", value);
  napi_get_boolean(env, description.task_hidden, &value); napi_set_named_property(env, result, "taskHidden", value);
  napi_get_boolean(env, description.single_current_user_logon_trigger, &value); napi_set_named_property(env, result, "singleCurrentUserLogonTrigger", value);
  napi_get_boolean(env, description.zero_delay_logon_trigger, &value); napi_set_named_property(env, result, "zeroDelayLogonTrigger", value);
  napi_get_boolean(env, description.unbounded_logon_trigger, &value); napi_set_named_property(env, result, "unboundedLogonTrigger", value);
  napi_get_boolean(env, description.no_logon_trigger_start_boundary, &value); napi_set_named_property(env, result, "noLogonTriggerStartBoundary", value);
  napi_get_boolean(env, description.no_logon_trigger_end_boundary, &value); napi_set_named_property(env, result, "noLogonTriggerEndBoundary", value);
  napi_get_boolean(env, description.no_logon_trigger_repetition, &value); napi_set_named_property(env, result, "noLogonTriggerRepetition", value);
  if (description.pid == 0) napi_get_null(env, &value); else napi_create_uint32(env, description.pid, &value);
  napi_set_named_property(env, result, "pid", value);
  return result;
}

bool populate_task_definition(napi_env env, const std::vector<std::string>& values, ITaskService* service, const std::string& ref) {
  ComPointer<ITaskDefinition> definition;
  HRESULT result = service->NewTask(0, definition.out());
  if (FAILED(result)) return task_error(env, "WINDOWS_CORE_SERVICE_INSTALL_FAILED", ref, result);
  ComPointer<IRegistrationInfo> registration;
  result = definition.get()->get_RegistrationInfo(registration.out());
  if (FAILED(result)) return task_error(env, "WINDOWS_CORE_SERVICE_INSTALL_FAILED", ref, result);
  std::wstring metadata;
  if (!utf8_to_wide(env, values[4], &metadata)) return false;
  const Bstr metadata_bstr(metadata);
  result = registration.get()->put_Data(metadata_bstr.get());
  if (FAILED(result)) return task_error(env, "WINDOWS_CORE_SERVICE_INSTALL_FAILED", ref, result);
  std::wstring user_identity;
  if (!current_user_identity(env, &user_identity)) return false;
  const Bstr user_identity_bstr(user_identity);
  ComPointer<IPrincipal> principal;
  result = definition.get()->get_Principal(principal.out());
  if (SUCCEEDED(result)) result = principal.get()->put_UserId(user_identity_bstr.get());
  if (SUCCEEDED(result)) result = principal.get()->put_LogonType(TASK_LOGON_INTERACTIVE_TOKEN);
  if (SUCCEEDED(result)) result = principal.get()->put_RunLevel(TASK_RUNLEVEL_LUA);
  if (FAILED(result)) return task_error(env, "WINDOWS_CORE_SERVICE_INSTALL_FAILED", ref, result);
  ComPointer<ITaskSettings> settings;
  result = definition.get()->get_Settings(settings.out());
  if (SUCCEEDED(result)) result = settings.get()->put_Enabled(VARIANT_TRUE);
  if (SUCCEEDED(result)) result = settings.get()->put_AllowDemandStart(VARIANT_TRUE);
  if (SUCCEEDED(result)) result = settings.get()->put_StartWhenAvailable(VARIANT_TRUE);
  if (SUCCEEDED(result)) result = settings.get()->put_DisallowStartIfOnBatteries(VARIANT_FALSE);
  if (SUCCEEDED(result)) result = settings.get()->put_StopIfGoingOnBatteries(VARIANT_FALSE);
  if (SUCCEEDED(result)) result = settings.get()->put_RunOnlyIfIdle(VARIANT_FALSE);
  if (SUCCEEDED(result)) result = settings.get()->put_RunOnlyIfNetworkAvailable(VARIANT_FALSE);
  if (SUCCEEDED(result)) result = settings.get()->put_WakeToRun(VARIANT_FALSE);
  if (SUCCEEDED(result)) result = settings.get()->put_AllowHardTerminate(VARIANT_TRUE);
  if (SUCCEEDED(result)) result = settings.get()->put_Hidden(VARIANT_FALSE);
  if (SUCCEEDED(result)) result = settings.get()->put_MultipleInstances(TASK_INSTANCES_IGNORE_NEW);
  const Bstr execution_time_limit(L"PT0S");
  if (SUCCEEDED(result)) result = settings.get()->put_ExecutionTimeLimit(execution_time_limit.get());
  if (FAILED(result)) return task_error(env, "WINDOWS_CORE_SERVICE_INSTALL_FAILED", ref, result);
  ComPointer<ITriggerCollection> triggers;
  result = definition.get()->get_Triggers(triggers.out());
  ComPointer<ITrigger> trigger;
  if (SUCCEEDED(result)) result = triggers.get()->Create(TASK_TRIGGER_LOGON, trigger.out());
  ComPointer<ILogonTrigger> logon_trigger;
  if (SUCCEEDED(result)) result = trigger.get()->QueryInterface(IID_ILogonTrigger, reinterpret_cast<void**>(logon_trigger.out()));
  if (SUCCEEDED(result)) result = logon_trigger.get()->put_UserId(user_identity_bstr.get());
  if (SUCCEEDED(result)) result = trigger.get()->put_Enabled(VARIANT_TRUE);
  const Bstr trigger_time_limit(L"PT0S");
  if (SUCCEEDED(result)) result = trigger.get()->put_ExecutionTimeLimit(trigger_time_limit.get());
  const Bstr trigger_delay(L"PT0S");
  if (SUCCEEDED(result)) result = logon_trigger.get()->put_Delay(trigger_delay.get());
  if (FAILED(result)) return task_error(env, "WINDOWS_CORE_SERVICE_INSTALL_FAILED", ref, result);
  ComPointer<IActionCollection> actions;
  result = definition.get()->get_Actions(actions.out());
  ComPointer<IAction> action;
  if (SUCCEEDED(result)) result = actions.get()->Create(TASK_ACTION_EXEC, action.out());
  ComPointer<IExecAction> executable;
  if (SUCCEEDED(result)) result = action.get()->QueryInterface(IID_IExecAction, reinterpret_cast<void**>(executable.out()));
  std::wstring program; std::wstring arguments; std::wstring working_directory;
  if (SUCCEEDED(result) && (!utf8_to_wide(env, values[1], &program) || !utf8_to_wide(env, values[2], &arguments) || !utf8_to_wide(env, values[3], &working_directory))) return false;
  const Bstr program_bstr(program); const Bstr arguments_bstr(arguments); const Bstr directory_bstr(working_directory);
  if (SUCCEEDED(result)) result = executable.get()->put_Path(program_bstr.get());
  if (SUCCEEDED(result)) result = executable.get()->put_Arguments(arguments_bstr.get());
  if (SUCCEEDED(result)) result = executable.get()->put_WorkingDirectory(directory_bstr.get());
  if (FAILED(result)) return task_error(env, "WINDOWS_CORE_SERVICE_INSTALL_FAILED", ref, result);
  ComPointer<ITaskFolder> root;
  const Bstr root_name(L"\\");
  result = service->GetFolder(root_name.get(), root.out());
  if (FAILED(result)) return task_error(env, "WINDOWS_CORE_SERVICE_INSTALL_FAILED", ref, result);
  std::wstring task_name;
  if (!task_leaf(env, values[0], &task_name)) return false;
  const Bstr task_bstr(task_name);
  VARIANT user; VariantInit(&user); user.vt = VT_BSTR; user.bstrVal = user_identity_bstr.get();
  VARIANT empty; VariantInit(&empty);
  ComPointer<IRegisteredTask> registered;
  const LONG creation_flags = values.size() == 5 ? TASK_CREATE : TASK_CREATE_OR_UPDATE;
  result = root.get()->RegisterTaskDefinition(task_bstr.get(), definition.get(), creation_flags,
      user, empty, TASK_LOGON_INTERACTIVE_TOKEN, empty, registered.out());
  return SUCCEEDED(result) || task_error(env, "WINDOWS_CORE_SERVICE_INSTALL_FAILED", ref, result);
}

napi_value windows_install_core_task(napi_env env, napi_callback_info info) {
  std::vector<std::string> values;
  if (!native_task_arguments(env, info, 5, &values)) return nullptr;
  ComApartment apartment;
  if (FAILED(apartment.result()) && apartment.result() != RPC_E_CHANGED_MODE) {
    return task_error(env, "WINDOWS_CORE_SERVICE_UNAVAILABLE", values[0], apartment.result()), nullptr;
  }
  ComPointer<ITaskService> service; ComPointer<ITaskFolder> root;
  if (!connected_task_root(env, values[0], &service, &root)) return nullptr;
  WindowsMutexLock lock;
  if (!lock.acquire(env, kCoreTaskMutationMutex, "WINDOWS_CORE_SERVICE_LOCK_FAILED", "Core task mutation lock")) return nullptr;
  ComPointer<IRegisteredTask> existing; bool exists = false;
  if (!task_by_ref(env, root.get(), values[0], &existing, &exists)) return nullptr;
  if (exists) {
    throw_error(env, "WINDOWS_CORE_SERVICE_ALREADY_EXISTS", "refusing to overwrite an existing same-name task");
    return nullptr;
  }
  if (!populate_task_definition(env, values, service.get(), values[0])) return nullptr;
  napi_value result; napi_get_undefined(env, &result); return result;
}

napi_value windows_replace_core_task_if_exact(napi_env env, napi_callback_info info) {
  std::vector<std::string> values;
  if (!native_task_arguments(env, info, 9, &values)) return nullptr;
  ComApartment apartment;
  if (FAILED(apartment.result()) && apartment.result() != RPC_E_CHANGED_MODE) {
    return task_error(env, "WINDOWS_CORE_SERVICE_UNAVAILABLE", values[0], apartment.result()), nullptr;
  }
  ComPointer<ITaskService> service; ComPointer<ITaskFolder> root;
  if (!connected_task_root(env, values[0], &service, &root)) return nullptr;
  WindowsMutexLock lock;
  if (!lock.acquire(env, kCoreTaskMutationMutex, "WINDOWS_CORE_SERVICE_LOCK_FAILED", "Core task mutation lock")) return nullptr;
  ComPointer<IRegisteredTask> existing; bool exists = false;
  if (!task_by_ref(env, root.get(), values[0], &existing, &exists)) return nullptr;
  if (!exists) {
    throw_error(env, "WINDOWS_CORE_SERVICE_CHANGED_DURING_REPAIR", "Core task disappeared during repair");
    return nullptr;
  }
  WindowsTaskDescription actual;
  if (!describe_task(env, values[0], existing.get(), &actual) || !is_current_user_task(env, actual, values[0])) return nullptr;
  if (actual.program != values[1] || actual.arguments != values[2] ||
      actual.working_directory != values[3] || actual.metadata != values[4]) {
    throw_error(env, "WINDOWS_CORE_SERVICE_CHANGED_DURING_REPAIR", "Core task changed during compare-and-replace repair");
    return nullptr;
  }
  std::vector<std::string> replacement { values[0], values[5], values[6], values[7], values[8], "replace" };
  if (!populate_task_definition(env, replacement, service.get(), values[0])) return nullptr;
  napi_value result; napi_get_undefined(env, &result); return result;
}

napi_value windows_run_core_task(napi_env env, napi_callback_info info) {
  std::vector<std::string> values;
  if (!native_task_arguments(env, info, 5, &values)) return nullptr;
  ComApartment apartment;
  if (FAILED(apartment.result()) && apartment.result() != RPC_E_CHANGED_MODE) {
    return task_error(env, "WINDOWS_CORE_SERVICE_UNAVAILABLE", values[0], apartment.result()), nullptr;
  }
  ComPointer<ITaskService> service; ComPointer<ITaskFolder> root;
  if (!connected_task_root(env, values[0], &service, &root)) return nullptr;
  WindowsMutexLock lock;
  if (!lock.acquire(env, kCoreTaskMutationMutex, "WINDOWS_CORE_SERVICE_LOCK_FAILED", "Core task mutation lock")) return nullptr;
  ComPointer<IRegisteredTask> task; bool exists = false;
  if (!task_by_ref(env, root.get(), values[0], &task, &exists)) return nullptr;
  if (!exists) { throw_error(env, "WINDOWS_CORE_SERVICE_MISSING", "Sapilume Core task is not registered"); return nullptr; }
  WindowsTaskDescription actual;
  if (!describe_task(env, values[0], task.get(), &actual) || !is_current_user_task(env, actual, values[0])) return nullptr;
  if (!exact_task(actual, values[1], values[2], values[3], values[4])) {
    throw_error(env, "WINDOWS_CORE_SERVICE_FOREIGN_DEFINITION", "refusing to start a changed or foreign task"); return nullptr;
  }
  VARIANT empty; VariantInit(&empty); ComPointer<IRunningTask> running;
  const HRESULT result = task.get()->Run(empty, running.out());
  if (FAILED(result)) return task_error(env, "WINDOWS_CORE_SERVICE_START_FAILED", values[0], result), nullptr;
  napi_value value; napi_get_undefined(env, &value); return value;
}

napi_value windows_stop_core_task(napi_env env, napi_callback_info info) {
  std::vector<std::string> values;
  if (!native_task_arguments(env, info, 5, &values)) return nullptr;
  ComApartment apartment;
  if (FAILED(apartment.result()) && apartment.result() != RPC_E_CHANGED_MODE) {
    return task_error(env, "WINDOWS_CORE_SERVICE_UNAVAILABLE", values[0], apartment.result()), nullptr;
  }
  ComPointer<ITaskService> service; ComPointer<ITaskFolder> root;
  if (!connected_task_root(env, values[0], &service, &root)) return nullptr;
  WindowsMutexLock lock;
  if (!lock.acquire(env, kCoreTaskMutationMutex, "WINDOWS_CORE_SERVICE_LOCK_FAILED", "Core task mutation lock")) return nullptr;
  ComPointer<IRegisteredTask> task; bool exists = false;
  if (!task_by_ref(env, root.get(), values[0], &task, &exists)) return nullptr;
  if (!exists) { napi_value value; napi_get_undefined(env, &value); return value; }
  WindowsTaskDescription actual;
  if (!describe_task(env, values[0], task.get(), &actual) || !is_current_user_task(env, actual, values[0])) return nullptr;
  if (!exact_task(actual, values[1], values[2], values[3], values[4])) {
    throw_error(env, "WINDOWS_CORE_SERVICE_FOREIGN_DEFINITION", "refusing to stop a changed or foreign task"); return nullptr;
  }
  const HRESULT result = task.get()->Stop(0);
  if (FAILED(result)) return task_error(env, "WINDOWS_CORE_SERVICE_STOP_FAILED", values[0], result), nullptr;
  napi_value value; napi_get_undefined(env, &value); return value;
}

napi_value windows_remove_core_task_if_exact(napi_env env, napi_callback_info info) {
  std::vector<std::string> values;
  if (!native_task_arguments(env, info, 5, &values)) return nullptr;
  ComApartment apartment;
  if (FAILED(apartment.result()) && apartment.result() != RPC_E_CHANGED_MODE) {
    return task_error(env, "WINDOWS_CORE_SERVICE_UNAVAILABLE", values[0], apartment.result()), nullptr;
  }
  ComPointer<ITaskService> service; ComPointer<ITaskFolder> root;
  if (!connected_task_root(env, values[0], &service, &root)) return nullptr;
  WindowsMutexLock lock;
  if (!lock.acquire(env, kCoreTaskMutationMutex, "WINDOWS_CORE_SERVICE_LOCK_FAILED", "Core task mutation lock")) return nullptr;
  ComPointer<IRegisteredTask> task; bool exists = false;
  if (!task_by_ref(env, root.get(), values[0], &task, &exists)) return nullptr;
  if (!exists) { napi_value value; napi_get_undefined(env, &value); return value; }
  WindowsTaskDescription actual;
  if (!describe_task(env, values[0], task.get(), &actual)) return nullptr;
  if (!is_current_user_task(env, actual, values[0])) return nullptr;
  if (!exact_task(actual, values[1], values[2], values[3], values[4])) {
    throw_error(env, "WINDOWS_CORE_SERVICE_FOREIGN_DEFINITION", "refusing to remove a changed or foreign task"); return nullptr;
  }
  std::wstring task_name;
  if (!task_leaf(env, values[0], &task_name)) return nullptr;
  const Bstr task_bstr(task_name);
  const HRESULT result = root.get()->DeleteTask(task_bstr.get(), 0);
  if (FAILED(result)) return task_error(env, "WINDOWS_CORE_SERVICE_DELETE_FAILED", values[0], result), nullptr;
  napi_value value; napi_get_undefined(env, &value); return value;
}

#endif

napi_value init(napi_env env, napi_value exports) {
  napi_property_descriptor properties[] = {
#ifndef _WIN32
    {"assertDirectory", nullptr, assert_directory, nullptr, nullptr, nullptr, napi_default, nullptr},
    {"ensureDirectory", nullptr, ensure_directory, nullptr, nullptr, nullptr, napi_default, nullptr},
    {"readFile", nullptr, read_file, nullptr, nullptr, nullptr, napi_default, nullptr},
    {"appendBoundedFile", nullptr, append_bounded_file, nullptr, nullptr, nullptr, napi_default, nullptr},
    {"replaceFile", nullptr, replace_file, nullptr, nullptr, nullptr, napi_default, nullptr},
    {"createFileIfMissingOrExact", nullptr, create_file_if_missing_or_exact, nullptr, nullptr, nullptr, napi_default, nullptr},
    {"removeFileIfExact", nullptr, remove_file_if_exact, nullptr, nullptr, nullptr, napi_default, nullptr},
    {"describeDirectory", nullptr, describe_directory, nullptr, nullptr, nullptr, napi_default, nullptr},
    {"describePublishDirectory", nullptr, describe_publish_directory, nullptr, nullptr, nullptr, napi_default, nullptr},
    {"ensureOwnerOnlyDirectory", nullptr, ensure_owner_only_directory, nullptr, nullptr, nullptr, napi_default, nullptr},
    {"createOwnerOnlyDirectory", nullptr, create_owner_only_directory, nullptr, nullptr, nullptr, napi_default, nullptr},
    {"publishOwnerOnlyDirectory", nullptr, publish_owner_only_directory, nullptr, nullptr, nullptr, napi_default, nullptr},
    {"ensureOwnerOnlyScratchDirectory", nullptr, ensure_owner_only_scratch_directory, nullptr, nullptr, nullptr, napi_default, nullptr},
    {"createOwnerOnlyScratchDirectory", nullptr, create_owner_only_scratch_directory, nullptr, nullptr, nullptr, napi_default, nullptr},
    {"describeOwnerOnlyScratchDirectory", nullptr, describe_owner_only_scratch_directory, nullptr, nullptr, nullptr, napi_default, nullptr},
    {"describeOwnerOnlyRegularFile", nullptr, describe_owner_only_regular_file, nullptr, nullptr, nullptr, napi_default, nullptr},
    {"createOwnerOnlyRegularFile", nullptr, create_owner_only_regular_file, nullptr, nullptr, nullptr, napi_default, nullptr},
    {"createOwnerOnlyScratchRegularFile", nullptr, create_owner_only_scratch_regular_file, nullptr, nullptr, nullptr, napi_default, nullptr},
    {"stabilizeOwnerOnlyScratchRegularFile", nullptr, stabilize_owner_only_scratch_regular_file, nullptr, nullptr, nullptr, napi_default, nullptr},
    {"openOwnerOnlyRegularFile", nullptr, open_owner_only_regular_file, nullptr, nullptr, nullptr, napi_default, nullptr},
    {"removeOwnerOnlyRegularFile", nullptr, remove_owner_only_regular_file, nullptr, nullptr, nullptr, napi_default, nullptr},
    {"removeOwnerOnlyArtifactRegularFile", nullptr, remove_owner_only_artifact_regular_file, nullptr, nullptr, nullptr, napi_default, nullptr},
    {"ownerOnlyLeafIsAbsent", nullptr, leaf_is_absent, nullptr, nullptr, nullptr, napi_default, nullptr},
    {"publishOwnerOnlyRegularFile", nullptr, publish_owner_only_regular_file, nullptr, nullptr, nullptr, napi_default, nullptr},
    {"availableBytes", nullptr, available_bytes, nullptr, nullptr, nullptr, napi_default, nullptr},
    {"ownerOnlyDirectoryEntries", nullptr, owner_only_directory_entries, nullptr, nullptr, nullptr, napi_default, nullptr},
    {"ownerOnlyScratchDirectoryEntries", nullptr, owner_only_scratch_directory_entries, nullptr, nullptr, nullptr, napi_default, nullptr},
    {"syncDirectory", nullptr, sync_directory, nullptr, nullptr, nullptr, napi_default, nullptr},
    {"syncRegularFile", nullptr, sync_regular_file, nullptr, nullptr, nullptr, napi_default, nullptr},
    {"removeOwnerOnlyDirectory", nullptr, remove_owner_only_directory, nullptr, nullptr, nullptr, napi_default, nullptr},
    {"removeOwnerOnlyScratchDirectory", nullptr, remove_owner_only_scratch_directory, nullptr, nullptr, nullptr, napi_default, nullptr},
    {"sealWindowsOwnerOnlyPath", nullptr, windows_desktop_unavailable, nullptr, nullptr, nullptr, napi_default, nullptr},
    {"assertWindowsOwnerOnlyPath", nullptr, windows_desktop_unavailable, nullptr, nullptr, nullptr, napi_default, nullptr},
#else
    {"assertDirectory", nullptr, windows_assert_directory, nullptr, nullptr, nullptr, napi_default, nullptr},
    {"ensureDirectory", nullptr, windows_ensure_directory, nullptr, nullptr, nullptr, napi_default, nullptr},
    {"readFile", nullptr, windows_read_file, nullptr, nullptr, nullptr, napi_default, nullptr},
    {"appendBoundedFile", nullptr, windows_append_bounded_file, nullptr, nullptr, nullptr, napi_default, nullptr},
    {"replaceFile", nullptr, windows_replace_file, nullptr, nullptr, nullptr, napi_default, nullptr},
    {"createFileIfMissingOrExact", nullptr, windows_create_file_if_missing_or_exact, nullptr, nullptr, nullptr, napi_default, nullptr},
    {"removeFileIfExact", nullptr, windows_remove_file_if_exact, nullptr, nullptr, nullptr, napi_default, nullptr},
    {"describeDirectory", nullptr, windows_describe_directory, nullptr, nullptr, nullptr, napi_default, nullptr},
    {"describePublishDirectory", nullptr, windows_describe_publish_directory, nullptr, nullptr, nullptr, napi_default, nullptr},
    {"ensureOwnerOnlyDirectory", nullptr, windows_ensure_owner_only_directory, nullptr, nullptr, nullptr, napi_default, nullptr},
    {"createOwnerOnlyDirectory", nullptr, windows_create_owner_only_directory, nullptr, nullptr, nullptr, napi_default, nullptr},
    {"publishOwnerOnlyDirectory", nullptr, windows_publish_owner_only_directory, nullptr, nullptr, nullptr, napi_default, nullptr},
    {"ensureOwnerOnlyScratchDirectory", nullptr, windows_ensure_owner_only_scratch_directory, nullptr, nullptr, nullptr, napi_default, nullptr},
    {"createOwnerOnlyScratchDirectory", nullptr, windows_create_owner_only_scratch_directory, nullptr, nullptr, nullptr, napi_default, nullptr},
    {"describeOwnerOnlyScratchDirectory", nullptr, windows_describe_owner_only_scratch_directory, nullptr, nullptr, nullptr, napi_default, nullptr},
    {"describeOwnerOnlyRegularFile", nullptr, windows_describe_owner_only_regular_file, nullptr, nullptr, nullptr, napi_default, nullptr},
    {"createOwnerOnlyRegularFile", nullptr, windows_create_owner_only_regular_file, nullptr, nullptr, nullptr, napi_default, nullptr},
    {"createOwnerOnlyScratchRegularFile", nullptr, windows_create_owner_only_scratch_regular_file, nullptr, nullptr, nullptr, napi_default, nullptr},
    {"stabilizeOwnerOnlyScratchRegularFile", nullptr, windows_stabilize_owner_only_scratch_regular_file, nullptr, nullptr, nullptr, napi_default, nullptr},
    {"openOwnerOnlyRegularFile", nullptr, windows_open_owner_only_regular_file, nullptr, nullptr, nullptr, napi_default, nullptr},
    {"removeOwnerOnlyRegularFile", nullptr, windows_remove_owner_only_regular_file, nullptr, nullptr, nullptr, napi_default, nullptr},
    {"removeOwnerOnlyArtifactRegularFile", nullptr, windows_remove_owner_only_artifact_regular_file, nullptr, nullptr, nullptr, napi_default, nullptr},
    {"ownerOnlyLeafIsAbsent", nullptr, windows_owner_only_leaf_is_absent, nullptr, nullptr, nullptr, napi_default, nullptr},
    {"publishOwnerOnlyRegularFile", nullptr, windows_publish_owner_only_regular_file, nullptr, nullptr, nullptr, napi_default, nullptr},
    {"availableBytes", nullptr, windows_available_bytes, nullptr, nullptr, nullptr, napi_default, nullptr},
    {"ownerOnlyDirectoryEntries", nullptr, windows_owner_only_directory_entries, nullptr, nullptr, nullptr, napi_default, nullptr},
    {"ownerOnlyScratchDirectoryEntries", nullptr, windows_owner_only_scratch_directory_entries, nullptr, nullptr, nullptr, napi_default, nullptr},
    {"syncDirectory", nullptr, windows_sync_directory, nullptr, nullptr, nullptr, napi_default, nullptr},
    {"syncRegularFile", nullptr, windows_sync_regular_file, nullptr, nullptr, nullptr, napi_default, nullptr},
    {"removeOwnerOnlyDirectory", nullptr, windows_remove_owner_only_directory, nullptr, nullptr, nullptr, napi_default, nullptr},
    {"removeOwnerOnlyScratchDirectory", nullptr, windows_remove_owner_only_scratch_directory, nullptr, nullptr, nullptr, napi_default, nullptr},
    {"sealWindowsOwnerOnlyPath", nullptr, windows_seal_owner_only_path, nullptr, nullptr, nullptr, napi_default, nullptr},
    {"assertWindowsOwnerOnlyPath", nullptr, windows_assert_owner_only_path, nullptr, nullptr, nullptr, napi_default, nullptr},
#endif
    {"readWindowsCredential", nullptr,
#ifndef _WIN32
      windows_desktop_unavailable,
#else
      windows_read_credential,
#endif
      nullptr, nullptr, nullptr, napi_default, nullptr},
    {"createWindowsCredential", nullptr,
#ifndef _WIN32
      windows_desktop_unavailable,
#else
      windows_create_credential,
#endif
      nullptr, nullptr, nullptr, napi_default, nullptr},
    {"deleteWindowsCredential", nullptr,
#ifndef _WIN32
      windows_desktop_unavailable,
#else
      windows_delete_credential,
#endif
      nullptr, nullptr, nullptr, napi_default, nullptr},
    {"describeWindowsCoreTask", nullptr,
#ifndef _WIN32
      windows_desktop_unavailable,
#else
      windows_describe_core_task,
#endif
      nullptr, nullptr, nullptr, napi_default, nullptr},
    {"installWindowsCoreTask", nullptr,
#ifndef _WIN32
      windows_desktop_unavailable,
#else
      windows_install_core_task,
#endif
      nullptr, nullptr, nullptr, napi_default, nullptr},
    {"replaceWindowsCoreTaskIfExact", nullptr,
#ifndef _WIN32
      windows_desktop_unavailable,
#else
      windows_replace_core_task_if_exact,
#endif
      nullptr, nullptr, nullptr, napi_default, nullptr},
    {"runWindowsCoreTask", nullptr,
#ifndef _WIN32
      windows_desktop_unavailable,
#else
      windows_run_core_task,
#endif
      nullptr, nullptr, nullptr, napi_default, nullptr},
    {"stopWindowsCoreTask", nullptr,
#ifndef _WIN32
      windows_desktop_unavailable,
#else
      windows_stop_core_task,
#endif
      nullptr, nullptr, nullptr, napi_default, nullptr},
    {"removeWindowsCoreTaskIfExact", nullptr,
#ifndef _WIN32
      windows_desktop_unavailable,
#else
      windows_remove_core_task_if_exact,
#endif
      nullptr, nullptr, nullptr, napi_default, nullptr},
  };
  napi_define_properties(env, exports, sizeof(properties) / sizeof(properties[0]), properties);
  return exports;
}

}  // namespace

NAPI_MODULE(NODE_GYP_MODULE_NAME, init)
