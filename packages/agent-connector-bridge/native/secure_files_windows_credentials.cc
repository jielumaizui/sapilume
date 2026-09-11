#include "secure_files_windows_internal.h"

#ifdef _WIN32

#include <wincred.h>

namespace sapilume::secure_files {

namespace {
constexpr wchar_t kCredentialMutationMutex[] = L"Local\\Sapilume.CredentialManager.Mutation";
}

bool credential_target(napi_env env, const std::string& value, std::wstring* output) {
  if (value.empty() || value.find('\0') != std::string::npos) {
    throw_error(env, "WINDOWS_CREDENTIAL_INVALID", "credential target must be a non-empty deterministic name");
    return false;
  }
  if (!utf8_to_wide(env, value, output))
    return false;
  if (output->size() > CRED_MAX_GENERIC_TARGET_NAME_LENGTH) {
    throw_error(env, "WINDOWS_CREDENTIAL_INVALID",
                "credential target exceeds Credential Manager's Generic Credential limit");
    return false;
  }
  return true;
}

bool read_credential_record(napi_env env, const std::string& target_name, const std::wstring& target,
                            const char* failure_code, PCREDENTIALW* credential, bool* missing) {
  *credential = nullptr;
  *missing = false;
  if (CredReadW(target.c_str(), CRED_TYPE_GENERIC, 0, credential))
    return true;
  const DWORD read_error = GetLastError();
  if (read_error == ERROR_NOT_FOUND) {
    *missing = true;
    return true;
  }
  throw_windows_error(env, failure_code, target_name, read_error);
  return false;
}

napi_value windows_read_credential(napi_env env, napi_callback_info info) {
  std::vector<std::string> values;
  if (!windows_string_arguments(env, info, 1, "WINDOWS_CREDENTIAL_INVALID", &values))
    return nullptr;
  std::wstring target;
  if (!credential_target(env, values[0], &target))
    return nullptr;
  PCREDENTIALW credential = nullptr;
  bool missing = false;
  if (!read_credential_record(env, values[0], target, "WINDOWS_CREDENTIAL_READ_FAILED", &credential, &missing))
    return nullptr;
  if (missing) {
    napi_value result;
    napi_get_null(env, &result);
    return result;
  }
  if (credential->CredentialBlob == nullptr || credential->CredentialBlobSize == 0) {
    CredFree(credential);
    throw_error(env, "WINDOWS_CREDENTIAL_INVALID", "WINDOWS_CREDENTIAL_INVALID: credential secret must not be empty");
    return nullptr;
  }
  std::string secret(reinterpret_cast<const char*>(credential->CredentialBlob), credential->CredentialBlobSize);
  CredFree(credential);
  std::wstring verified;
  if (!utf8_to_wide(env, secret, &verified))
    return nullptr;
  napi_value result;
  napi_create_string_utf8(env, secret.data(), secret.size(), &result);
  return result;
}

napi_value windows_inspect_credential(napi_env env, napi_callback_info info) {
  std::vector<std::string> values;
  if (!windows_string_arguments(env, info, 1, "WINDOWS_CREDENTIAL_INVALID", &values))
    return nullptr;
  std::wstring target;
  if (!credential_target(env, values[0], &target))
    return nullptr;
  PCREDENTIALW credential = nullptr;
  bool missing = false;
  if (!read_credential_record(env, values[0], target, "WINDOWS_CREDENTIAL_INSPECT_FAILED", &credential, &missing))
    return nullptr;
  if (credential != nullptr) {
    if (credential->CredentialBlob != nullptr && credential->CredentialBlobSize > 0)
      SecureZeroMemory(credential->CredentialBlob, credential->CredentialBlobSize);
    CredFree(credential);
  }
  napi_value result;
  napi_get_boolean(env, !missing, &result);
  return result;
}

napi_value windows_create_credential(napi_env env, napi_callback_info info) {
  std::vector<std::string> values;
  if (!windows_string_arguments(env, info, 2, "WINDOWS_CREDENTIAL_INVALID", &values))
    return nullptr;
  if (values[1].empty()) {
    throw_error(env, "WINDOWS_CREDENTIAL_INVALID", "WINDOWS_CREDENTIAL_INVALID: credential secret must not be empty");
    return nullptr;
  }
  if (values[1].size() > CRED_MAX_CREDENTIAL_BLOB_SIZE) {
    throw_error(env, "WINDOWS_CREDENTIAL_INVALID",
                "credential secret exceeds Credential Manager's Generic Credential limit");
    return nullptr;
  }
  std::wstring target;
  if (!credential_target(env, values[0], &target))
    return nullptr;
  WindowsMutexLock lock;
  if (!lock.acquire(env, kCredentialMutationMutex, "WINDOWS_CREDENTIAL_LOCK_FAILED", "credential mutation lock"))
    return nullptr;
  PCREDENTIALW existing = nullptr;
  if (CredReadW(target.c_str(), CRED_TYPE_GENERIC, 0, &existing)) {
    CredFree(existing);
    throw_error(env, "SECURE_CREDENTIAL_ALREADY_EXISTS", "SECURE_CREDENTIAL_ALREADY_EXISTS");
    return nullptr;
  }
  const DWORD read_error = GetLastError();
  if (read_error != ERROR_NOT_FOUND) {
    throw_windows_error(env, "WINDOWS_CREDENTIAL_READ_FAILED", values[0], read_error);
    return nullptr;
  }
  CREDENTIALW credential{};
  credential.Type = CRED_TYPE_GENERIC;
  credential.TargetName = const_cast<LPWSTR>(target.c_str());
  credential.CredentialBlobSize = static_cast<DWORD>(values[1].size());
  credential.CredentialBlob = reinterpret_cast<LPBYTE>(values[1].data());
  credential.Persist = CRED_PERSIST_LOCAL_MACHINE;
  if (!CredWriteW(&credential, 0)) {
    throw_windows_error(env, "WINDOWS_CREDENTIAL_CREATE_FAILED", values[0], GetLastError());
    return nullptr;
  }
  PCREDENTIALW round_trip = nullptr;
  if (!CredReadW(target.c_str(), CRED_TYPE_GENERIC, 0, &round_trip)) {
    const DWORD read_back_error = GetLastError();
    CredDeleteW(target.c_str(), CRED_TYPE_GENERIC, 0);
    throw_windows_error(env, "SECURE_CREDENTIAL_VERIFICATION_FAILED", values[0], read_back_error);
    return nullptr;
  }
  const bool same = round_trip->CredentialBlobSize == values[1].size() && round_trip->CredentialBlob != nullptr &&
                    std::memcmp(round_trip->CredentialBlob, values[1].data(), values[1].size()) == 0;
  CredFree(round_trip);
  if (!same) {
    CredDeleteW(target.c_str(), CRED_TYPE_GENERIC, 0);
    throw_error(env, "SECURE_CREDENTIAL_VERIFICATION_FAILED", "credential round-trip verification failed after create");
    return nullptr;
  }
  napi_value result;
  napi_get_undefined(env, &result);
  return result;
}

napi_value windows_delete_credential(napi_env env, napi_callback_info info) {
  std::vector<std::string> values;
  if (!windows_string_arguments(env, info, 1, "WINDOWS_CREDENTIAL_INVALID", &values))
    return nullptr;
  std::wstring target;
  if (!credential_target(env, values[0], &target))
    return nullptr;
  WindowsMutexLock lock;
  if (!lock.acquire(env, kCredentialMutationMutex, "WINDOWS_CREDENTIAL_LOCK_FAILED", "credential mutation lock"))
    return nullptr;
  if (!CredDeleteW(target.c_str(), CRED_TYPE_GENERIC, 0) && GetLastError() != ERROR_NOT_FOUND) {
    throw_windows_error(env, "WINDOWS_CREDENTIAL_DELETE_FAILED", values[0], GetLastError());
    return nullptr;
  }
  napi_value result;
  napi_get_undefined(env, &result);
  return result;
}

} // namespace sapilume::secure_files

#endif
