#include <node_api.h>

#include <algorithm>
#include <atomic>
#include <cerrno>
#include <cstdint>
#include <cstring>
#include <cwctype>
#include <string>
#include <utility>
#include <vector>

#ifndef _WIN32
#include <fcntl.h>
#include <sys/file.h>
#include <sys/stat.h>
#include <sys/types.h>
#include <unistd.h>
#else
#include <windows.h>
#include <winternl.h>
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

bool open_parent(napi_env env, const std::string& path, FileDescriptor* parent, std::string* leaf) {
  const size_t separator = path.rfind('/');
  if (separator == std::string::npos || separator == path.size() - 1) {
    throw_error(env, "CONNECTOR_PATH_INVALID", "path must name a file beneath an absolute directory");
    return false;
  }
  *leaf = path.substr(separator + 1);
  if (leaf->empty() || *leaf == "." || *leaf == "..") {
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
  if (count != 4 || !string_argument(env, args[0], &path) || !string_argument(env, args[1], &content) ||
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
  if (count != 2 || !string_argument(env, args[0], &path) || !string_argument(env, args[1], &content)) return nullptr;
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
  if (count != 2 || !string_argument(env, args[0], &path) || !string_argument(env, args[1], &content)) return nullptr;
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

bool open_windows_directory(napi_env env, const std::string& path, bool create, WindowsHandle* output) {
  std::wstring root_name;
  std::vector<std::wstring> segments;
  if (!windows_segments(env, path, &root_name, &segments)) return false;
  const NtCreateFileFunction create_file = nt_create_file();
  WindowsHandle current;
  if (!nt_open(env, create_file, nullptr, root_name,
               FILE_LIST_DIRECTORY | FILE_TRAVERSE | FILE_READ_ATTRIBUTES | SYNCHRONIZE,
               kFileOpen, kFileDirectoryFile, path, "CONNECTOR_PATH_NOT_DIRECTORY", &current) ||
      !reparse_free(env, current.get(), path, "CONNECTOR_PATH_NOT_DIRECTORY")) return false;
  for (const std::wstring& segment : segments) {
    WindowsHandle next;
    const ACCESS_MASK access = FILE_LIST_DIRECTORY | FILE_TRAVERSE | FILE_READ_ATTRIBUTES | SYNCHRONIZE |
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
  return true;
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
  if (count != 4 || !string_argument(env, args[0], &path) || !string_argument(env, args[1], &content) ||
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
  if (count != 2 || !string_argument(env, args[0], &path) || !string_argument(env, args[1], &content)) return nullptr;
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
  if (count != 2 || !string_argument(env, args[0], &path) || !string_argument(env, args[1], &content)) return nullptr;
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
#else
    {"assertDirectory", nullptr, windows_assert_directory, nullptr, nullptr, nullptr, napi_default, nullptr},
    {"ensureDirectory", nullptr, windows_ensure_directory, nullptr, nullptr, nullptr, napi_default, nullptr},
    {"readFile", nullptr, windows_read_file, nullptr, nullptr, nullptr, napi_default, nullptr},
    {"appendBoundedFile", nullptr, windows_append_bounded_file, nullptr, nullptr, nullptr, napi_default, nullptr},
    {"replaceFile", nullptr, windows_replace_file, nullptr, nullptr, nullptr, napi_default, nullptr},
    {"createFileIfMissingOrExact", nullptr, windows_create_file_if_missing_or_exact, nullptr, nullptr, nullptr, napi_default, nullptr},
    {"removeFileIfExact", nullptr, windows_remove_file_if_exact, nullptr, nullptr, nullptr, napi_default, nullptr},
#endif
  };
  napi_define_properties(env, exports, sizeof(properties) / sizeof(properties[0]), properties);
  return exports;
}

}  // namespace

NAPI_MODULE(NODE_GYP_MODULE_NAME, init)
