#include "secure_files_api.h"

#if defined(__APPLE__)

#include <Security/Security.h>

#include <limits>

namespace sapilume::secure_files {

namespace {

class SensitiveString {
public:
  ~SensitiveString() { std::fill(value.begin(), value.end(), '\0'); }
  std::string value;
};

class KeychainReference {
public:
  ~KeychainReference() {
    if (value_ != nullptr)
      CFRelease(value_);
  }
  SecKeychainRef get() const { return value_; }
  SecKeychainRef* out() { return &value_; }

private:
  SecKeychainRef value_ = nullptr;
};

class ItemReference {
public:
  ~ItemReference() {
    if (value_ != nullptr)
      CFRelease(value_);
  }
  SecKeychainItemRef get() const { return value_; }
  SecKeychainItemRef* out() { return &value_; }

private:
  SecKeychainItemRef value_ = nullptr;
};

class PasswordContent {
public:
  ~PasswordContent() {
    if (value_ != nullptr)
      SecKeychainItemFreeContent(nullptr, value_);
  }
  void* get() const { return value_; }
  void** out() { return &value_; }

private:
  void* value_ = nullptr;
};

bool arguments(napi_env env, napi_callback_info info, size_t expected, std::vector<napi_value>* values) {
  values->resize(expected);
  size_t count = expected;
  if (napi_get_cb_info(env, info, &count, values->data(), nullptr, nullptr) != napi_ok || count != expected) {
    throw_error(env, "MACOS_KEYCHAIN_INVALID", "macOS Keychain call received an invalid argument count");
    return false;
  }
  return true;
}

bool identifier(napi_env env, napi_value value, const char* name, std::string* output) {
  if (!string_argument(env, value, output))
    return false;
  if (output->empty() || output->find('\0') != std::string::npos ||
      output->size() > std::numeric_limits<UInt32>::max()) {
    throw_error(env, "MACOS_KEYCHAIN_INVALID", std::string(name) + " must be one non-empty bounded UTF-8 value");
    return false;
  }
  return true;
}

bool status_error(napi_env env, const char* code, const char* operation, OSStatus status) {
  std::string detail;
  if (CFStringRef message = SecCopyErrorMessageString(status, nullptr); message != nullptr) {
    const CFIndex maximum = CFStringGetMaximumSizeForEncoding(CFStringGetLength(message), kCFStringEncodingUTF8) + 1;
    std::vector<char> buffer(static_cast<size_t>(maximum));
    if (CFStringGetCString(message, buffer.data(), maximum, kCFStringEncodingUTF8))
      detail.assign(buffer.data());
    CFRelease(message);
  }
  throw_error(env, code,
              std::string(code) + ": " + operation + " failed (OSStatus " + std::to_string(status) +
                  (detail.empty() ? ")" : ": " + detail + ")"));
  return false;
}

bool open_keychain(napi_env env, const std::string& path, KeychainReference* owned, SecKeychainRef* selected) {
  if (path.empty()) {
    *selected = nullptr;
    return true;
  }
  if (path.find('\0') != std::string::npos || path.front() != '/' || path.size() > kMaximumPathBytes) {
    throw_error(env, "MACOS_KEYCHAIN_INVALID", "explicit Keychain path must be one bounded absolute path");
    return false;
  }
  const OSStatus status = SecKeychainOpen(path.c_str(), owned->out());
  if (status != errSecSuccess)
    return status_error(env, "MACOS_KEYCHAIN_OPEN_FAILED", "SecKeychainOpen", status);
  *selected = owned->get();
  return true;
}

OSStatus find_password(SecKeychainRef keychain, const std::string& service, const std::string& account,
                       UInt32* secret_length, PasswordContent* secret, ItemReference* item) {
  return SecKeychainFindGenericPassword(keychain, static_cast<UInt32>(service.size()), service.data(),
                                        static_cast<UInt32>(account.size()), account.data(), secret_length,
                                        secret->out(), item->out());
}

OSStatus find_item(SecKeychainRef keychain, const std::string& service, const std::string& account,
                   ItemReference* item) {
  return SecKeychainFindGenericPassword(keychain, static_cast<UInt32>(service.size()), service.data(),
                                        static_cast<UInt32>(account.size()), account.data(), nullptr, nullptr,
                                        item->out());
}

} // namespace

napi_value macos_read_credential(napi_env env, napi_callback_info info) {
  std::vector<napi_value> values;
  if (!arguments(env, info, 3, &values))
    return nullptr;
  std::string service;
  std::string account;
  std::string keychain_path;
  if (!identifier(env, values[0], "credential service", &service) ||
      !identifier(env, values[1], "credential account", &account) || !string_argument(env, values[2], &keychain_path))
    return nullptr;
  KeychainReference owned;
  SecKeychainRef keychain = nullptr;
  if (!open_keychain(env, keychain_path, &owned, &keychain))
    return nullptr;
  UInt32 secret_length = 0;
  PasswordContent secret;
  ItemReference item;
  const OSStatus status = find_password(keychain, service, account, &secret_length, &secret, &item);
  if (status == errSecItemNotFound) {
    napi_value result;
    napi_get_null(env, &result);
    return result;
  }
  if (status != errSecSuccess)
    return status_error(env, "MACOS_KEYCHAIN_READ_FAILED", "SecKeychainFindGenericPassword", status), nullptr;
  napi_value result;
  if (napi_create_string_utf8(env, static_cast<const char*>(secret.get()), secret_length, &result) != napi_ok) {
    throw_error(env, "MACOS_KEYCHAIN_INVALID", "Keychain credential is not valid UTF-8");
    return nullptr;
  }
  return result;
}

napi_value macos_create_credential(napi_env env, napi_callback_info info) {
  std::vector<napi_value> values;
  if (!arguments(env, info, 4, &values))
    return nullptr;
  std::string service;
  std::string account;
  SensitiveString secret;
  std::string keychain_path;
  if (!identifier(env, values[0], "credential service", &service) ||
      !identifier(env, values[1], "credential account", &account) || !content_argument(env, values[2], &secret.value) ||
      !string_argument(env, values[3], &keychain_path))
    return nullptr;
  if (secret.value.empty() || secret.value.find('\0') != std::string::npos ||
      secret.value.size() > std::numeric_limits<UInt32>::max()) {
    throw_error(env, "MACOS_KEYCHAIN_INVALID", "credential secret must be one non-empty bounded UTF-8 value");
    return nullptr;
  }
  KeychainReference owned;
  SecKeychainRef keychain = nullptr;
  if (!open_keychain(env, keychain_path, &owned, &keychain))
    return nullptr;
  ItemReference created;
  const OSStatus status = SecKeychainAddGenericPassword(
      keychain, static_cast<UInt32>(service.size()), service.data(), static_cast<UInt32>(account.size()),
      account.data(), static_cast<UInt32>(secret.value.size()), secret.value.data(), created.out());
  if (status == errSecDuplicateItem) {
    throw_error(env, "SECURE_CREDENTIAL_ALREADY_EXISTS", "SECURE_CREDENTIAL_ALREADY_EXISTS");
    return nullptr;
  }
  if (status != errSecSuccess)
    return status_error(env, "MACOS_KEYCHAIN_CREATE_FAILED", "SecKeychainAddGenericPassword", status), nullptr;

  UInt32 observed_length = 0;
  PasswordContent observed;
  ItemReference observed_item;
  const OSStatus read_status = find_password(keychain, service, account, &observed_length, &observed, &observed_item);
  const bool same = read_status == errSecSuccess && observed_length == secret.value.size() &&
                    (observed_length == 0 || std::memcmp(observed.get(), secret.value.data(), observed_length) == 0);
  if (!same) {
    const OSStatus cleanup_status = SecKeychainItemDelete(created.get());
    if (cleanup_status != errSecSuccess) {
      throw_error(env, "SECURE_CREDENTIAL_VERIFICATION_FAILED",
                  "credential round-trip verification failed and the unverified Keychain item could not be removed");
      return nullptr;
    }
    if (read_status != errSecSuccess)
      return status_error(env, "SECURE_CREDENTIAL_VERIFICATION_FAILED", "credential round-trip read", read_status),
             nullptr;
    throw_error(env, "SECURE_CREDENTIAL_VERIFICATION_FAILED", "credential round-trip verification failed after create");
    return nullptr;
  }
  napi_value result;
  napi_get_undefined(env, &result);
  return result;
}

napi_value macos_delete_credential(napi_env env, napi_callback_info info) {
  std::vector<napi_value> values;
  if (!arguments(env, info, 3, &values))
    return nullptr;
  std::string service;
  std::string account;
  std::string keychain_path;
  if (!identifier(env, values[0], "credential service", &service) ||
      !identifier(env, values[1], "credential account", &account) || !string_argument(env, values[2], &keychain_path))
    return nullptr;
  KeychainReference owned;
  SecKeychainRef keychain = nullptr;
  if (!open_keychain(env, keychain_path, &owned, &keychain))
    return nullptr;
  ItemReference item;
  const OSStatus status = find_item(keychain, service, account, &item);
  if (status == errSecItemNotFound) {
    napi_value result;
    napi_get_undefined(env, &result);
    return result;
  }
  if (status != errSecSuccess)
    return status_error(env, "MACOS_KEYCHAIN_DELETE_FAILED", "credential lookup before delete", status), nullptr;
  const OSStatus delete_status = SecKeychainItemDelete(item.get());
  if (delete_status != errSecSuccess)
    return status_error(env, "MACOS_KEYCHAIN_DELETE_FAILED", "SecKeychainItemDelete", delete_status), nullptr;
  ItemReference remaining;
  const OSStatus verify_status = find_item(keychain, service, account, &remaining);
  if (verify_status == errSecSuccess) {
    throw_error(env, "MACOS_KEYCHAIN_DELETE_FAILED", "credential remained after delete");
    return nullptr;
  }
  if (verify_status != errSecItemNotFound)
    return status_error(env, "MACOS_KEYCHAIN_DELETE_FAILED", "credential lookup after delete", verify_status), nullptr;
  napi_value result;
  napi_get_undefined(env, &result);
  return result;
}

} // namespace sapilume::secure_files

#else

namespace sapilume::secure_files {

napi_value macos_keychain_unavailable(napi_env env, napi_callback_info) {
  throw_error(env, "MACOS_KEYCHAIN_UNAVAILABLE", "macOS Keychain is unavailable on this host");
  return nullptr;
}

} // namespace sapilume::secure_files

#endif
