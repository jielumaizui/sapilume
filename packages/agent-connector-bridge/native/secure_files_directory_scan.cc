#include "secure_files_directory_scan.h"

#include <memory>
#ifdef __APPLE__
#include <optional>
#include <string_view>
#include <sys/attr.h>
#include <sys/event.h>
#include <sys/mount.h>
#endif
#ifdef __linux__
#include <linux/magic.h>
#include <poll.h>
#include <sys/inotify.h>
#include <sys/vfs.h>
#endif

namespace sapilume::secure_files {

#ifndef _WIN32
bool append_posix_directory_page(napi_env env, napi_value result, DIR* stream, const std::string& path,
                                 uint32_t max_entries, uint32_t* index, bool owner_only, bool* complete) {
  for (uint32_t emitted = 0; emitted < 256;) {
    errno = 0;
    dirent* entry = readdir(stream);
    if (entry == nullptr) {
      if (errno != 0) {
        throw_errno(env, "CONNECTOR_PATH_NOT_DIRECTORY", path);
        return false;
      }
      *complete = true;
      return true;
    }
    const std::string leaf(entry->d_name);
    if (leaf == "." || leaf == "..")
      continue;
    if (owner_only && !leaf_name(leaf)) {
      throw_error(env, "CONNECTOR_PATH_INVALID", "directory contains a non-canonical leaf: " + path);
      return false;
    }
    if (*index >= max_entries) {
      throw_error(env, "CONNECTOR_PATH_LIMIT_EXCEEDED", "directory entry limit exceeded: " + path);
      return false;
    }
    napi_value value;
    const napi_status created = owner_only ? napi_create_string_utf8(env, leaf.data(), leaf.size(), &value)
                                           : napi_create_buffer_copy(env, leaf.size(), leaf.data(), nullptr, &value);
    if (created != napi_ok || napi_set_element(env, result, *index, value) != napi_ok) {
      throw_error(env, "CONNECTOR_PATH_INVALID", "directory entry result allocation failed: " + path);
      return false;
    }
    *index += 1;
    emitted += 1;
  }
  *complete = false;
  return true;
}

#endif

#ifdef _WIN32
// A listed Windows name may contain an unpaired UTF-16 unit. Preserve it when
// opening relative to the pinned directory instead of substituting U+FFFD.
bool directory_scan_windows_leaf(napi_env env, napi_value argument, std::wstring* output) {
  size_t length = 0;
  if (napi_get_value_string_utf16(env, argument, nullptr, 0, &length) != napi_ok || length == 0 ||
      length > kMaximumPathBytes) {
    throw_error(env, "CONNECTOR_PATH_INVALID", "expected one bounded directory entry name");
    return false;
  }
  std::vector<char16_t> buffer(length + 1);
  if (napi_get_value_string_utf16(env, argument, buffer.data(), buffer.size(), &length) != napi_ok)
    return false;
  output->assign(buffer.begin(), buffer.begin() + length);
  if (*output == L"." || *output == L".." || output->find_first_of(L"\\/:") != std::wstring::npos ||
      output->find(L'\0') != std::wstring::npos) {
    throw_error(env, "CONNECTOR_PATH_INVALID", "expected one directory entry name");
    return false;
  }
  return true;
}
#endif

namespace {

constexpr napi_type_tag kDirectoryScanTag{0x748d86c5e8b84647ULL, 0x9d96d8a80e4db184ULL};

#ifndef _WIN32
bool scan_leaf(const std::string& leaf) {
  return !leaf.empty() && leaf != "." && leaf != ".." && leaf.find('/') == std::string::npos &&
         leaf.find('\0') == std::string::npos;
}
#endif

bool open_scan_directory(napi_env env, napi_value* args, DirectoryScanHandle* parent, DirectoryScanHandle* output) {
  std::string name;
  if (!string_argument(env, args[0], &name))
    return false;
  output->path = parent == nullptr ? name : parent->path + "/" + name;
#ifdef _WIN32
  if (parent == nullptr) {
    if (!open_windows_directory(env, name, false, &output->directory))
      return false;
  } else {
    std::wstring leaf;
    if (!directory_scan_windows_leaf(env, args[0], &leaf) ||
        !nt_open(env, nt_create_file(), parent->directory.get(), leaf,
                 FILE_LIST_DIRECTORY | FILE_TRAVERSE | FILE_READ_ATTRIBUTES | SYNCHRONIZE, kFileOpen,
                 kFileDirectoryFile, output->path, "CONNECTOR_PATH_NOT_DIRECTORY", &output->directory))
      return false;
  }
  WindowsFileSnapshot snapshot{};
  return windows_expected_directory(env, output->directory.get(), output->path, args[1], args[2], &snapshot);
#else
  uint64_t expected_dev = 0;
  uint64_t expected_ino = 0;
  if (!bigint_argument(env, args[1], &expected_dev) || !bigint_argument(env, args[2], &expected_ino))
    return false;
  if (parent == nullptr) {
    if (!open_directory(env, name, false, &output->directory))
      return false;
  } else {
    if (!scan_leaf(name)) {
      throw_error(env, "CONNECTOR_PATH_INVALID", "expected one directory entry name");
      return false;
    }
    output->directory =
        FileDescriptor(openat(parent->directory.get(), name.c_str(), O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC));
    if (output->directory.get() < 0) {
      throw_errno(env, "CONNECTOR_PATH_NOT_DIRECTORY", output->path);
      return false;
    }
  }
  struct stat snapshot{};
  if (fstat(output->directory.get(), &snapshot) != 0) {
    throw_errno(env, "CONNECTOR_PATH_NOT_DIRECTORY", output->path);
    return false;
  }
  if (!S_ISDIR(snapshot.st_mode) || static_cast<uint64_t>(snapshot.st_dev) != expected_dev ||
      static_cast<uint64_t>(snapshot.st_ino) != expected_ino) {
    throw_error(env, "CONNECTOR_PATH_CHANGED", "directory identity changed: " + output->path);
    return false;
  }
  return true;
#endif
}

} // namespace

#ifdef __APPLE__
namespace {

struct HfsCatalogCut {
  struct FileIdAttribute {
    uint32_t length;
    uint64_t file_id;
  } __attribute__((packed));

  std::string directory;
  uint64_t file_id = 0;
  struct searchstate position{};
  bool started = false;

  static std::optional<HfsCatalogCut> begin(const DirectoryScanHandle& root) {
    struct statfs volume{};
    struct stat identity{};
    const int fd = root.directory.get();
    if (fstatfs(fd, &volume) != 0)
      return HfsCatalogCut{};
    if (std::string_view(volume.f_fstypename) != "hfs" || !(volume.f_flags & MNT_LOCAL))
      return std::nullopt;
    if (fstat(fd, &identity) != 0)
      return HfsCatalogCut{};

    // Bind to the open directory's volume and ID. Ask the filesystem for
    // that directory only; no other catalog entries leave the kernel.
    const uint64_t id = identity.st_ino;
    HfsCatalogCut cut{"/.vol/" + std::to_string(static_cast<uint32_t>(identity.st_dev)) + "/" + std::to_string(id), id};
    unsigned long matches = 0;
    cut.started = cut.search(SRCHFS_START, &cut.position, &matches) == EAGAIN;
    return cut;
  }

  bool changed() const {
    // An incomplete start leaves the entire absence cut unqualified.
    if (!started)
      return true;
    // Each check compares to the beginning of the scan, never to a previous
    // continuation. HFS returns EBUSY when the catalog write count differs.
    auto checkpoint = position;
    unsigned long matches = 0;
    const int result = search(0, &checkpoint, &matches);
    return result != 0 && result != EAGAIN;
  }

  int search(unsigned options, struct searchstate* checkpoint, unsigned long* matches) const {
    FileIdAttribute search_key{sizeof(FileIdAttribute), file_id}, output{};
    struct attrlist attributes{};
    attributes.bitmapcount = ATTR_BIT_MAP_COUNT;
    attributes.commonattr = ATTR_CMN_FILEID;
    struct fssearchblock request{};
    request.returnattrs = &attributes;
    request.returnbuffer = &output;
    request.returnbuffersize = sizeof(output);
    request.maxmatches = 1;
    request.timelimit.tv_usec = 1000;
    request.searchparams1 = &search_key;
    request.sizeofsearchparams1 = sizeof(search_key);
    request.searchparams2 = &search_key;
    request.sizeofsearchparams2 = sizeof(search_key);
    request.searchattrs = attributes;
    const int status = searchfs(directory.c_str(), &request, matches, 0, SRCHFS_MATCHDIRS | options, checkpoint);
    if (*matches != 0 && (*matches != 1 || output.length != sizeof(output) || output.file_id != file_id))
      return EINVAL;
    return status == -1 ? errno : status;
  }
};

} // namespace

// All borrowed directory descriptors of a scan share one queue. A positive
// event survives closing its descriptor; silence is never an absence proof.
struct DirectoryScanEvents {
  FileDescriptor queue{kqueue()};
  std::optional<HfsCatalogCut> catalog;
  bool dirty = false;
  explicit DirectoryScanEvents(const DirectoryScanHandle& root) : catalog(HfsCatalogCut::begin(root)) {
    if (queue.get() >= 0 && fcntl(queue.get(), F_SETFD, FD_CLOEXEC) < 0)
      queue = FileDescriptor();
  }

  bool saw_change() {
    if (!dirty) {
      struct kevent event{};
      const struct timespec now{};
      int result;
      do {
        result = kevent(queue.get(), nullptr, 0, &event, 1, &now);
      } while (result < 0 && errno == EINTR);
      dirty = result != 0;
    }
    return dirty;
  }
};
#endif

#ifdef __linux__
bool supports_inode_watches(const struct statfs& filesystem) {
  return filesystem.f_type == EXT4_SUPER_MAGIC || filesystem.f_type == XFS_SUPER_MAGIC ||
         filesystem.f_type == BTRFS_SUPER_MAGIC || filesystem.f_type == TMPFS_MAGIC;
}

struct DirectoryScanEvents {
  FileDescriptor queue;
  bool qualified = false;
  bool dirty = false;

  explicit DirectoryScanEvents(const DirectoryScanHandle& root) {
    struct statfs filesystem{};
    if (fstatfs(root.directory.get(), &filesystem) != 0) {
      dirty = true;
      return;
    }
    qualified = supports_inode_watches(filesystem);
    if (qualified) {
      queue = FileDescriptor(inotify_init1(IN_CLOEXEC | IN_NONBLOCK));
      dirty = queue.get() < 0;
    }
  }

  void watch(const DirectoryScanHandle& directory) {
    if (!qualified || dirty)
      return;
    struct statfs filesystem{};
    const int fd = directory.directory.get();
    if (fstatfs(fd, &filesystem) != 0 || !supports_inode_watches(filesystem)) {
      dirty = true;
      return;
    }
    // Anchor the mark to the open inode before enumerating it. The queue owns
    // marks for visited directories even after the traversal closes their fds.
    const std::string pinned = "/proc/self/fd/" + std::to_string(fd);
    constexpr uint32_t mask =
        IN_ONLYDIR | IN_CREATE | IN_DELETE | IN_MOVED_FROM | IN_MOVED_TO | IN_MOVE_SELF | IN_DELETE_SELF | IN_ATTRIB;
    int result;
    do {
      result = inotify_add_watch(queue.get(), pinned.c_str(), mask);
    } while (result < 0 && errno == EINTR);
    dirty = result < 0;
  }

  bool saw_change() {
    if (qualified && !dirty) {
      // Overflow, mark invalidation and filesystem events all invalidate the scan.
      struct pollfd ready{queue.get(), POLLIN, 0};
      int result;
      do {
        result = poll(&ready, 1, 0);
      } while (result < 0 && errno == EINTR);
      dirty = result != 0;
    }
    return dirty;
  }
};
#endif

napi_value watch_directory_scan(napi_env env, napi_callback_info info) {
  napi_value args[2];
  size_t count = 2;
  napi_get_cb_info(env, info, &count, args, nullptr, nullptr);
  if (count != 2) {
    throw_error(env, "CONNECTOR_DIRECTORY_SCAN_INVALID", "expected scan root and directory handles");
    return nullptr;
  }
  auto* root = directory_scan_handle(env, args[0]);
  if (root == nullptr)
    return nullptr;
  auto* current = directory_scan_handle(env, args[1]);
  if (current == nullptr)
    return nullptr;
#ifdef __APPLE__
  if (!root->events)
    root->events = std::make_shared<DirectoryScanEvents>(*root);
  auto& events = *root->events;
  if (current->events && current->events != root->events) {
    throw_error(env, "CONNECTOR_DIRECTORY_SCAN_INVALID", "directory belongs to another scan");
    return nullptr;
  }
  struct kevent entry{};
  EV_SET(&entry, current->directory.get(), EVFILT_VNODE, EV_ADD | EV_CLEAR,
         NOTE_WRITE | NOTE_LINK | NOTE_RENAME | NOTE_DELETE | NOTE_REVOKE, 0, nullptr);
  int status = -1;
  if (events.queue.get() >= 0) {
    do {
      status = kevent(events.queue.get(), &entry, 1, nullptr, 0, nullptr);
    } while (status < 0 && errno == EINTR);
  }
  if (status == 0) {
    current->events = root->events;
  } else if (events.queue.get() < 0 || (errno != ENOTSUP && errno != ENOSYS)) {
    throw_errno(env, "CONNECTOR_DIRECTORY_SCAN_WATCH_FAILED", current->path);
    return nullptr;
  }
  // Unsupported filters contribute no observations; the link checks still run.
#elif defined(__linux__)
  if (!root->events)
    root->events = std::make_shared<DirectoryScanEvents>(*root);
  root->events->watch(*current);
#endif
  napi_value result;
  napi_get_undefined(env, &result);
  return result;
}

napi_value directory_scan_saw_change(napi_env env, napi_callback_info info) {
  napi_value arg;
  size_t count = 1;
  napi_get_cb_info(env, info, &count, &arg, nullptr, nullptr);
  if (count != 1) {
    throw_error(env, "CONNECTOR_DIRECTORY_SCAN_INVALID", "expected scan root");
    return nullptr;
  }
  auto* root = directory_scan_handle(env, arg);
  if (root == nullptr)
    return nullptr;
  bool changed = false;
#ifdef __APPLE__
  if (root->events) {
    auto& events = *root->events;
    events.dirty = events.saw_change() || (events.catalog && events.catalog->changed());
    changed = events.dirty;
  }
#elif defined(__linux__)
  if (root->events)
    changed = root->events->saw_change();
#endif
  napi_value result;
  napi_get_boolean(env, changed, &result);
  return result;
}

DirectoryScanHandle::~DirectoryScanHandle() { close(); }

void DirectoryScanHandle::close() {
  if (closed)
    return;
  closed = true;
#ifdef __APPLE__
  if (events) {
    events->saw_change();
    events.reset();
  }
#elif defined(__linux__)
  events.reset();
#endif
#ifdef _WIN32
  directory = WindowsHandle();
#else
  if (stream != nullptr) {
    closedir(stream);
    stream = nullptr;
  }
  directory = FileDescriptor();
#endif
}

DirectoryScanHandle* directory_scan_handle(napi_env env, napi_value value, bool allow_closed) {
  bool tagged = false;
  void* pointer = nullptr;
  if (napi_check_object_type_tag(env, value, &kDirectoryScanTag, &tagged) != napi_ok || !tagged ||
      napi_unwrap(env, value, &pointer) != napi_ok || pointer == nullptr) {
    throw_error(env, "CONNECTOR_DIRECTORY_SCAN_INVALID", "expected an owned directory scan handle");
    return nullptr;
  }
  auto* handle = static_cast<DirectoryScanHandle*>(pointer);
  if (handle->closed && !allow_closed) {
    throw_error(env, "CONNECTOR_DIRECTORY_SCAN_CLOSED", "directory scan handle is closed");
    return nullptr;
  }
  return handle;
}

napi_value open_directory_scan(napi_env env, napi_callback_info info) {
  napi_value args[4];
  size_t count = 4;
  napi_get_cb_info(env, info, &count, args, nullptr, nullptr);
  if (count != 3 && count != 4) {
    throw_error(env, "CONNECTOR_PATH_INVALID", "expected a directory name, identity and optional parent handle");
    return nullptr;
  }
  DirectoryScanHandle* parent = count == 4 ? directory_scan_handle(env, args[3]) : nullptr;
  if (count == 4 && parent == nullptr)
    return nullptr;
  auto handle = std::make_unique<DirectoryScanHandle>();
  if (!open_scan_directory(env, args, parent, handle.get()))
    return nullptr;
  napi_value result;
  if (napi_create_object(env, &result) != napi_ok || napi_type_tag_object(env, result, &kDirectoryScanTag) != napi_ok ||
      napi_wrap(
          env, result, handle.get(),
          [](napi_env, void* pointer, void*) { delete static_cast<DirectoryScanHandle*>(pointer); }, nullptr,
          nullptr) != napi_ok) {
    throw_error(env, "CONNECTOR_DIRECTORY_SCAN_INVALID", "directory scan handle allocation failed");
    return nullptr;
  }
  handle.release();
  return result;
}

napi_value close_directory_scan(napi_env env, napi_callback_info info) {
  napi_value argument;
  size_t count = 1;
  napi_get_cb_info(env, info, &count, &argument, nullptr, nullptr);
  if (count != 1) {
    throw_error(env, "CONNECTOR_DIRECTORY_SCAN_INVALID", "expected one directory scan handle");
    return nullptr;
  }
  DirectoryScanHandle* handle = directory_scan_handle(env, argument, true);
  if (handle == nullptr)
    return nullptr;
  handle->close();
  napi_value result;
  napi_get_undefined(env, &result);
  return result;
}

napi_value directory_scan_change_time(napi_env env, napi_callback_info info) {
  napi_value argument;
  size_t count = 1;
  napi_get_cb_info(env, info, &count, &argument, nullptr, nullptr);
  if (count != 1) {
    throw_error(env, "CONNECTOR_DIRECTORY_SCAN_INVALID", "expected one directory scan handle");
    return nullptr;
  }
  DirectoryScanHandle* handle = directory_scan_handle(env, argument);
  if (handle == nullptr)
    return nullptr;
#ifdef _WIN32
  WindowsFileSnapshot snapshot{};
  if (!windows_snapshot(env, handle->directory.get(), handle->path, &snapshot))
    return nullptr;
  const uint64_t change = snapshot.change_ns;
#else
  struct stat snapshot{};
  if (fstat(handle->directory.get(), &snapshot) != 0) {
    throw_errno(env, "CONNECTOR_PATH_CHANGED", handle->path);
    return nullptr;
  }
  const uint64_t change = change_ns(snapshot);
#endif
  napi_value result;
  napi_create_bigint_uint64(env, change, &result);
  return result;
}

napi_value directory_scan_generation(napi_env env, napi_callback_info info) {
  napi_value argument;
  size_t count = 1;
  napi_get_cb_info(env, info, &count, &argument, nullptr, nullptr);
  if (count != 1) {
    throw_error(env, "CONNECTOR_DIRECTORY_SCAN_INVALID", "expected one directory scan handle");
    return nullptr;
  }
  DirectoryScanHandle* handle = directory_scan_handle(env, argument);
  if (handle == nullptr)
    return nullptr;
  napi_value result;
#ifdef __APPLE__
  struct attrlist attributes{};
  attributes.bitmapcount = ATTR_BIT_MAP_COUNT;
  attributes.commonattr = ATTR_CMN_RETURNED_ATTRS | ATTR_CMN_GEN_COUNT;
  struct Generation {
    uint32_t length;
    attribute_set_t returned;
    uint32_t value;
  } __attribute__((packed, aligned(4)));
  Generation generation{};
  if (fgetattrlist(handle->directory.get(), &attributes, &generation, sizeof(generation), FSOPT_ATTR_CMN_EXTENDED) !=
      0) {
    if (errno != ENOTSUP && errno != EINVAL) {
      throw_errno(env, "CONNECTOR_PATH_CHANGED", handle->path);
      return nullptr;
    }
  } else if ((generation.returned.commonattr & ATTR_CMN_GEN_COUNT) != 0) {
    if (generation.length < sizeof(generation)) {
      throw_error(env, "CONNECTOR_PATH_CHANGED", "truncated directory generation: " + handle->path);
      return nullptr;
    }
    if (generation.value != 0) {
      napi_create_uint32(env, generation.value, &result);
      return result;
    }
  }
#endif
  // Unsupported/invalid is not an unchanged-directory witness.
  napi_get_null(env, &result);
  return result;
}

napi_value directory_scan_recursive_generation(napi_env env, napi_callback_info info) {
  napi_value argument;
  size_t count = 1;
  napi_get_cb_info(env, info, &count, &argument, nullptr, nullptr);
  if (count != 1) {
    throw_error(env, "CONNECTOR_DIRECTORY_SCAN_INVALID", "expected one directory scan handle");
    return nullptr;
  }
  DirectoryScanHandle* handle = directory_scan_handle(env, argument);
  if (handle == nullptr)
    return nullptr;
  napi_value result;
#ifdef __APPLE__
  const int fd = handle->directory.get();
  struct statfs volume{};
  if (fstatfs(fd, &volume) != 0) {
    throw_errno(env, "CONNECTOR_PATH_CHANGED", handle->path);
    return nullptr;
  }
  if ((volume.f_flags & MNT_LOCAL) && std::string_view(volume.f_fstypename) == "apfs") {
    struct attrlist attributes{};
    attributes.bitmapcount = ATTR_BIT_MAP_COUNT;
    attributes.commonattr = ATTR_CMN_RETURNED_ATTRS;
    attributes.forkattr = ATTR_CMNEXT_RECURSIVE_GENCOUNT;
    struct Generation {
      uint32_t length;
      attribute_set_t returned;
      uint64_t value;
    } __attribute__((packed, aligned(4)));
    Generation generation{};
    if (fgetattrlist(fd, &attributes, &generation, sizeof(generation), FSOPT_ATTR_CMN_EXTENDED) != 0) {
      if (errno != ENOTSUP && errno != EINVAL) {
        throw_errno(env, "CONNECTOR_PATH_CHANGED", handle->path);
        return nullptr;
      }
    } else if ((generation.returned.forkattr & ATTR_CMNEXT_RECURSIVE_GENCOUNT) != 0) {
      if (generation.length < sizeof(generation)) {
        throw_error(env, "CONNECTOR_PATH_CHANGED", "truncated recursive directory generation: " + handle->path);
        return nullptr;
      }
      if (generation.value != 0) {
        napi_create_bigint_uint64(env, generation.value, &result);
        return result;
      }
    }
  }
#endif
  napi_get_null(env, &result);
  return result;
}

napi_value read_directory_scan_page(napi_env env, napi_callback_info info) {
  napi_value argument;
  size_t count = 1;
  napi_get_cb_info(env, info, &count, &argument, nullptr, nullptr);
  if (count != 1) {
    throw_error(env, "CONNECTOR_DIRECTORY_SCAN_INVALID", "expected one directory scan handle");
    return nullptr;
  }
  DirectoryScanHandle* handle = directory_scan_handle(env, argument);
  if (handle == nullptr)
    return nullptr;
  napi_value result;
  if (handle->complete) {
    napi_get_null(env, &result);
    return result;
  }
  if (napi_create_array(env, &result) != napi_ok)
    return nullptr;
  uint32_t index = 0;
#ifdef _WIN32
  if (!append_windows_directory_page(env, result, handle->directory.get(), !handle->started,
                                     &handle->enumeration_storage, handle->path, UINT32_MAX, &index, false,
                                     &handle->complete))
    return nullptr;
#else
  if (handle->stream == nullptr) {
    const int duplicate = dup(handle->directory.get());
    if (duplicate < 0) {
      throw_errno(env, "CONNECTOR_PATH_NOT_DIRECTORY", handle->path);
      return nullptr;
    }
    handle->stream = fdopendir(duplicate);
    if (handle->stream == nullptr) {
      const int error = errno;
      close(duplicate);
      errno = error;
      throw_errno(env, "CONNECTOR_PATH_NOT_DIRECTORY", handle->path);
      return nullptr;
    }
  }
  if (!append_posix_directory_page(env, result, handle->stream, handle->path, UINT32_MAX, &index, false,
                                   &handle->complete))
    return nullptr;
#endif
  handle->started = true;
  // A final nonempty POSIX page is returned before the next call reports EOF.
  if (handle->complete && index == 0)
    napi_get_null(env, &result);
  return result;
}

napi_value directory_scan_smb_mount(napi_env env, napi_callback_info info) {
  napi_value result;
#ifdef __APPLE__
  size_t count = 1;
  napi_value args[1];
  napi_get_cb_info(env, info, &count, args, nullptr, nullptr);
  if (count != 1) {
    throw_error(env, "CONNECTOR_PATH_INVALID", "expected a directory scan handle");
    return nullptr;
  }
  auto* handle = directory_scan_handle(env, args[0]);
  if (handle == nullptr)
    return nullptr;
  struct statfs mounted{};
  if (fstatfs(handle->directory.get(), &mounted) != 0) {
    throw_errno(env, "CONNECTOR_PATH_INVALID", handle->path);
    return nullptr;
  }
  if (std::string_view(mounted.f_fstypename) == "smbfs") {
    napi_value value;
    napi_create_object(env, &result);
    napi_create_string_utf8(env, mounted.f_mntfromname, NAPI_AUTO_LENGTH, &value);
    napi_set_named_property(env, result, "source", value);
    napi_create_string_utf8(env, mounted.f_mntonname, NAPI_AUTO_LENGTH, &value);
    napi_set_named_property(env, result, "path", value);
    return result;
  }
#else
  (void)info;
#endif
  napi_get_null(env, &result);
  return result;
}

napi_value stat_directory_scan_entry(napi_env env, napi_callback_info info) {
  napi_value args[2];
  size_t count = 2;
  napi_get_cb_info(env, info, &count, args, nullptr, nullptr);
  if (count != 2) {
    throw_error(env, "CONNECTOR_PATH_INVALID", "expected a directory scan handle and leaf name");
    return nullptr;
  }
  DirectoryScanHandle* handle = directory_scan_handle(env, args[0]);
  std::string name;
  if (handle == nullptr || !string_argument(env, args[1], &name))
    return nullptr;
  const std::string path = handle->path + "/" + name;
  const char* kind = "OTHER";
  uint64_t dev = 0, ino = 0, size = 0, mtime = 0, change = 0;
#ifdef _WIN32
  std::wstring leaf;
  WindowsHandle file;
  if (!directory_scan_windows_leaf(env, args[1], &leaf) ||
      !nt_open(env, nt_create_file(), handle->directory.get(), leaf, FILE_READ_ATTRIBUTES | SYNCHRONIZE, kFileOpen, 0,
               path, "CONNECTOR_PATH_INVALID", &file))
    return nullptr;
  FILE_ATTRIBUTE_TAG_INFO attributes{};
  if (!GetFileInformationByHandleEx(file.get(), FileAttributeTagInfo, &attributes, sizeof(attributes))) {
    throw_windows_error(env, "CONNECTOR_PATH_INVALID", path, GetLastError());
    return nullptr;
  }
  if ((attributes.FileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) == 0 && GetFileType(file.get()) == FILE_TYPE_DISK) {
    WindowsFileSnapshot snapshot{};
    if (!windows_snapshot(env, file.get(), path, &snapshot))
      return nullptr;
    kind = (attributes.FileAttributes & FILE_ATTRIBUTE_DIRECTORY) != 0 ? "DIRECTORY" : "FILE";
    dev = snapshot.dev;
    ino = snapshot.ino;
    size = snapshot.size;
    mtime = snapshot.mtime_ns;
    change = snapshot.change_ns;
  }
#else
  if (!scan_leaf(name)) {
    throw_error(env, "CONNECTOR_PATH_INVALID", "expected one directory entry name");
    return nullptr;
  }
  struct stat snapshot{};
  if (fstatat(handle->directory.get(), name.c_str(), &snapshot, AT_SYMLINK_NOFOLLOW) != 0) {
    throw_errno(env, "CONNECTOR_PATH_INVALID", path);
    return nullptr;
  }
  kind = S_ISDIR(snapshot.st_mode) ? "DIRECTORY" : S_ISREG(snapshot.st_mode) ? "FILE" : "OTHER";
  dev = static_cast<uint64_t>(snapshot.st_dev);
  ino = static_cast<uint64_t>(snapshot.st_ino);
  size = static_cast<uint64_t>(snapshot.st_size);
  mtime = mtime_ns(snapshot);
  change = change_ns(snapshot);
#endif
  napi_value result, value;
  napi_create_object(env, &result);
  napi_create_string_utf8(env, kind, NAPI_AUTO_LENGTH, &value);
  napi_set_named_property(env, result, "kind", value);
  napi_create_bigint_uint64(env, dev, &value);
  napi_set_named_property(env, result, "dev", value);
  napi_create_bigint_uint64(env, ino, &value);
  napi_set_named_property(env, result, "ino", value);
  napi_create_bigint_uint64(env, size, &value);
  napi_set_named_property(env, result, "size", value);
  napi_create_bigint_uint64(env, mtime, &value);
  napi_set_named_property(env, result, "mtimeNs", value);
  napi_create_bigint_uint64(env, change, &value);
  napi_set_named_property(env, result, "ctimeNs", value);
#ifdef __APPLE__
  napi_create_bigint_uint64(
      env, static_cast<uint64_t>(snapshot.st_birthtimespec.tv_sec) * 1000000000ULL + snapshot.st_birthtimespec.tv_nsec,
      &value);
  napi_set_named_property(env, result, "birthtimeNs", value);
#endif
  return result;
}

} // namespace sapilume::secure_files
