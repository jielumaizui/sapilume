#include "secure_files_posix_internal.h"

#if defined(__APPLE__)
#include <sys/acl.h>
#include <sys/mount.h>

namespace sapilume::secure_files {

namespace {

bool check_protected_object(napi_env env, int fd, const std::string& path, bool directory) {
  struct stat metadata{};
  if (fstat(fd, &metadata) != 0 || metadata.st_uid != 0 || (metadata.st_mode & 0022) != 0 ||
      (directory ? !S_ISDIR(metadata.st_mode) : !S_ISREG(metadata.st_mode) || metadata.st_nlink != 1)) {
    throw_error(env, "MACOS_PROTECTED_FILE_INVALID", "unprotected filesystem object: " + path);
    return false;
  }
  errno = 0;
  acl_t acl = acl_get_fd_np(fd, ACL_TYPE_EXTENDED);
  const int acl_error = errno;
  const bool has_acl = acl != nullptr;
  if (has_acl)
    acl_free(acl);
  if (has_acl || acl_error != ENOENT) {
    throw_error(env, "MACOS_PROTECTED_FILE_INVALID",
                "extended access controls are not supported on the trust path: " + path);
    return false;
  }
  return true;
}

} // namespace

napi_value open_macos_protected_file(napi_env env, napi_callback_info info) {
  napi_value args[1];
  size_t count = 1;
  napi_get_cb_info(env, info, &count, args, nullptr, nullptr);
  std::string path;
  std::vector<std::string> segments;
  if (count != 1 || !string_argument(env, args[0], &path) || !path_segments(path, &segments) || segments.empty()) {
    throw_error(env, "MACOS_PROTECTED_FILE_INVALID", "trust path must be one normalized absolute regular file");
    return nullptr;
  }
  FileDescriptor current(open("/", O_RDONLY | O_DIRECTORY | O_CLOEXEC));
  if (current.get() < 0) {
    throw_errno(env, "MACOS_PROTECTED_FILE_INVALID", "/");
    return nullptr;
  }
  std::string observed = "/";
  if (!check_protected_object(env, current.get(), observed, true))
    return nullptr;
  for (size_t index = 0; index < segments.size(); ++index) {
    const bool directory = index + 1 < segments.size();
    if (observed.size() > 1)
      observed += '/';
    observed += segments[index];
    FileDescriptor next(openat(current.get(), segments[index].c_str(),
                               O_RDONLY | O_NOFOLLOW | O_CLOEXEC | O_NONBLOCK | (directory ? O_DIRECTORY : 0)));
    if (next.get() < 0) {
      throw_errno(env, "MACOS_PROTECTED_FILE_INVALID", observed);
      return nullptr;
    }
    if (!check_protected_object(env, next.get(), observed, directory))
      return nullptr;
    current = std::move(next);
  }
  struct statfs mount{};
  if (fstatfs(current.get(), &mount) != 0 || (mount.f_flags & MNT_LOCAL) == 0 || mount.f_owner != 0) {
    throw_error(env, "MACOS_PROTECTED_FILE_INVALID", "trust file is not on a local system-owned mount: " + path);
    return nullptr;
  }
  napi_value result;
  if (napi_create_int32(env, current.get(), &result) != napi_ok)
    return nullptr;
  current.release();
  return result;
}

} // namespace sapilume::secure_files
#endif
