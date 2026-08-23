#include "secure_files_windows_internal.h"

#ifdef _WIN32

namespace sapilume::secure_files {

template <typename TokenInformation, TOKEN_INFORMATION_CLASS InformationClass, typename Sid>
bool current_windows_token_sid(napi_env env, const std::string& subject, const char* code, Sid sid,
                               std::vector<BYTE>* output) {
  WindowsHandle token;
  HANDLE raw_token = INVALID_HANDLE_VALUE;
  if (!OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &raw_token)) {
    throw_windows_error(env, code, subject, GetLastError());
    return false;
  }
  token = WindowsHandle(raw_token);
  DWORD bytes = 0;
  GetTokenInformation(token.get(), InformationClass, nullptr, 0, &bytes);
  if (GetLastError() != ERROR_INSUFFICIENT_BUFFER || bytes < sizeof(TokenInformation)) {
    throw_windows_error(env, code, subject, GetLastError());
    return false;
  }
  std::vector<BYTE> token_bytes(bytes);
  if (!GetTokenInformation(token.get(), InformationClass, token_bytes.data(), bytes, &bytes)) {
    throw_windows_error(env, code, subject, GetLastError());
    return false;
  }
  const auto* information = reinterpret_cast<const TokenInformation*>(token_bytes.data());
  const PSID value = sid(information);
  if (!IsValidSid(value)) {
    throw_error(env, code, std::string(code) + ": current Windows token SID is invalid");
    return false;
  }
  output->resize(GetLengthSid(value));
  if (!CopySid(static_cast<DWORD>(output->size()), output->data(), value)) {
    throw_windows_error(env, code, subject, GetLastError());
    return false;
  }
  return true;
}

bool current_windows_user_sid(napi_env env, const std::string& subject, const char* code, std::vector<BYTE>* output) {
  return current_windows_token_sid<TOKEN_USER, TokenUser>(
      env, subject, code, [](const TOKEN_USER* user) { return user->User.Sid; }, output);
}

bool current_windows_default_owner_sid(napi_env env, const std::string& subject, const char* code,
                                       std::vector<BYTE>* output) {
  return current_windows_token_sid<TOKEN_OWNER, TokenOwner>(
      env, subject, code, [](const TOKEN_OWNER* owner) { return owner->Owner; }, output);
}

} // namespace sapilume::secure_files

#endif
