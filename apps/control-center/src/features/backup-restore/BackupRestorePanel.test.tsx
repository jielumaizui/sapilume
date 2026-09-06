// @vitest-environment happy-dom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { systemClient } from '../../api/system-client';
import { ApiCommandError, ApiRequestTimeout } from '../../api/transport';
import { BackupRestorePanel } from './BackupRestorePanel';

const WINDOWS_PLATFORM = { kind: 'windows', credentialStoreLabel: 'Credential Manager' } as const;

describe('BackupRestorePanel platform copy', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    vi.spyOn(systemClient, 'consumeRestoreCompleted').mockReturnValue('none');
    vi.spyOn(systemClient, 'backupProgress').mockResolvedValue({ state: 'IDLE' });
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    vi.restoreAllMocks();
  });

  it.each([
    { locale: 'en' as const, create: 'Create backup' },
    { locale: 'zh' as const, create: '创建备份' },
  ])('shows only the Windows credential owner in the normal $locale state', async ({ locale }) => {
    await act(async () => root.render(<BackupRestorePanel locale={locale} platform={WINDOWS_PLATFORM} />));

    expect(container.textContent).toContain('Credential Manager');
    expect(container.textContent).not.toMatch(/\bMac(?:OS)?\b|Keychain|钥匙串/u);
  });

  it.each([
    { locale: 'en' as const, create: 'Create backup', code: 'BACKUP_KEY_MISSING', expected: "No backup key exists in this computer's Credential Manager" },
    { locale: 'en' as const, create: 'Create backup', code: 'BACKUP_KEY_INVALID', expected: "The backup key in this computer's Credential Manager is corrupt" },
    { locale: 'zh' as const, create: '创建备份', code: 'BACKUP_KEY_MISSING', expected: '本机的 Credential Manager 中没有备份密钥' },
    { locale: 'zh' as const, create: '创建备份', code: 'BACKUP_KEY_INVALID', expected: '本机 Credential Manager 中的备份密钥已损坏' },
  ])('uses the Windows credential owner for $code in $locale', async ({ locale, create, code, expected }) => {
    vi.spyOn(systemClient, 'createBackup').mockRejectedValue(new ApiCommandError(code, 409, undefined));
    await act(async () => root.render(<BackupRestorePanel locale={locale} platform={WINDOWS_PLATFORM} />));

    const button = [...container.querySelectorAll('button')].find((candidate) => candidate.textContent === create);
    if (button === undefined) throw new Error(`missing button: ${create}`);
    await act(async () => button.click());

    expect(container.querySelector('[role="alert"]')?.textContent).toContain(expected);
    expect(container.textContent).not.toMatch(/\bMac(?:OS)?\b|Keychain|钥匙串/u);
  });

  it('does not promise receipt recovery when a backup command outcome is unknown', async () => {
    vi.spyOn(systemClient, 'createBackup').mockRejectedValue(new ApiRequestTimeout('/api/v1/backup/create', true));
    await act(async () => root.render(<BackupRestorePanel locale="en" platform={WINDOWS_PLATFORM} />));

    const button = [...container.querySelectorAll('button')].find((candidate) => candidate.textContent === 'Create backup');
    if (button === undefined) throw new Error('missing Create backup button');
    await act(async () => button.click());

    const message = container.querySelector('[role="alert"]')?.textContent ?? '';
    expect(message).toContain('command outcome is unknown');
    expect(message).not.toMatch(/receipt|recover|not (?:saved|committed)/iu);
  });
});
