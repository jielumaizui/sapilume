#pragma once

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
#include <taskschd.h>
#include <winternl.h>
#endif

namespace sapilume::secure_files {

inline constexpr size_t kMaximumPathBytes = 32 * 1024;
inline constexpr size_t kMaximumContentBytes = 8 * 1024 * 1024;

// Validate before N-API string construction, which otherwise replaces malformed bytes.
inline bool valid_utf8_bytes(const std::string& input) {
  size_t offset = 0;
  while (offset < input.size()) {
    const auto lead = static_cast<unsigned char>(input[offset++]);
    if (lead <= 0x7f)
      continue;
    unsigned count = 0;
    uint32_t point = 0;
    uint32_t minimum = 0;
    if (lead >= 0xc2 && lead <= 0xdf) {
      count = 1;
      point = lead & 0x1f;
      minimum = 0x80;
    } else if (lead >= 0xe0 && lead <= 0xef) {
      count = 2;
      point = lead & 0x0f;
      minimum = 0x800;
    } else if (lead >= 0xf0 && lead <= 0xf4) {
      count = 3;
      point = lead & 0x07;
      minimum = 0x10000;
    } else
      return false;
    if (input.size() - offset < count)
      return false;
    for (unsigned index = 0; index < count; ++index) {
      const auto next = static_cast<unsigned char>(input[offset++]);
      if ((next & 0xc0) != 0x80)
        return false;
      point = (point << 6) | (next & 0x3f);
    }
    if (point < minimum || point > 0x10ffff || (point >= 0xd800 && point <= 0xdfff))
      return false;
  }
  return true;
}

inline void throw_error(napi_env env, const char* code, const std::string& message) {
  napi_throw_error(env, code, message.c_str());
}

inline bool bounded_utf8_argument(napi_env env, napi_value value, size_t maximum, std::string* output) {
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

inline bool string_argument(napi_env env, napi_value value, std::string* output) {
  return bounded_utf8_argument(env, value, kMaximumPathBytes, output);
}

inline napi_value windows_desktop_unavailable(napi_env env, napi_callback_info) {
  throw_error(env, "WINDOWS_DESKTOP_UNAVAILABLE", "Windows desktop lifecycle is unavailable on this host");
  return nullptr;
}

inline bool content_argument(napi_env env, napi_value value, std::string* output) {
  return bounded_utf8_argument(env, value, kMaximumContentBytes, output);
}

inline bool uint_argument(napi_env env, napi_value value, uint32_t* output) {
  if (napi_get_value_uint32(env, value, output) != napi_ok) {
    throw_error(env, "CONNECTOR_PATH_INVALID", "expected a byte limit");
    return false;
  }
  return true;
}

inline bool path_segments(const std::string& path, std::vector<std::string>* output) {
  if (path.empty())
    return false;
#ifndef _WIN32
  if (path.front() != '/')
    return false;
#if defined(__APPLE__)
  // macOS exposes these fixed system aliases as symlinks. Normalize only
  // these OS-owned prefixes before native no-follow admission; every
  // user-controlled component remains subject to the no-symlink policy.
  std::string normalized = path;
  if (normalized == "/var" || normalized.rfind("/var/", 0) == 0 || normalized == "/tmp" ||
      normalized.rfind("/tmp/", 0) == 0 || normalized == "/etc" || normalized.rfind("/etc/", 0) == 0) {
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
      if (segment == "." || segment == "..")
        return false;
      output->push_back(segment);
    }
    if (end == std::string::npos)
      break;
    start = end + 1;
  }
  return true;
#else
  return false;
#endif
}

inline bool leaf_name(const std::string& leaf) {
  if (leaf.empty() || leaf.size() > 255 || leaf == "." || leaf == ".." || leaf.back() == '.' || leaf.back() == ' ' ||
      leaf.find_first_of("\\\\/:*?\"<>|") != std::string::npos || leaf.find('\0') != std::string::npos)
    return false;
  std::string stem = leaf.substr(0, leaf.find('.'));
  std::transform(stem.begin(), stem.end(), stem.begin(),
                 [](unsigned char value) { return static_cast<char>(std::toupper(value)); });
  if (stem == "CON" || stem == "PRN" || stem == "AUX" || stem == "NUL")
    return false;
  if (stem.size() == 4 && (stem.rfind("COM", 0) == 0 || stem.rfind("LPT", 0) == 0) && stem[3] >= '1' && stem[3] <= '9')
    return false;
  return true;
}

inline std::string retained_complete_lines(const std::string& content, uint32_t retained_bytes) {
  const size_t start = content.size() > retained_bytes ? content.size() - retained_bytes : 0;
  const std::string retained = content.substr(start);
  const size_t first_newline = retained.find('\n');
  return first_newline == std::string::npos ? retained : retained.substr(first_newline + 1);
}

} // namespace sapilume::secure_files
