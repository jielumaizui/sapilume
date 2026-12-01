import { describe, expect, it } from 'vitest';
import { type PlatformCopyKey, platformCopy } from './platform-copy';

const MACOS_PLATFORM = { kind: 'macos', credentialStoreLabel: 'Keychain' } as const;
const WINDOWS_PLATFORM = { kind: 'windows', credentialStoreLabel: 'Credential Manager' } as const;

const MACOS_COPY = {
  dataPrivacyDescription: {
    zh: '各项用途默认掩扉；本地钥匙串锁住备份，可携方舟则携口令远行。',
    en: 'Each door starts closed. Local backups rely on this Mac’s Keychain. Portable archives travel by passphrase.',
  },
  backupHint: {
    zh:
      '备份分块加密，密钥只保存在当前 Mac 用户的钥匙串中，归档不含密钥且不能脱离该钥匙串跨机器恢复。' +
      '恢复会保留当前授权与删除屏障，并丢弃备份内未完成任务。',
    en:
      'Backups are chunk-encrypted and depend on this Mac user’s Keychain; the archive contains no key and is not a portable cross-machine export. ' +
      'Restore keeps current authorization and deletion barriers and discards unfinished archived work.',
  },
  backupFailedKeyMissing: {
    zh: '本机没有备份密钥，无法恢复。',
    en: 'No backup key exists on this Mac, so restore is impossible.',
  },
  backupFailedKeyInvalid: {
    zh: '本机钥匙串中的备份密钥已损坏。可在“钥匙串访问”中删除 com.sapilume.backup 项以重置（既有备份将无法再恢复）。',
    en:
      'The backup key in this Mac’s Keychain is corrupt. Delete the com.sapilume.backup item in Keychain Access to reset it ' +
      '(existing backups stay unrestorable).',
  },
  settingsThemeDescription: {
    zh: '跟随系统，或为这个浏览器固定晨光/月光。',
    en: 'Follow macOS, or pin Dawn or Moon for this browser.',
  },
  settingsMotionDescription: {
    zh: '跟随系统，或为这个浏览器明确选择完整/减少动效。',
    en: 'Follow macOS, or explicitly choose full or reduced motion for this browser.',
  },
  settingsModelCredentialSecretLabel: {
    zh: '新凭据（只写入钥匙串）',
    en: 'New credential (stored in Keychain only)',
  },
} as const satisfies Record<PlatformCopyKey, Record<'zh' | 'en', string>>;

describe('platform copy', () => {
  it('uses the expected macOS copy for each key', () => {
    for (const [key, localized] of Object.entries(MACOS_COPY) as [PlatformCopyKey, (typeof MACOS_COPY)[PlatformCopyKey]][]) {
      expect(platformCopy(key, 'zh', MACOS_PLATFORM)).toBe(localized.zh);
      expect(platformCopy(key, 'en', MACOS_PLATFORM)).toBe(localized.en);
    }
  });

  it.each(['zh', 'en'] as const)('projects the Windows credential owner without any Mac-only instruction in %s', (locale) => {
    for (const key of ['backupHint', 'backupFailedKeyMissing', 'backupFailedKeyInvalid', 'settingsModelCredentialSecretLabel'] as const) {
      const copy = platformCopy(key, locale, WINDOWS_PLATFORM);
      expect(copy).toContain('Credential Manager');
      expect(copy).not.toMatch(/\bMac(?:OS)?\b|Keychain|钥匙串/u);
    }
    expect(platformCopy('dataPrivacyDescription', locale, WINDOWS_PLATFORM)).not.toMatch(/\bMac(?:OS)?\b|Keychain|钥匙串/u);
    expect(platformCopy('settingsThemeDescription', locale, WINDOWS_PLATFORM)).not.toMatch(/\bMac(?:OS)?\b/u);
    expect(platformCopy('settingsMotionDescription', locale, WINDOWS_PLATFORM)).not.toMatch(/\bMac(?:OS)?\b/u);
  });
});
