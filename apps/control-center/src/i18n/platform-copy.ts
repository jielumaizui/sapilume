import type { ControlCenterSession } from '@sapilume/core/control-center/system-contract';
import type { Locale } from '@sapilume/core/user-control-contract';
import { type StringKey, translate } from './index';

export type PlatformCopyKey =
  | 'dataPrivacyDescription'
  | 'backupHint'
  | 'backupFailedKeyMissing'
  | 'backupFailedKeyInvalid'
  | 'settingsThemeDescription'
  | 'settingsMotionDescription'
  | 'settingsModelCredentialSecretLabel';

const PLATFORM_COPY_KEYS = {
  dataPrivacyDescription: 'dataPrivacyDescriptionPlatform',
  backupHint: 'backupHintPlatform',
  backupFailedKeyMissing: 'backupFailedKeyMissingPlatform',
  backupFailedKeyInvalid: 'backupFailedKeyInvalidPlatform',
  settingsThemeDescription: 'settingsThemeDescriptionPlatform',
  settingsMotionDescription: 'settingsMotionDescriptionPlatform',
  settingsModelCredentialSecretLabel: 'settingsModelCredentialSecretLabelPlatform',
} as const satisfies Record<PlatformCopyKey, StringKey>;

/**
 * macOS copy is the established behavior truth. Every other platform uses the
 * same semantic copy with the credential-store label projected by Core.
 */
export function platformCopy(key: PlatformCopyKey, locale: Locale, platform: ControlCenterSession['platform']): string {
  const text = translate(platform.kind === 'macos' ? key : PLATFORM_COPY_KEYS[key], locale);
  return text.replaceAll('{credentialStore}', platform.credentialStoreLabel);
}
