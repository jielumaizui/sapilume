#include "secure_files_api.h"

#if defined(__APPLE__)

#include <Security/Security.h>
#include <Security/cssmapi.h>
#include <Security/cssmapple.h>

#include <mach-o/dyld.h>

#include <cstdlib>
#include <cstring>
#include <limits.h>
#include <limits>
#include <mutex>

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

class AccessReference {
public:
  ~AccessReference() {
    if (value_ != nullptr)
      CFRelease(value_);
  }
  SecAccessRef get() const { return value_; }
  SecAccessRef* out() { return &value_; }

private:
  SecAccessRef value_ = nullptr;
};

class ArrayReference {
public:
  ~ArrayReference() {
    if (value_ != nullptr)
      CFRelease(value_);
  }
  CFMutableArrayRef get() const { return value_; }
  bool create() {
    value_ = CFArrayCreateMutable(kCFAllocatorDefault, 0, &kCFTypeArrayCallBacks);
    return value_ != nullptr;
  }

private:
  CFMutableArrayRef value_ = nullptr;
};

class StringReference {
public:
  ~StringReference() {
    if (value_ != nullptr)
      CFRelease(value_);
  }
  CFStringRef get() const { return value_; }
  bool create(const std::string& value) {
    value_ = CFStringCreateWithBytes(kCFAllocatorDefault, reinterpret_cast<const UInt8*>(value.data()),
                                     static_cast<CFIndex>(value.size()), kCFStringEncodingUTF8, false);
    return value_ != nullptr;
  }

private:
  CFStringRef value_ = nullptr;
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

std::mutex keychain_interaction_mutex;

class NonInteractiveKeychainCall {
public:
  NonInteractiveKeychainCall() : lock_(keychain_interaction_mutex) {}
  ~NonInteractiveKeychainCall() {
    if (armed_)
      SecKeychainSetUserInteractionAllowed(previous_);
  }
  bool begin(napi_env env) {
    OSStatus status = SecKeychainGetUserInteractionAllowed(&previous_);
    if (status == errSecSuccess)
      status = SecKeychainSetUserInteractionAllowed(false);
    if (status != errSecSuccess) {
      throw_error(env, "MACOS_KEYCHAIN_INTERACTION_POLICY_FAILED",
                  "could not disable interactive Keychain authorization (OSStatus " + std::to_string(status) + ")");
      return false;
    }
    armed_ = true;
    return true;
  }

private:
  std::unique_lock<std::mutex> lock_;
  Boolean previous_ = true;
  bool armed_ = false;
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

bool status_error(napi_env env, const char* code, const char* operation, OSStatus status);
constexpr char kDeleteOutcomeUnconfirmed[] = "MACOS_KEYCHAIN_DELETE_OUTCOME_UNCONFIRMED";

// File Keychain deletion removes both the password record and its storage key.
// Keep those FileDL writes in one transaction; a killed caller must not publish
// only the first deletion. Other native providers retain their own semantics.
class FileKeychainDeleteTransaction {
public:
  ~FileKeychainDeleteTransaction() {
    if (!active_)
      return;
    if (!settled_ && CSSM_DL_PassThrough(handle_, CSSM_APPLEFILEDL_ROLLBACK, nullptr, nullptr) != CSSM_OK)
      return; // Do not enable autocommit over unconfirmed staged writes.
    CSSM_DL_PassThrough(handle_, CSSM_APPLEFILEDL_TOGGLE_AUTOCOMMIT,
                        reinterpret_cast<const void*>(static_cast<uintptr_t>(CSSM_TRUE)), nullptr);
  }

  bool begin(napi_env env, SecKeychainItemRef item) {
    CSSM_DL_DB_HANDLE outer{};
    CSSM_SUBSERVICE_UID provider{};
    OSStatus status = SecKeychainItemGetDLDBHandle(item, &outer);
    if (status != errSecSuccess)
      return status_error(env, "MACOS_KEYCHAIN_DELETE_FAILED", "credential provider handle", status);
    CSSM_RETURN result = CSSM_GetSubserviceUIDFromHandle(outer.DLHandle, &provider);
    if (result != CSSM_OK)
      return failure(env, "credential provider identity", result);
    if (std::memcmp(&provider.Guid, &gGuidAppleCSPDL, sizeof(CSSM_GUID)) != 0)
      return true;
    result = CSSM_DL_PassThrough(outer, CSSM_APPLECSPDL_DB_GET_HANDLE, nullptr, reinterpret_cast<void**>(&handle_));
    if (result != CSSM_OK)
      return failure(env, "underlying credential FileDL handle", result);
    result = CSSM_GetSubserviceUIDFromHandle(handle_.DLHandle, &provider);
    if (result != CSSM_OK)
      return failure(env, "underlying credential provider identity", result);
    if (std::memcmp(&provider.Guid, &gGuidAppleFileDL, sizeof(CSSM_GUID)) != 0) {
      throw_error(env, "MACOS_KEYCHAIN_DELETE_FAILED", "credential FileDL provider differs");
      return false;
    }
    CSSM_BOOL previous = CSSM_FALSE;
    result =
        CSSM_DL_PassThrough(handle_, CSSM_APPLEFILEDL_TOGGLE_AUTOCOMMIT, nullptr, reinterpret_cast<void**>(&previous));
    if (result != CSSM_OK)
      return failure(env, "begin credential delete transaction", result);
    if (previous != CSSM_TRUE) {
      throw_error(env, "MACOS_KEYCHAIN_DELETE_FAILED", "credential delete cannot own an existing transaction");
      return false;
    }
    active_ = true;
    return true;
  }

  bool finish(napi_env env, bool commit) {
    if (!active_)
      return true;
    const CSSM_RETURN result =
        CSSM_DL_PassThrough(handle_, commit ? CSSM_APPLEFILEDL_COMMIT : CSSM_APPLEFILEDL_ROLLBACK, nullptr, nullptr);
    settled_ = result == CSSM_OK;
    if (!settled_ && commit) {
      const CSSM_RETURN rollback = CSSM_DL_PassThrough(handle_, CSSM_APPLEFILEDL_ROLLBACK, nullptr, nullptr);
      if (rollback != CSSM_OK)
        return status_error(env, kDeleteOutcomeUnconfirmed, "rollback failed credential delete commit", rollback);
      settled_ = true;
    }
    if (!settled_)
      return status_error(env, kDeleteOutcomeUnconfirmed, "rollback credential delete", result);
    const CSSM_RETURN restored =
        CSSM_DL_PassThrough(handle_, CSSM_APPLEFILEDL_TOGGLE_AUTOCOMMIT,
                            reinterpret_cast<const void*>(static_cast<uintptr_t>(CSSM_TRUE)), nullptr);
    if (restored != CSSM_OK)
      return status_error(env, commit ? kDeleteOutcomeUnconfirmed : "MACOS_KEYCHAIN_DELETE_FAILED",
                          "restore credential autocommit", restored);
    active_ = false;
    return result == CSSM_OK || status_error(env, kDeleteOutcomeUnconfirmed, "commit credential delete", result);
  }

  bool active() const { return active_; }

private:
  static bool failure(napi_env env, const char* operation, CSSM_RETURN status) {
    return status_error(env, "MACOS_KEYCHAIN_DELETE_FAILED", operation, static_cast<OSStatus>(status));
  }
  CSSM_DL_DB_HANDLE handle_{};
  bool active_ = false;
  bool settled_ = false;
};

bool canonical_executable_path(const std::string& input, std::string* output) {
  if (input.empty() || input.front() != '/' || input.find('\0') != std::string::npos ||
      input.size() > kMaximumPathBytes)
    return false;
  std::vector<char> resolved(PATH_MAX + 1);
  if (realpath(input.c_str(), resolved.data()) == nullptr)
    return false;
  struct stat metadata{};
  if (lstat(resolved.data(), &metadata) != 0 || !S_ISREG(metadata.st_mode))
    return false;
  output->assign(resolved.data());
  return output->size() <= kMaximumPathBytes;
}

bool trusted_application_paths(napi_env env, napi_value value, std::vector<std::string>* output) {
  bool is_array = false;
  uint32_t count = 0;
  if (napi_is_array(env, value, &is_array) != napi_ok || !is_array ||
      napi_get_array_length(env, value, &count) != napi_ok || count < 1 || count > 8) {
    throw_error(env, "MACOS_KEYCHAIN_ACCESS_INVALID",
                "trusted application paths must contain one to eight executable paths");
    return false;
  }
  for (uint32_t index = 0; index < count; ++index) {
    napi_value element;
    std::string path;
    std::string canonical;
    if (napi_get_element(env, value, index, &element) != napi_ok || !string_argument(env, element, &path) ||
        !canonical_executable_path(path, &canonical)) {
      throw_error(env, "MACOS_KEYCHAIN_ACCESS_INVALID",
                  "trusted application path must resolve to one regular executable");
      return false;
    }
    output->push_back(std::move(canonical));
  }
  std::sort(output->begin(), output->end());
  output->erase(std::unique(output->begin(), output->end()), output->end());
  return !output->empty();
}

bool current_executable_path(std::string* output) {
  uint32_t bytes = 0;
  if (_NSGetExecutablePath(nullptr, &bytes) != -1 || bytes == 0 || bytes > kMaximumPathBytes)
    return false;
  std::vector<char> path(bytes);
  if (_NSGetExecutablePath(path.data(), &bytes) != 0)
    return false;
  return canonical_executable_path(path.data(), output);
}

bool create_access(napi_env env, const std::string& service, const std::vector<std::string>& paths,
                   AccessReference* access) {
  ArrayReference applications;
  StringReference descriptor;
  if (!applications.create() || !descriptor.create(service)) {
    throw_error(env, "MACOS_KEYCHAIN_ACCESS_FAILED", "could not allocate the Keychain access policy");
    return false;
  }
  for (const std::string& path : paths) {
    SecTrustedApplicationRef application = nullptr;
    const OSStatus status = SecTrustedApplicationCreateFromPath(path.c_str(), &application);
    if (status != errSecSuccess)
      return status_error(env, "MACOS_KEYCHAIN_ACCESS_FAILED", "SecTrustedApplicationCreateFromPath", status);
    CFArrayAppendValue(applications.get(), application);
    CFRelease(application);
  }
  const OSStatus status = SecAccessCreate(descriptor.get(), applications.get(), access->out());
  if (status != errSecSuccess)
    return status_error(env, "MACOS_KEYCHAIN_ACCESS_FAILED", "SecAccessCreate", status);
  return true;
}

bool copy_trusted_application_paths(napi_env env, SecKeychainItemRef item, std::vector<std::string>* output) {
  AccessReference access;
  OSStatus status = SecKeychainItemCopyAccess(item, access.out());
  if (status != errSecSuccess)
    return status_error(env, "MACOS_KEYCHAIN_ACCESS_FAILED", "SecKeychainItemCopyAccess", status);
  CFArrayRef acls = nullptr;
  status = SecAccessCopyACLList(access.get(), &acls);
  if (status != errSecSuccess)
    return status_error(env, "MACOS_KEYCHAIN_ACCESS_FAILED", "SecAccessCopyACLList", status);
  for (CFIndex index = 0; index < CFArrayGetCount(acls); ++index) {
    CFArrayRef applications = nullptr;
    CFStringRef description = nullptr;
    SecKeychainPromptSelector selector = 0;
    status = SecACLCopyContents(reinterpret_cast<SecACLRef>(const_cast<void*>(CFArrayGetValueAtIndex(acls, index))),
                                &applications, &description, &selector);
    if (description != nullptr)
      CFRelease(description);
    if (status != errSecSuccess) {
      if (applications != nullptr)
        CFRelease(applications);
      CFRelease(acls);
      return status_error(env, "MACOS_KEYCHAIN_ACCESS_FAILED", "SecACLCopyContents", status);
    }
    if (applications != nullptr) {
      for (CFIndex application_index = 0; application_index < CFArrayGetCount(applications); ++application_index) {
        CFDataRef data = nullptr;
        status = SecTrustedApplicationCopyData(reinterpret_cast<SecTrustedApplicationRef>(const_cast<void*>(
                                                   CFArrayGetValueAtIndex(applications, application_index))),
                                               &data);
        if (status != errSecSuccess) {
          CFRelease(applications);
          CFRelease(acls);
          return status_error(env, "MACOS_KEYCHAIN_ACCESS_FAILED", "SecTrustedApplicationCopyData", status);
        }
        const UInt8* bytes = CFDataGetBytePtr(data);
        CFIndex length = CFDataGetLength(data);
        if (length > 0 && bytes[length - 1] == 0)
          --length;
        std::string path(reinterpret_cast<const char*>(bytes), static_cast<size_t>(length));
        CFRelease(data);
        std::string canonical;
        if (path.empty() || path.front() != '/' || path.find('\0') != std::string::npos ||
            path.size() > kMaximumPathBytes) {
          CFRelease(applications);
          CFRelease(acls);
          throw_error(env, "MACOS_KEYCHAIN_ACCESS_FAILED", "Keychain contains an invalid trusted application path");
          return false;
        }
        output->push_back(canonical_executable_path(path, &canonical) ? std::move(canonical) : std::move(path));
      }
      CFRelease(applications);
    }
  }
  CFRelease(acls);
  std::sort(output->begin(), output->end());
  output->erase(std::unique(output->begin(), output->end()), output->end());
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

OSStatus create_password_item(SecKeychainRef keychain, const std::string& service, const std::string& account,
                              const std::string& secret, SecAccessRef access, ItemReference* created) {
  SecKeychainAttribute attributes[] = {
      {kSecServiceItemAttr, static_cast<UInt32>(service.size()), const_cast<char*>(service.data())},
      {kSecAccountItemAttr, static_cast<UInt32>(account.size()), const_cast<char*>(account.data())},
  };
  SecKeychainAttributeList attribute_list = {2, attributes};
  return SecKeychainItemCreateFromContent(kSecGenericPasswordItemClass, &attribute_list,
                                          static_cast<UInt32>(secret.size()), secret.data(), keychain, access,
                                          created->out());
}

bool access_is_current(napi_env env, SecKeychainItemRef item, const std::vector<std::string>& expected, bool* result) {
  std::vector<std::string> actual;
  if (!copy_trusted_application_paths(env, item, &actual))
    return false;
  *result = actual == expected;
  return true;
}

} // namespace

napi_value macos_has_credential(napi_env env, napi_callback_info info) {
  std::vector<napi_value> values;
  if (!arguments(env, info, 3, &values))
    return nullptr;
  std::string service;
  std::string account;
  std::string keychain_path;
  if (!identifier(env, values[0], "credential service", &service) ||
      !identifier(env, values[1], "credential account", &account) || !string_argument(env, values[2], &keychain_path))
    return nullptr;
  NonInteractiveKeychainCall interaction;
  if (!interaction.begin(env))
    return nullptr;
  KeychainReference owned;
  SecKeychainRef keychain = nullptr;
  if (!open_keychain(env, keychain_path, &owned, &keychain))
    return nullptr;
  ItemReference item;
  const OSStatus status = find_item(keychain, service, account, &item);
  if (status != errSecSuccess && status != errSecItemNotFound)
    return status_error(env, "MACOS_KEYCHAIN_INSPECT_FAILED", "credential metadata lookup", status), nullptr;
  napi_value result;
  napi_get_boolean(env, status == errSecSuccess, &result);
  return result;
}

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
  NonInteractiveKeychainCall interaction;
  if (!interaction.begin(env))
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
  if (!arguments(env, info, 5, &values))
    return nullptr;
  std::string service;
  std::string account;
  SensitiveString secret;
  std::string keychain_path;
  std::vector<std::string> trusted_paths;
  if (!identifier(env, values[0], "credential service", &service) ||
      !identifier(env, values[1], "credential account", &account) || !content_argument(env, values[2], &secret.value) ||
      !string_argument(env, values[3], &keychain_path) || !trusted_application_paths(env, values[4], &trusted_paths))
    return nullptr;
  if (secret.value.empty() || secret.value.find('\0') != std::string::npos ||
      secret.value.size() > std::numeric_limits<UInt32>::max()) {
    throw_error(env, "MACOS_KEYCHAIN_INVALID", "credential secret must be one non-empty bounded UTF-8 value");
    return nullptr;
  }
  NonInteractiveKeychainCall interaction;
  if (!interaction.begin(env))
    return nullptr;
  KeychainReference owned;
  SecKeychainRef keychain = nullptr;
  if (!open_keychain(env, keychain_path, &owned, &keychain))
    return nullptr;
  ItemReference existing;
  const OSStatus existing_status = find_item(keychain, service, account, &existing);
  if (existing_status == errSecSuccess) {
    throw_error(env, "SECURE_CREDENTIAL_ALREADY_EXISTS", "SECURE_CREDENTIAL_ALREADY_EXISTS");
    return nullptr;
  }
  if (existing_status != errSecItemNotFound)
    return status_error(env, "MACOS_KEYCHAIN_CREATE_FAILED", "credential duplicate lookup", existing_status), nullptr;
  AccessReference access;
  if (!create_access(env, service, trusted_paths, &access))
    return nullptr;
  ItemReference created;
  const OSStatus status = create_password_item(keychain, service, account, secret.value, access.get(), &created);
  if (status == errSecDuplicateItem) {
    throw_error(env, "SECURE_CREDENTIAL_ALREADY_EXISTS", "SECURE_CREDENTIAL_ALREADY_EXISTS");
    return nullptr;
  }
  if (status != errSecSuccess)
    return status_error(env, "MACOS_KEYCHAIN_CREATE_FAILED", "SecKeychainItemCreateFromContent", status), nullptr;

  ItemReference observed_item;
  bool access_current = false;
  const OSStatus read_status = find_item(keychain, service, account, &observed_item);
  const bool access_checked =
      read_status == errSecSuccess && access_is_current(env, observed_item.get(), trusted_paths, &access_current);
  const bool verified = access_checked && access_current;
  if (!verified) {
    const OSStatus cleanup_status = SecKeychainItemDelete(created.get());
    if (cleanup_status != errSecSuccess) {
      throw_error(env, "SECURE_CREDENTIAL_VERIFICATION_FAILED",
                  "credential metadata verification failed and the unverified Keychain item could not be removed");
      return nullptr;
    }
    if (read_status != errSecSuccess)
      return status_error(env, "SECURE_CREDENTIAL_VERIFICATION_FAILED", "credential metadata verification",
                          read_status),
             nullptr;
    if (!access_checked)
      return nullptr;
    throw_error(env, "SECURE_CREDENTIAL_VERIFICATION_FAILED", "credential access verification failed after create");
    return nullptr;
  }
  napi_value result;
  napi_get_undefined(env, &result);
  return result;
}

napi_value macos_credential_access_is_current(napi_env env, napi_callback_info info) {
  std::vector<napi_value> values;
  if (!arguments(env, info, 4, &values))
    return nullptr;
  std::string service;
  std::string account;
  std::string keychain_path;
  std::vector<std::string> trusted_paths;
  if (!identifier(env, values[0], "credential service", &service) ||
      !identifier(env, values[1], "credential account", &account) || !string_argument(env, values[2], &keychain_path) ||
      !trusted_application_paths(env, values[3], &trusted_paths))
    return nullptr;
  NonInteractiveKeychainCall interaction;
  if (!interaction.begin(env))
    return nullptr;
  KeychainReference owned;
  SecKeychainRef keychain = nullptr;
  if (!open_keychain(env, keychain_path, &owned, &keychain))
    return nullptr;
  ItemReference item;
  const OSStatus status = find_item(keychain, service, account, &item);
  if (status == errSecItemNotFound) {
    napi_value result;
    napi_get_boolean(env, false, &result);
    return result;
  }
  if (status != errSecSuccess)
    return status_error(env, "MACOS_KEYCHAIN_ACCESS_FAILED", "credential access lookup", status), nullptr;
  bool current = false;
  if (!access_is_current(env, item.get(), trusted_paths, &current))
    return nullptr;
  napi_value result;
  napi_get_boolean(env, current, &result);
  return result;
}

napi_value macos_repair_credential_access(napi_env env, napi_callback_info info) {
  std::vector<napi_value> values;
  if (!arguments(env, info, 4, &values))
    return nullptr;
  std::string service;
  std::string account;
  std::string keychain_path;
  std::vector<std::string> trusted_paths;
  if (!identifier(env, values[0], "credential service", &service) ||
      !identifier(env, values[1], "credential account", &account) || !string_argument(env, values[2], &keychain_path) ||
      !trusted_application_paths(env, values[3], &trusted_paths))
    return nullptr;
  NonInteractiveKeychainCall interaction;
  if (!interaction.begin(env))
    return nullptr;
  KeychainReference owned;
  SecKeychainRef keychain = nullptr;
  if (!open_keychain(env, keychain_path, &owned, &keychain))
    return nullptr;
  ItemReference item;
  const OSStatus status = find_item(keychain, service, account, &item);
  if (status == errSecItemNotFound) {
    throw_error(env, "MACOS_KEYCHAIN_ACCESS_FAILED", "credential access repair requires an existing item");
    return nullptr;
  }
  if (status != errSecSuccess)
    return status_error(env, "MACOS_KEYCHAIN_ACCESS_FAILED", "credential access repair lookup", status), nullptr;
  std::vector<std::string> current_paths;
  std::string caller;
  if (!copy_trusted_application_paths(env, item.get(), &current_paths))
    return nullptr;
  if (!current_executable_path(&caller)) {
    throw_error(env, "MACOS_KEYCHAIN_ACCESS_FAILED", "current credential caller executable cannot be resolved");
    return nullptr;
  }
  if (!std::binary_search(current_paths.begin(), current_paths.end(), caller)) {
    throw_error(env, "MACOS_KEYCHAIN_ACCESS_REPAIR_REQUIRES_TRUSTED_CALLER",
                "refusing to request interactive Keychain authorization for an untrusted credential caller");
    return nullptr;
  }
  if (current_paths == trusted_paths) {
    napi_value result;
    napi_get_undefined(env, &result);
    return result;
  }
  UInt32 secret_length = 0;
  PasswordContent secret_content;
  ItemReference secret_item;
  const OSStatus read_status = find_password(keychain, service, account, &secret_length, &secret_content, &secret_item);
  if (read_status != errSecSuccess)
    return status_error(env, "MACOS_KEYCHAIN_ACCESS_FAILED", "non-interactive credential read before access repair",
                        read_status),
           nullptr;
  SensitiveString secret;
  secret.value.assign(static_cast<const char*>(secret_content.get()), secret_length);
  std::fill_n(static_cast<char*>(secret_content.get()), secret_length, '\0');
  AccessReference replacement_access;
  AccessReference rollback_access;
  if (!create_access(env, service, trusted_paths, &replacement_access) ||
      !create_access(env, service, current_paths, &rollback_access))
    return nullptr;
  const OSStatus delete_status = SecKeychainItemDelete(item.get());
  if (delete_status != errSecSuccess)
    return status_error(env, "MACOS_KEYCHAIN_ACCESS_FAILED", "credential delete before access replacement",
                        delete_status),
           nullptr;
  ItemReference replacement;
  const OSStatus replacement_status =
      create_password_item(keychain, service, account, secret.value, replacement_access.get(), &replacement);
  if (replacement_status != errSecSuccess) {
    ItemReference rollback;
    const OSStatus rollback_status =
        create_password_item(keychain, service, account, secret.value, rollback_access.get(), &rollback);
    if (rollback_status != errSecSuccess) {
      throw_error(env, "MACOS_KEYCHAIN_ACCESS_REPAIR_ROLLBACK_FAILED",
                  "credential access replacement and restoration both failed; Keychain item requires manual recovery");
      return nullptr;
    }
    return status_error(env, "MACOS_KEYCHAIN_ACCESS_FAILED", "credential access replacement", replacement_status),
           nullptr;
  }
  bool current = false;
  if (!access_is_current(env, replacement.get(), trusted_paths, &current))
    return nullptr;
  if (!current) {
    const OSStatus cleanup_status = SecKeychainItemDelete(replacement.get());
    ItemReference rollback;
    const OSStatus rollback_status =
        cleanup_status == errSecSuccess
            ? create_password_item(keychain, service, account, secret.value, rollback_access.get(), &rollback)
            : cleanup_status;
    if (rollback_status != errSecSuccess) {
      throw_error(env, "MACOS_KEYCHAIN_ACCESS_REPAIR_ROLLBACK_FAILED",
                  "credential access verification failed and the previous item could not be restored");
      return nullptr;
    }
    throw_error(env, "MACOS_KEYCHAIN_ACCESS_FAILED", "credential access remained drifted after replacement");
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
  NonInteractiveKeychainCall interaction;
  if (!interaction.begin(env))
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
  // The default search list can change between lookups. Verify the database of
  // the selected item as well as the caller's original absence condition.
  KeychainReference item_keychain;
  if (keychain == nullptr) {
    const OSStatus owner_status = SecKeychainItemCopyKeychain(item.get(), item_keychain.out());
    if (owner_status != errSecSuccess || item_keychain.get() == nullptr)
      return status_error(env, "MACOS_KEYCHAIN_DELETE_FAILED", "credential database before delete",
                          owner_status == errSecSuccess ? errSecNoSuchKeychain : owner_status),
             nullptr;
  }
  FileKeychainDeleteTransaction transaction;
  if (!transaction.begin(env, item.get()))
    return nullptr;
  const bool transactional = transaction.active();
  const OSStatus delete_status = SecKeychainItemDelete(item.get());
  if (!transaction.finish(env, delete_status == errSecSuccess))
    return nullptr;
  if (delete_status != errSecSuccess)
    return status_error(env, transactional ? "MACOS_KEYCHAIN_DELETE_FAILED" : kDeleteOutcomeUnconfirmed,
                        "SecKeychainItemDelete", delete_status),
           nullptr;
  const auto verified_absent = [&](SecKeychainRef selected) {
    ItemReference remaining;
    const OSStatus verified = find_item(selected, service, account, &remaining);
    if (verified == errSecSuccess) {
      throw_error(env, kDeleteOutcomeUnconfirmed, "credential remained after delete");
      return false;
    }
    return verified == errSecItemNotFound ||
           status_error(env, kDeleteOutcomeUnconfirmed, "credential lookup after delete", verified);
  };
  if ((item_keychain.get() != nullptr && !verified_absent(item_keychain.get())) || !verified_absent(keychain))
    return nullptr;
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
