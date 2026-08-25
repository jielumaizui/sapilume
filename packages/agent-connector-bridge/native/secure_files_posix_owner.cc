#include "secure_files_posix_internal.h"

#ifndef _WIN32

namespace sapilume::secure_files {

bool owner_only_directory(napi_env env, int fd, const std::string& path, bool repair) {
  struct stat status{};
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
  struct stat status{};
  if (fstat(fd, &status) != 0 || !S_ISDIR(status.st_mode)) {
    throw_error(env, "CONNECTOR_PATH_NOT_DIRECTORY", "CONNECTOR_PATH_NOT_DIRECTORY: " + path);
    return false;
  }
  if (status.st_uid != geteuid() || (status.st_mode & 0022) != 0) {
    throw_error(env, "CONNECTOR_PATH_PUBLISH_DIRECTORY_INVALID",
                "publication directory is writable by another user: " + path);
    return false;
  }
  return true;
}

bool owner_only_regular_file(napi_env env, int fd, const std::string& path, bool require_single_link,
                             struct stat* output) {
  struct stat status{};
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

bool owner_only_artifact_regular_file(napi_env env, int fd, const std::string& path, bool executable,
                                      struct stat* output) {
  struct stat status{};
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
  napi_value result;
  napi_create_object(env, &result);
  napi_value value;
  napi_create_string_utf8(env, path.data(), path.size(), &value);
  napi_set_named_property(env, result, "path", value);
  napi_create_bigint_uint64(env, static_cast<uint64_t>(status.st_dev), &value);
  napi_set_named_property(env, result, "dev", value);
  napi_create_bigint_uint64(env, static_cast<uint64_t>(status.st_ino), &value);
  napi_set_named_property(env, result, "ino", value);
  return result;
}

napi_value regular_file_identity_value(napi_env env, const std::string& path, const struct stat& status) {
  napi_value result = directory_identity_value(env, path, status);
  napi_value value;
  napi_create_double(env, static_cast<double>(status.st_size), &value);
  napi_set_named_property(env, result, "size", value);
  napi_create_bigint_uint64(env, mtime_ns(status), &value);
  napi_set_named_property(env, result, "mtimeNs", value);
  napi_create_bigint_uint64(env, change_ns(status), &value);
  napi_set_named_property(env, result, "changeNs", value);
  return result;
}

bool expected_regular_identity(napi_env env, const struct stat& status, napi_value dev, napi_value ino, napi_value size,
                               napi_value mtime, napi_value change, const std::string& path) {
  uint64_t expected_dev = 0;
  uint64_t expected_ino = 0;
  uint64_t expected_mtime = 0;
  uint64_t expected_change = 0;
  double expected_size = 0;
  if (!bigint_argument(env, dev, &expected_dev) || !bigint_argument(env, ino, &expected_ino) ||
      napi_get_value_double(env, size, &expected_size) != napi_ok || !bigint_argument(env, mtime, &expected_mtime) ||
      !bigint_argument(env, change, &expected_change) || expected_size < 0 ||
      expected_size > static_cast<double>(INT64_MAX) || std::floor(expected_size) != expected_size) {
    throw_error(env, "CONNECTOR_PATH_INVALID", "invalid regular file identity");
    return false;
  }
  if (static_cast<uint64_t>(status.st_dev) != expected_dev || static_cast<uint64_t>(status.st_ino) != expected_ino ||
      static_cast<uint64_t>(status.st_size) != static_cast<uint64_t>(expected_size) ||
      mtime_ns(status) != expected_mtime || change_ns(status) != expected_change) {
    throw_error(env, "CONNECTOR_PATH_CHANGED", "CONNECTOR_PATH_CHANGED: " + path);
    return false;
  }
  return true;
}

napi_value describe_directory(napi_env env, napi_callback_info info) {
  napi_value args[2];
  size_t count = 2;
  napi_get_cb_info(env, info, &count, args, nullptr, nullptr);
  std::string path;
  bool owner_only = false;
  if (count != 2 || !string_argument(env, args[0], &path) || !bool_argument(env, args[1], &owner_only))
    return nullptr;
  FileDescriptor directory;
  if (!open_directory(env, path, false, &directory))
    return nullptr;
  if (owner_only && !owner_only_directory(env, directory.get(), path, false))
    return nullptr;
  struct stat status{};
  if (fstat(directory.get(), &status) != 0 || !S_ISDIR(status.st_mode)) {
    throw_errno(env, "CONNECTOR_PATH_NOT_DIRECTORY", path);
    return nullptr;
  }
  return directory_identity_value(env, path, status);
}

napi_value describe_publish_directory(napi_env env, napi_callback_info info) {
  napi_value args[1];
  size_t count = 1;
  napi_get_cb_info(env, info, &count, args, nullptr, nullptr);
  std::string path;
  if (count != 1 || !string_argument(env, args[0], &path))
    return nullptr;
  FileDescriptor directory;
  if (!open_directory(env, path, false, &directory) || !publish_directory(env, directory.get(), path))
    return nullptr;
  struct stat status{};
  if (fstat(directory.get(), &status) != 0) {
    throw_errno(env, "CONNECTOR_PATH_NOT_DIRECTORY", path);
    return nullptr;
  }
  return directory_identity_value(env, path, status);
}

napi_value ensure_owner_only_directory(napi_env env, napi_callback_info info) {
  napi_value args[1];
  size_t count = 1;
  napi_get_cb_info(env, info, &count, args, nullptr, nullptr);
  std::string path;
  if (count != 1 || !string_argument(env, args[0], &path))
    return nullptr;
  FileDescriptor directory;
  if (!open_directory(env, path, true, &directory) || !owner_only_directory(env, directory.get(), path, true))
    return nullptr;
  struct stat status{};
  if (fstat(directory.get(), &status) != 0) {
    throw_errno(env, "CONNECTOR_PATH_NOT_DIRECTORY", path);
    return nullptr;
  }
  return directory_identity_value(env, path, status);
}

napi_value create_owner_only_directory(napi_env env, napi_callback_info info) {
  napi_value args[4];
  size_t count = 4;
  napi_get_cb_info(env, info, &count, args, nullptr, nullptr);
  std::string parent_path;
  std::string leaf;
  uint64_t expected_dev = 0;
  uint64_t expected_ino = 0;
  if (count != 4 || !string_argument(env, args[0], &parent_path) || !bigint_argument(env, args[1], &expected_dev) ||
      !bigint_argument(env, args[2], &expected_ino) || !string_argument(env, args[3], &leaf) || !leaf_name(leaf)) {
    throw_error(env, "CONNECTOR_PATH_INVALID", "expected an owner-only directory leaf");
    return nullptr;
  }
  FileDescriptor parent;
  if (!open_directory(env, parent_path, false, &parent))
    return nullptr;
  struct stat parent_status{};
  if (fstat(parent.get(), &parent_status) != 0) {
    throw_errno(env, "CONNECTOR_PATH_NOT_DIRECTORY", parent_path);
    return nullptr;
  }
  if (static_cast<uint64_t>(parent_status.st_dev) != expected_dev ||
      static_cast<uint64_t>(parent_status.st_ino) != expected_ino) {
    throw_error(env, "CONNECTOR_PATH_CHANGED", "CONNECTOR_PATH_CHANGED: " + parent_path);
    return nullptr;
  }
  if (!owner_only_directory(env, parent.get(), parent_path, false))
    return nullptr;
  if (mkdirat(parent.get(), leaf.c_str(), 0700) != 0) {
    throw_errno(env, "CONNECTOR_PATH_CREATE_FAILED", parent_path + "/" + leaf);
    return nullptr;
  }
  FileDescriptor directory(openat(parent.get(), leaf.c_str(), O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC));
  const std::string path = parent_path + "/" + leaf;
  if (directory.get() < 0) {
    throw_errno(env, "CONNECTOR_PATH_CREATE_FAILED", path);
    return nullptr;
  }
  if (!owner_only_directory(env, directory.get(), path, true))
    return nullptr;
  struct stat status{};
  if (fstat(directory.get(), &status) != 0) {
    throw_errno(env, "CONNECTOR_PATH_NOT_DIRECTORY", path);
    return nullptr;
  }
  if (fsync(parent.get()) != 0) {
    throw_errno(env, "CONNECTOR_PATH_CREATE_FAILED", path);
    return nullptr;
  }
  return directory_identity_value(env, path, status);
}

napi_value publish_owner_only_directory(napi_env env, napi_callback_info info) {
  napi_value args[6];
  size_t count = 6;
  napi_get_cb_info(env, info, &count, args, nullptr, nullptr);
  std::string staging_path;
  std::string destination_path;
  uint64_t expected_dev = 0;
  uint64_t expected_ino = 0;
  uint64_t expected_parent_dev = 0;
  uint64_t expected_parent_ino = 0;
  if (count != 6 || !string_argument(env, args[0], &staging_path) ||
      !string_argument(env, args[1], &destination_path) || !bigint_argument(env, args[2], &expected_dev) ||
      !bigint_argument(env, args[3], &expected_ino) || !bigint_argument(env, args[4], &expected_parent_dev) ||
      !bigint_argument(env, args[5], &expected_parent_ino))
    return nullptr;
  FileDescriptor staging_parent;
  FileDescriptor destination_parent;
  std::string staging_leaf;
  std::string destination_leaf;
  if (!open_parent(env, staging_path, &staging_parent, &staging_leaf) ||
      !open_parent(env, destination_path, &destination_parent, &destination_leaf))
    return nullptr;
  struct stat staging_parent_status{};
  struct stat destination_parent_status{};
  if (fstat(staging_parent.get(), &staging_parent_status) != 0 ||
      fstat(destination_parent.get(), &destination_parent_status) != 0 ||
      static_cast<uint64_t>(staging_parent_status.st_dev) != expected_parent_dev ||
      static_cast<uint64_t>(staging_parent_status.st_ino) != expected_parent_ino ||
      staging_parent_status.st_dev != destination_parent_status.st_dev ||
      staging_parent_status.st_ino != destination_parent_status.st_ino ||
      !owner_only_directory(env, staging_parent.get(), staging_path, false)) {
    throw_error(env, "CONNECTOR_PATH_CHANGED", "staging and destination do not share the expected owner-only parent");
    return nullptr;
  }
  FileDescriptor staging(
      openat(staging_parent.get(), staging_leaf.c_str(), O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC));
  struct stat staging_status{};
  if (staging.get() < 0 || !owner_only_directory(env, staging.get(), staging_path, false) ||
      fstat(staging.get(), &staging_status) != 0 || static_cast<uint64_t>(staging_status.st_dev) != expected_dev ||
      static_cast<uint64_t>(staging_status.st_ino) != expected_ino) {
    throw_error(env, "CONNECTOR_PATH_CHANGED", "staging directory identity changed before publication");
    return nullptr;
  }
  struct stat destination_status{};
  if (fstatat(destination_parent.get(), destination_leaf.c_str(), &destination_status, AT_SYMLINK_NOFOLLOW) == 0 ||
      errno != ENOENT) {
    throw_error(env, "CONNECTOR_PATH_DESTINATION_EXISTS", "destination directory already exists: " + destination_path);
    return nullptr;
  }
#if defined(__APPLE__)
  if (renameatx_np(staging_parent.get(), staging_leaf.c_str(), destination_parent.get(), destination_leaf.c_str(),
                   RENAME_EXCL) != 0) {
#else
  if (syscall(SYS_renameat2, staging_parent.get(), staging_leaf.c_str(), destination_parent.get(),
              destination_leaf.c_str(), 1) != 0) {
#endif
    throw_errno(env, "CONNECTOR_PATH_PUBLISH_FAILED", destination_path);
    return nullptr;
  }
  FileDescriptor published(
      openat(destination_parent.get(), destination_leaf.c_str(), O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC));
  struct stat published_status{};
  if (published.get() < 0 || !owner_only_directory(env, published.get(), destination_path, false) ||
      fstat(published.get(), &published_status) != 0 || published_status.st_dev != staging_status.st_dev ||
      published_status.st_ino != staging_status.st_ino || fsync(destination_parent.get()) != 0) {
    throw_error(env, "CONNECTOR_PATH_PUBLISH_FAILED",
                "published directory identity could not be verified: " + destination_path);
    return nullptr;
  }
  return directory_identity_value(env, destination_path, published_status);
}

napi_value describe_owner_only_regular_file(napi_env env, napi_callback_info info) {
  napi_value args[2];
  size_t count = 2;
  napi_get_cb_info(env, info, &count, args, nullptr, nullptr);
  std::string path;
  bool require_single_link = false;
  if (count != 2 || !string_argument(env, args[0], &path) || !bool_argument(env, args[1], &require_single_link))
    return nullptr;
  FileDescriptor parent;
  std::string leaf;
  if (!open_parent(env, path, &parent, &leaf))
    return nullptr;
  FileDescriptor file(openat(parent.get(), leaf.c_str(), O_RDONLY | O_NOFOLLOW | O_CLOEXEC));
  if (file.get() < 0) {
    throw_errno(env, "CONNECTOR_PATH_NOT_REGULAR_FILE", path);
    return nullptr;
  }
  struct stat status{};
  if (!owner_only_regular_file(env, file.get(), path, require_single_link, &status))
    return nullptr;
  return regular_file_identity_value(env, path, status);
}

napi_value create_owner_only_regular_file(napi_env env, napi_callback_info info) {
  napi_value args[4];
  size_t count = 4;
  napi_get_cb_info(env, info, &count, args, nullptr, nullptr);
  std::string parent_path;
  std::string leaf;
  uint64_t expected_dev = 0;
  uint64_t expected_ino = 0;
  if (count != 4 || !string_argument(env, args[0], &parent_path) || !bigint_argument(env, args[1], &expected_dev) ||
      !bigint_argument(env, args[2], &expected_ino) || !string_argument(env, args[3], &leaf) || !leaf_name(leaf)) {
    throw_error(env, "CONNECTOR_PATH_INVALID", "expected one canonical regular-file leaf");
    return nullptr;
  }
  FileDescriptor parent;
  if (!open_directory(env, parent_path, false, &parent))
    return nullptr;
  struct stat parent_status{};
  if (fstat(parent.get(), &parent_status) != 0 || static_cast<uint64_t>(parent_status.st_dev) != expected_dev ||
      static_cast<uint64_t>(parent_status.st_ino) != expected_ino) {
    throw_error(env, "CONNECTOR_PATH_CHANGED", "CONNECTOR_PATH_CHANGED: " + parent_path);
    return nullptr;
  }
  // Creation is the mutation that closes the path-check/create window.  Do
  // not rely on the TypeScript caller's earlier directory probe: verify the
  // same descriptor immediately before naming the new leaf.
  if (!publish_directory(env, parent.get(), parent_path))
    return nullptr;
  const std::string path = parent_path + "/" + leaf;
  FileDescriptor file(openat(parent.get(), leaf.c_str(), O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW | O_CLOEXEC, 0600));
  if (file.get() < 0) {
    throw_errno(env, "CONNECTOR_PATH_CREATE_FAILED", path);
    return nullptr;
  }
  struct stat status{};
  if (!owner_only_regular_file(env, file.get(), path, true, &status))
    return nullptr;
  napi_value result;
  napi_create_int32(env, file.release(), &result);
  return result;
}

napi_value ensure_owner_only_scratch_directory(napi_env env, napi_callback_info info) {
  return ensure_owner_only_directory(env, info);
}

napi_value describe_owner_only_scratch_directory(napi_env env, napi_callback_info info) {
  napi_value args[1];
  size_t count = 1;
  napi_get_cb_info(env, info, &count, args, nullptr, nullptr);
  std::string path;
  if (count != 1 || !string_argument(env, args[0], &path))
    return nullptr;
  FileDescriptor directory;
  if (!open_directory(env, path, false, &directory) || !owner_only_directory(env, directory.get(), path, false))
    return nullptr;
  struct stat status{};
  if (fstat(directory.get(), &status) != 0) {
    throw_errno(env, "CONNECTOR_PATH_NOT_DIRECTORY", path);
    return nullptr;
  }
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
  napi_value args[7];
  size_t count = 7;
  napi_get_cb_info(env, info, &count, args, nullptr, nullptr);
  std::string path;
  bool require_single_link = false;
  if (count != 7 || !string_argument(env, args[0], &path) || !bool_argument(env, args[6], &require_single_link))
    return nullptr;
  FileDescriptor parent;
  std::string leaf;
  if (!open_parent(env, path, &parent, &leaf))
    return nullptr;
  FileDescriptor file(openat(parent.get(), leaf.c_str(), O_RDONLY | O_NOFOLLOW | O_CLOEXEC));
  if (file.get() < 0) {
    throw_errno(env, "CONNECTOR_PATH_NOT_REGULAR_FILE", path);
    return nullptr;
  }
  struct stat status{};
  if (!owner_only_regular_file(env, file.get(), path, require_single_link, &status) ||
      !expected_regular_identity(env, status, args[1], args[2], args[3], args[4], args[5], path))
    return nullptr;
  napi_value result;
  napi_create_int32(env, file.release(), &result);
  return result;
}

napi_value remove_owner_only_regular_file(napi_env env, napi_callback_info info) {
  napi_value args[6];
  size_t count = 6;
  napi_get_cb_info(env, info, &count, args, nullptr, nullptr);
  std::string path;
  if (count != 6 || !string_argument(env, args[0], &path))
    return nullptr;
  FileDescriptor parent;
  std::string leaf;
  if (!open_parent(env, path, &parent, &leaf))
    return nullptr;
  if (!publish_directory(env, parent.get(), path))
    return nullptr;
  FileDescriptor file(openat(parent.get(), leaf.c_str(), O_RDONLY | O_NOFOLLOW | O_CLOEXEC));
  if (file.get() < 0) {
    throw_errno(env, "CONNECTOR_PATH_NOT_REGULAR_FILE", path);
    return nullptr;
  }
  struct stat status{};
  if (!owner_only_regular_file(env, file.get(), path, false, &status) ||
      !expected_regular_identity(env, status, args[1], args[2], args[3], args[4], args[5], path))
    return nullptr;
  if (unlinkat(parent.get(), leaf.c_str(), 0) != 0 || fsync(parent.get()) != 0) {
    throw_errno(env, "CONNECTOR_PATH_DELETE_FAILED", path);
    return nullptr;
  }
  napi_value result;
  napi_get_undefined(env, &result);
  return result;
}

napi_value remove_owner_only_artifact_regular_file(napi_env env, napi_callback_info info) {
  napi_value args[7];
  size_t count = 7;
  napi_get_cb_info(env, info, &count, args, nullptr, nullptr);
  std::string path;
  bool executable = false;
  if (count != 7 || !string_argument(env, args[0], &path) || !bool_argument(env, args[6], &executable))
    return nullptr;
  FileDescriptor parent;
  std::string leaf;
  if (!open_parent(env, path, &parent, &leaf))
    return nullptr;
  if (!publish_directory(env, parent.get(), path))
    return nullptr;
  FileDescriptor file(openat(parent.get(), leaf.c_str(), O_RDONLY | O_NOFOLLOW | O_CLOEXEC));
  if (file.get() < 0) {
    throw_errno(env, "CONNECTOR_PATH_NOT_REGULAR_FILE", path);
    return nullptr;
  }
  struct stat status{};
  if (!owner_only_artifact_regular_file(env, file.get(), path, executable, &status) ||
      !expected_regular_identity(env, status, args[1], args[2], args[3], args[4], args[5], path))
    return nullptr;
  if (unlinkat(parent.get(), leaf.c_str(), 0) != 0 || fsync(parent.get()) != 0) {
    throw_errno(env, "CONNECTOR_PATH_DELETE_FAILED", path);
    return nullptr;
  }
  napi_value result;
  napi_get_undefined(env, &result);
  return result;
}

napi_value leaf_is_absent(napi_env env, napi_callback_info info) {
  napi_value args[3];
  size_t count = 3;
  napi_get_cb_info(env, info, &count, args, nullptr, nullptr);
  std::string path;
  uint64_t expected_dev = 0;
  uint64_t expected_ino = 0;
  if (count != 3 || !string_argument(env, args[0], &path) || !bigint_argument(env, args[1], &expected_dev) ||
      !bigint_argument(env, args[2], &expected_ino))
    return nullptr;
  FileDescriptor parent;
  std::string leaf;
  if (!open_parent(env, path, &parent, &leaf))
    return nullptr;
  if (!publish_directory(env, parent.get(), path))
    return nullptr;
  struct stat parent_status{};
  if (fstat(parent.get(), &parent_status) != 0 || static_cast<uint64_t>(parent_status.st_dev) != expected_dev ||
      static_cast<uint64_t>(parent_status.st_ino) != expected_ino) {
    throw_error(env, "CONNECTOR_PATH_CHANGED", "CONNECTOR_PATH_CHANGED: " + path);
    return nullptr;
  }
  struct stat status{};
  const int result = fstatat(parent.get(), leaf.c_str(), &status, AT_SYMLINK_NOFOLLOW);
  if (result != 0 && errno != ENOENT) {
    throw_errno(env, "CONNECTOR_PATH_NOT_REGULAR_FILE", path);
    return nullptr;
  }
  napi_value value;
  napi_get_boolean(env, result != 0, &value);
  return value;
}

napi_value publish_owner_only_regular_file(napi_env env, napi_callback_info info) {
  napi_value args[9];
  size_t count = 9;
  napi_get_cb_info(env, info, &count, args, nullptr, nullptr);
  std::string staging_path;
  std::string destination_path;
  uint64_t expected_parent_dev = 0;
  uint64_t expected_parent_ino = 0;
  if (count != 9 || !string_argument(env, args[0], &staging_path) ||
      !string_argument(env, args[1], &destination_path) || !bigint_argument(env, args[7], &expected_parent_dev) ||
      !bigint_argument(env, args[8], &expected_parent_ino))
    return nullptr;
  FileDescriptor staging_parent;
  FileDescriptor destination_parent;
  std::string staging_leaf;
  std::string destination_leaf;
  if (!open_parent(env, staging_path, &staging_parent, &staging_leaf) ||
      !open_parent(env, destination_path, &destination_parent, &destination_leaf))
    return nullptr;
  struct stat staging_parent_status{};
  struct stat destination_parent_status{};
  if (fstat(staging_parent.get(), &staging_parent_status) != 0 ||
      fstat(destination_parent.get(), &destination_parent_status) != 0 ||
      staging_parent_status.st_dev != destination_parent_status.st_dev ||
      staging_parent_status.st_ino != destination_parent_status.st_ino) {
    throw_error(env, "CONNECTOR_PATH_CHANGED", "staging and destination do not share one held parent");
    return nullptr;
  }
  if (static_cast<uint64_t>(destination_parent_status.st_dev) != expected_parent_dev ||
      static_cast<uint64_t>(destination_parent_status.st_ino) != expected_parent_ino) {
    throw_error(env, "CONNECTOR_PATH_CHANGED", "CONNECTOR_PATH_CHANGED: " + destination_path);
    return nullptr;
  }
  if (!publish_directory(env, staging_parent.get(), staging_path) ||
      !publish_directory(env, destination_parent.get(), destination_path))
    return nullptr;
  FileDescriptor staging(openat(staging_parent.get(), staging_leaf.c_str(), O_RDONLY | O_NOFOLLOW | O_CLOEXEC));
  if (staging.get() < 0) {
    throw_errno(env, "CONNECTOR_PATH_NOT_REGULAR_FILE", staging_path);
    return nullptr;
  }
  struct stat status{};
  if (!owner_only_regular_file(env, staging.get(), staging_path, true, &status) ||
      !expected_regular_identity(env, status, args[2], args[3], args[4], args[5], args[6], staging_path))
    return nullptr;
  struct stat destination_status{};
  if (fstatat(destination_parent.get(), destination_leaf.c_str(), &destination_status, AT_SYMLINK_NOFOLLOW) == 0 ||
      errno != ENOENT) {
    throw_error(env, "CONNECTOR_PATH_DESTINATION_EXISTS", "destination leaf already exists: " + destination_path);
    return nullptr;
  }
  if (linkat(staging_parent.get(), staging_leaf.c_str(), destination_parent.get(), destination_leaf.c_str(), 0) != 0) {
    throw_errno(env, "CONNECTOR_PATH_PUBLISH_FAILED", destination_path);
    return nullptr;
  }
  FileDescriptor published(
      openat(destination_parent.get(), destination_leaf.c_str(), O_RDONLY | O_NOFOLLOW | O_CLOEXEC));
  struct stat published_status{};
  if (published.get() < 0 ||
      !owner_only_regular_file(env, published.get(), destination_path, false, &published_status) ||
      published_status.st_dev != status.st_dev || published_status.st_ino != status.st_ino ||
      fsync(staging.get()) != 0 || fsync(destination_parent.get()) != 0) {
    throw_errno(env, "CONNECTOR_PATH_PUBLISH_FAILED", destination_path);
    return nullptr;
  }
  return regular_file_identity_value(env, destination_path, published_status);
}

napi_value available_bytes(napi_env env, napi_callback_info info) {
  napi_value args[1];
  size_t count = 1;
  napi_get_cb_info(env, info, &count, args, nullptr, nullptr);
  std::string path;
  if (count != 1 || !string_argument(env, args[0], &path))
    return nullptr;
  FileDescriptor directory;
  if (!open_directory(env, path, false, &directory))
    return nullptr;
  struct statvfs filesystem{};
  if (fstatvfs(directory.get(), &filesystem) != 0) {
    throw_errno(env, "CONNECTOR_PATH_NOT_DIRECTORY", path);
    return nullptr;
  }
  const uint64_t block_size = filesystem.f_frsize == 0 ? filesystem.f_bsize : filesystem.f_frsize;
  if (block_size == 0) {
    throw_error(env, "CONNECTOR_PATH_NOT_DIRECTORY", "filesystem did not report a block size: " + path);
    return nullptr;
  }
  const uint64_t bytes = filesystem.f_bavail > UINT64_MAX / block_size
                             ? UINT64_MAX
                             : static_cast<uint64_t>(filesystem.f_bavail) * block_size;
  napi_value value;
  napi_create_bigint_uint64(env, bytes, &value);
  return value;
}

napi_value owner_only_directory_entries(napi_env env, napi_callback_info info) {
  napi_value args[2];
  size_t count = 2;
  napi_get_cb_info(env, info, &count, args, nullptr, nullptr);
  std::string path;
  uint32_t max_entries = 0;
  if (count != 2 || !string_argument(env, args[0], &path) ||
      napi_get_value_uint32(env, args[1], &max_entries) != napi_ok || max_entries == 0) {
    throw_error(env, "CONNECTOR_PATH_INVALID", "expected a positive directory entry limit");
    return nullptr;
  }
  FileDescriptor directory;
  if (!open_directory(env, path, false, &directory) || !owner_only_directory(env, directory.get(), path, false))
    return nullptr;
  const int duplicate = dup(directory.get());
  if (duplicate < 0) {
    throw_errno(env, "CONNECTOR_PATH_NOT_DIRECTORY", path);
    return nullptr;
  }
  DIR* stream = fdopendir(duplicate);
  if (stream == nullptr) {
    close(duplicate);
    throw_errno(env, "CONNECTOR_PATH_NOT_DIRECTORY", path);
    return nullptr;
  }
  napi_value result;
  napi_create_array(env, &result);
  uint32_t index = 0;
  errno = 0;
  while (dirent* entry = readdir(stream)) {
    const std::string leaf(entry->d_name);
    if (leaf == "." || leaf == "..")
      continue;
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
    napi_value value;
    napi_create_string_utf8(env, leaf.data(), leaf.size(), &value);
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
  napi_value args[1];
  size_t count = 1;
  napi_get_cb_info(env, info, &count, args, nullptr, nullptr);
  std::string path;
  if (count != 1 || !string_argument(env, args[0], &path))
    return nullptr;
  FileDescriptor directory;
  if (!open_directory(env, path, false, &directory))
    return nullptr;
  if (fsync(directory.get()) != 0) {
    throw_errno(env, "CONNECTOR_PATH_WRITE_FAILED", path);
    return nullptr;
  }
  napi_value result;
  napi_get_undefined(env, &result);
  return result;
}

napi_value sync_regular_file(napi_env env, napi_callback_info info) {
  napi_value args[1];
  size_t count = 1;
  napi_get_cb_info(env, info, &count, args, nullptr, nullptr);
  std::string path;
  if (count != 1 || !string_argument(env, args[0], &path))
    return nullptr;
  FileDescriptor parent;
  std::string leaf;
  if (!open_parent(env, path, &parent, &leaf))
    return nullptr;
  FileDescriptor file(openat(parent.get(), leaf.c_str(), O_RDONLY | O_NOFOLLOW | O_CLOEXEC));
  if (file.get() < 0) {
    throw_errno(env, "CONNECTOR_PATH_NOT_REGULAR_FILE", path);
    return nullptr;
  }
  struct stat status{};
  if (fstat(file.get(), &status) != 0 || !S_ISREG(status.st_mode)) {
    throw_error(env, "CONNECTOR_PATH_NOT_REGULAR_FILE", "CONNECTOR_PATH_NOT_REGULAR_FILE: " + path);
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

napi_value remove_owner_only_directory(napi_env env, napi_callback_info info) {
  napi_value args[5];
  size_t count = 5;
  napi_get_cb_info(env, info, &count, args, nullptr, nullptr);
  std::string path;
  uint64_t expected_dev = 0;
  uint64_t expected_ino = 0;
  uint64_t expected_parent_dev = 0;
  uint64_t expected_parent_ino = 0;
  if (count != 5 || !string_argument(env, args[0], &path) || !bigint_argument(env, args[1], &expected_dev) ||
      !bigint_argument(env, args[2], &expected_ino) || !bigint_argument(env, args[3], &expected_parent_dev) ||
      !bigint_argument(env, args[4], &expected_parent_ino))
    return nullptr;
  FileDescriptor parent;
  std::string leaf;
  if (!open_parent(env, path, &parent, &leaf))
    return nullptr;
  struct stat parent_status{};
  if (fstat(parent.get(), &parent_status) != 0 || static_cast<uint64_t>(parent_status.st_dev) != expected_parent_dev ||
      static_cast<uint64_t>(parent_status.st_ino) != expected_parent_ino) {
    throw_error(env, "CONNECTOR_PATH_CHANGED", "CONNECTOR_PATH_CHANGED: " + path);
    return nullptr;
  }
  FileDescriptor directory(openat(parent.get(), leaf.c_str(), O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC));
  if (directory.get() < 0) {
    throw_errno(env, "CONNECTOR_PATH_NOT_DIRECTORY", path);
    return nullptr;
  }
  struct stat status{};
  if (!owner_only_directory(env, directory.get(), path, false) || fstat(directory.get(), &status) != 0)
    return nullptr;
  if (static_cast<uint64_t>(status.st_dev) != expected_dev || static_cast<uint64_t>(status.st_ino) != expected_ino) {
    throw_error(env, "CONNECTOR_PATH_CHANGED", "CONNECTOR_PATH_CHANGED: " + path);
    return nullptr;
  }
  if (unlinkat(parent.get(), leaf.c_str(), AT_REMOVEDIR) != 0 || fsync(parent.get()) != 0) {
    throw_errno(env, "CONNECTOR_PATH_DELETE_FAILED", path);
    return nullptr;
  }
  napi_value result;
  napi_get_undefined(env, &result);
  return result;
}

napi_value remove_owner_only_scratch_directory(napi_env env, napi_callback_info info) {
  return remove_owner_only_directory(env, info);
}

} // namespace sapilume::secure_files

#endif
