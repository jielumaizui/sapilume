// @vitest-environment happy-dom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { systemClient } from '../../api/system-client';
import { ApiCommandError, ApiCommandOutcomeUnknown, ApiRequestTimeout } from '../../api/transport';
import { BackupRestorePanel } from './BackupRestorePanel';

const WINDOWS_PLATFORM = { kind: 'windows', credentialStoreLabel: 'Credential Manager' } as const;
const RUNNING = {
  state: 'RUNNING',
  operation: 'CREATE',
  phase: 'SNAPSHOT',
  processedBytes: 32,
  totalBytes: 64,
  startedAtMs: 1,
  updatedAtMs: 2,
} as const;

describe('BackupRestorePanel platform copy', () => {
  let container: HTMLDivElement;
  let root: Root;
  let showModalDescriptor: PropertyDescriptor | undefined;
  let closeDescriptor: PropertyDescriptor | undefined;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    showModalDescriptor = Object.getOwnPropertyDescriptor(HTMLDialogElement.prototype, 'showModal');
    closeDescriptor = Object.getOwnPropertyDescriptor(HTMLDialogElement.prototype, 'close');
    Object.defineProperty(HTMLDialogElement.prototype, 'showModal', {
      configurable: true,
      value(this: HTMLDialogElement) {
        this.open = true;
      },
    });
    Object.defineProperty(HTMLDialogElement.prototype, 'close', {
      configurable: true,
      value(this: HTMLDialogElement) {
        this.open = false;
      },
    });
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    vi.spyOn(systemClient, 'consumeRestoreCompleted').mockReturnValue('none');
    vi.spyOn(systemClient, 'backupProgress').mockResolvedValue({ state: 'IDLE' });
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    vi.useRealTimers();
    vi.restoreAllMocks();
    if (showModalDescriptor === undefined) delete (HTMLDialogElement.prototype as Partial<HTMLDialogElement>).showModal;
    else Object.defineProperty(HTMLDialogElement.prototype, 'showModal', showModalDescriptor);
    if (closeDescriptor === undefined) delete (HTMLDialogElement.prototype as Partial<HTMLDialogElement>).close;
    else Object.defineProperty(HTMLDialogElement.prototype, 'close', closeDescriptor);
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

  it.each([
    { locale: 'en' as const, expected: 'Restore complete. Previous database cleanup is pending' },
    { locale: 'zh' as const, expected: '恢复已完成，旧数据库文件清理待完成' },
  ])('shows the persisted committed cleanup notice after reload in $locale', async ({ locale, expected }) => {
    vi.mocked(systemClient.consumeRestoreCompleted).mockReturnValueOnce('cleanup-pending');
    await act(async () => root.render(<BackupRestorePanel locale={locale} platform={WINDOWS_PLATFORM} />));
    expect(container.querySelector('[role="status"]')?.textContent).toContain(expected);
    expect(container.querySelector('section > [role="alert"]')).toBeNull();
  });

  it.each([
    { locale: 'en' as const, expected: 'The data was restored, but cleanup or service startup failed', confirm: 'Confirm restore' },
    { locale: 'zh' as const, expected: '数据已恢复，但后续清理或服务启动失败', confirm: '确认恢复' },
  ])('preserves the committed fact when the restore response reports completion failure in $locale', async ({ locale, expected, confirm }) => {
    vi.spyOn(systemClient, 'restoreBackup').mockRejectedValueOnce(new ApiCommandError('RESTORE_COMMITTED_COMPLETION_FAILED', 500, undefined));
    await act(async () => root.render(<BackupRestorePanel locale={locale} platform={WINDOWS_PLATFORM} />));
    const input = container.querySelector<HTMLInputElement>('input[type="text"]')!;
    const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
    await act(async () => {
      setValue.call(input, 'owned.sapbk');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => container.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })));
    const button = [...container.querySelectorAll('button')].find((candidate) => candidate.textContent === confirm)!;
    await act(async () => button.click());
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(expected);
  });

  it('retains committed cleanup status when reloading the page fails', async () => {
    vi.spyOn(systemClient, 'restoreBackup').mockResolvedValueOnce({ cleanupPending: true } as Awaited<ReturnType<typeof systemClient.restoreBackup>>);
    const reload = vi.spyOn(window.location, 'reload').mockImplementation(() => {
      throw new Error('reload unavailable');
    });
    await act(async () => root.render(<BackupRestorePanel locale="en" platform={WINDOWS_PLATFORM} />));
    const input = container.querySelector<HTMLInputElement>('input[type="text"]')!;
    const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
    await act(async () => {
      setValue.call(input, 'owned.sapbk');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => container.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })));
    const button = [...container.querySelectorAll('button')].find((candidate) => candidate.textContent === 'Confirm restore')!;
    await act(async () => button.click());
    expect(reload).toHaveBeenCalledOnce();
    expect(systemClient.restoreBackup).toHaveBeenCalledOnce();
    expect(container.querySelector('[role="status"]')?.textContent).toContain('Restore complete. Previous database cleanup is pending');
    expect(container.querySelector('section > [role="alert"]')?.textContent).toContain('The restore completed');
    expect(container.querySelector('dialog')!.open).toBe(false);
    expect(input.disabled).toBe(false);
  });

  it('allows the confirmation to close after restore has been submitted without cancelling the command', async () => {
    let rejectRestore!: (reason: unknown) => void;
    const restore = new Promise<never>((_resolve, reject) => {
      rejectRestore = reject;
    });
    vi.spyOn(systemClient, 'restoreBackup').mockReturnValue(restore);
    await act(async () => root.render(<BackupRestorePanel locale="en" platform={WINDOWS_PLATFORM} />));
    const input = container.querySelector<HTMLInputElement>('input[type="text"]');
    const form = container.querySelector('form');
    if (input === null || form === null) throw new Error('missing restore form');
    const setInputValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
    if (setInputValue === undefined) throw new Error('missing native input value setter');
    await act(async () => {
      setInputValue.call(input, 'C:\\backup.sapilume');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })));
    await act(async () => vi.waitFor(() => expect(container.querySelector('dialog[open]')).not.toBeNull()));
    const confirm = [...container.querySelectorAll('button')].find((candidate) => candidate.textContent === 'Confirm restore');
    if (confirm === undefined) throw new Error('missing restore confirmation button');
    await act(async () => confirm.click());
    await act(async () =>
      vi.waitFor(() => {
        expect(confirm.disabled).toBe(true);
        expect(container.querySelector('[role="status"]')).not.toBeNull();
      }),
    );
    const close = container.querySelector<HTMLButtonElement>('button[aria-label="Close dialog"]');
    const cancel = [...container.querySelectorAll<HTMLButtonElement>('button')].find((candidate) => candidate.textContent === 'Cancel');
    if (close === null || cancel === undefined) throw new Error('missing restore confirmation close controls');
    expect(close.disabled).toBe(false);
    expect(cancel.disabled).toBe(false);
    await act(async () => close.click());
    expect(container.querySelector('dialog[open]')).toBeNull();
    await act(async () => rejectRestore(new Error('restore failed after close')));
    expect(container.querySelector('dialog[open]')).toBeNull();
  });

  it('B3: observes an already running backup on mount without issuing a command', async () => {
    vi.mocked(systemClient.backupProgress).mockResolvedValue(RUNNING);
    const create = vi.spyOn(systemClient, 'createBackup');
    const restore = vi.spyOn(systemClient, 'restoreBackup');
    await act(async () => root.render(<BackupRestorePanel locale="en" platform={WINDOWS_PLATFORM} />));
    expect(systemClient.backupProgress).toHaveBeenCalledOnce();
    expect(container.querySelector('progress')?.value).toBe(32);
    expect(container.querySelector('progress')?.max).toBe(64);
    expect(create).not.toHaveBeenCalled();
    expect(restore).not.toHaveBeenCalled();
  });

  it('B3: blocks two create submissions in the same event turn', async () => {
    let complete!: (value: Awaited<ReturnType<typeof systemClient.createBackup>>) => void;
    const command = new Promise<Awaited<ReturnType<typeof systemClient.createBackup>>>((resolve) => {
      complete = resolve;
    });
    const create = vi.spyOn(systemClient, 'createBackup').mockReturnValue(command);
    await act(async () => root.render(<BackupRestorePanel locale="en" platform={WINDOWS_PLATFORM} />));
    const button = [...container.querySelectorAll('button')].find((candidate) => candidate.textContent === 'Create backup')!;
    try {
      await act(async () => {
        button.click();
        button.click();
      });
      expect(create).toHaveBeenCalledOnce();
    } finally {
      await act(async () => complete({ path: '/isolated/owned.sapbk', createdAtMs: 1, sizeBytes: 64, supportWarning: null }));
    }
  });

  it('B3: refreshes the committed Core session after leaving the panel without updating the replacement view', async () => {
    let complete!: (value: Awaited<ReturnType<typeof systemClient.restoreBackup>>) => void;
    const command = new Promise<Awaited<ReturnType<typeof systemClient.restoreBackup>>>((resolve) => {
      complete = resolve;
    });
    const restore = vi.spyOn(systemClient, 'restoreBackup').mockReturnValue(command);
    const reload = vi.spyOn(window.location, 'reload').mockImplementation(() => undefined);
    await act(async () => root.render(<BackupRestorePanel locale="en" platform={WINDOWS_PLATFORM} />));
    const input = container.querySelector<HTMLInputElement>('input[type="text"]')!;
    const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
    await act(async () => {
      setValue.call(input, 'owned.sapbk');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => container.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })));
    const confirm = [...container.querySelectorAll('button')].find((candidate) => candidate.textContent === 'Confirm restore')!;
    await act(async () => confirm.click());
    await act(async () => root.render(<BackupRestorePanel key="new-session" locale="en" platform={WINDOWS_PLATFORM} />));
    await act(async () => complete({ cleanupPending: false } as Awaited<ReturnType<typeof systemClient.restoreBackup>>));
    expect(restore).toHaveBeenCalledOnce();
    expect(reload).toHaveBeenCalledOnce();
    expect(container.textContent).not.toContain('Restore complete.');
  });

  it('B3: resumes hidden reads, discards a late response, and treats later IDLE as no terminal proof', async () => {
    vi.useFakeTimers();
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
    let deliver!: (value: Awaited<ReturnType<typeof systemClient.backupProgress>>) => void;
    vi.mocked(systemClient.backupProgress)
      .mockReturnValueOnce(
        new Promise((resolve) => {
          deliver = resolve;
        }),
      )
      .mockResolvedValue(RUNNING);
    await act(async () => root.render(<BackupRestorePanel locale="en" platform={WINDOWS_PLATFORM} />));
    const originalSignal = vi.mocked(systemClient.backupProgress).mock.calls[0]![0]!;
    await act(async () => {
      visibility.mockReturnValue('hidden');
      document.dispatchEvent(new Event('visibilitychange'));
      await vi.advanceTimersByTimeAsync(2_000);
      deliver(RUNNING);
    });
    expect(originalSignal.aborted).toBe(true);
    expect(systemClient.backupProgress).toHaveBeenCalledOnce();
    expect(container.querySelector('progress')).toBeNull();
    await act(async () => {
      visibility.mockReturnValue('visible');
      document.dispatchEvent(new Event('visibilitychange'));
    });
    expect(container.querySelector('progress')?.value).toBe(32);
    vi.mocked(systemClient.backupProgress).mockResolvedValue({ state: 'IDLE' });
    await act(async () => vi.advanceTimersByTimeAsync(250));
    expect(container.querySelector('progress')).toBeNull();
    expect(container.textContent).not.toMatch(/Backup created:|Restore complete\./u);
    const reads = vi.mocked(systemClient.backupProgress).mock.calls.length;
    await act(async () => vi.advanceTimersByTimeAsync(2_000));
    expect(systemClient.backupProgress).toHaveBeenCalledTimes(reads);
  });

  it('B3: preserves the exhausted window across visibility and a late unknown command response', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
    let reject!: (error: unknown) => void;
    const create = vi.spyOn(systemClient, 'createBackup').mockReturnValue(
      new Promise((_resolve, rejectCommand) => {
        reject = rejectCommand;
      }),
    );
    await act(async () => root.render(<BackupRestorePanel locale="en" platform={WINDOWS_PLATFORM} />));
    vi.mocked(systemClient.backupProgress).mockResolvedValue(RUNNING);
    const button = [...container.querySelectorAll('button')].find((candidate) => candidate.textContent === 'Create backup')!;
    await act(async () => button.click());
    await act(async () => vi.advanceTimersByTimeAsync(61_000));
    expect(container.textContent).toContain('Automatic progress checks are paused');
    const reads = vi.mocked(systemClient.backupProgress).mock.calls.length;
    expect(reads).toBeGreaterThan(230);
    expect(reads).toBeLessThanOrEqual(242);
    await act(async () => {
      visibility.mockReturnValue('hidden');
      document.dispatchEvent(new Event('visibilitychange'));
      visibility.mockReturnValue('visible');
      document.dispatchEvent(new Event('visibilitychange'));
      reject(new ApiRequestTimeout('/api/v1/backup/create', true));
    });
    await act(async () => vi.advanceTimersByTimeAsync(5_000));
    expect(systemClient.backupProgress).toHaveBeenCalledTimes(reads);
    expect(container.textContent).toContain('command outcome is unknown');
    const check = [...container.querySelectorAll('button')].find((candidate) => candidate.textContent === 'Check backup progress')!;
    vi.mocked(systemClient.backupProgress).mockResolvedValue({ state: 'IDLE' });
    await act(async () => check.click());
    expect(systemClient.backupProgress).toHaveBeenCalledTimes(reads + 1);
    expect(container.textContent).toContain('command outcome is unknown');
    expect(container.textContent).not.toContain('Backup created:');
    expect(create).toHaveBeenCalledOnce();
  });

  it.each([401, 403, 404])('B3: stops rejected %s observations without starting a backup', async (status) => {
    vi.useFakeTimers();
    vi.mocked(systemClient.backupProgress).mockRejectedValue(new ApiCommandError('BACKUP_STATUS_REJECTED', status, undefined));
    const create = vi.spyOn(systemClient, 'createBackup');
    await act(async () => root.render(<BackupRestorePanel locale="en" platform={WINDOWS_PLATFORM} />));
    await act(async () => vi.advanceTimersByTimeAsync(5_000));
    expect(systemClient.backupProgress).toHaveBeenCalledOnce();
    expect(container.querySelector('section > [role="alert"]')).not.toBeNull();
    expect(create).not.toHaveBeenCalled();
  });

  it('B3: exposes transient read failure and retries only the read with backoff', async () => {
    vi.useFakeTimers();
    vi.mocked(systemClient.backupProgress).mockRejectedValueOnce(new TypeError('offline')).mockResolvedValue(RUNNING);
    const create = vi.spyOn(systemClient, 'createBackup');
    await act(async () => root.render(<BackupRestorePanel locale="en" platform={WINDOWS_PLATFORM} />));
    expect(container.querySelector('section > [role="alert"]')).not.toBeNull();
    await act(async () => vi.advanceTimersByTimeAsync(249));
    expect(systemClient.backupProgress).toHaveBeenCalledOnce();
    await act(async () => vi.advanceTimersByTimeAsync(1));
    expect(systemClient.backupProgress).toHaveBeenCalledTimes(2);
    expect(container.querySelector('section > [role="alert"]')).toBeNull();
    expect(container.querySelector('progress')?.value).toBe(32);
    expect(create).not.toHaveBeenCalled();
  });

  it('B3: a lost command response does not reset the current sixty-second observation budget', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    let reject!: (error: unknown) => void;
    vi.spyOn(systemClient, 'createBackup').mockReturnValue(
      new Promise((_resolve, rejectCommand) => {
        reject = rejectCommand;
      }),
    );
    await act(async () => root.render(<BackupRestorePanel locale="en" platform={WINDOWS_PLATFORM} />));
    vi.mocked(systemClient.backupProgress).mockResolvedValue(RUNNING);
    const create = [...container.querySelectorAll('button')].find((candidate) => candidate.textContent === 'Create backup')!;
    await act(async () => create.click());
    await act(async () => vi.advanceTimersByTimeAsync(30_000));
    await act(async () => reject(new ApiCommandOutcomeUnknown('/api/v1/backup/create', new TypeError('connection lost'))));
    await act(async () => vi.advanceTimersByTimeAsync(31_000));
    expect(container.textContent).toContain('Automatic progress checks are paused');
    expect(container.textContent).toContain('command outcome is unknown');
    expect(vi.mocked(systemClient.backupProgress).mock.calls.length).toBeLessThanOrEqual(242);
    expect(systemClient.createBackup).toHaveBeenCalledOnce();
  });

  it('B3: only an in-flight restore tolerates a session-rotation read and does not resubmit the trimmed path', async () => {
    vi.useFakeTimers();
    let reject!: (error: unknown) => void;
    const restore = vi.spyOn(systemClient, 'restoreBackup').mockReturnValue(
      new Promise((_resolve, rejectCommand) => {
        reject = rejectCommand;
      }),
    );
    await act(async () => root.render(<BackupRestorePanel locale="en" platform={WINDOWS_PLATFORM} />));
    vi.mocked(systemClient.backupProgress)
      .mockRejectedValueOnce(new ApiCommandError('WEB_SESSION_INVALID', 401, undefined))
      .mockResolvedValue({ ...RUNNING, operation: 'RESTORE' });
    const input = container.querySelector<HTMLInputElement>('input[type="text"]')!;
    const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
    await act(async () => {
      setValue.call(input, '  owned.sapbk  ');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => container.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })));
    const confirm = [...container.querySelectorAll('button')].find((candidate) => candidate.textContent === 'Confirm restore')!;
    await act(async () => {
      confirm.click();
      confirm.click();
    });
    expect(container.textContent).toContain('Waiting for the restore response');
    expect(container.querySelector('section > [role="alert"]')).toBeNull();
    await act(async () => vi.advanceTimersByTimeAsync(250));
    expect(systemClient.backupProgress).toHaveBeenCalledTimes(3);
    expect(container.querySelector('progress')?.value).toBe(32);
    expect(restore).toHaveBeenCalledExactlyOnceWith('owned.sapbk');
    vi.mocked(systemClient.backupProgress).mockResolvedValue({ state: 'IDLE' });
    await act(async () => reject(new ApiCommandOutcomeUnknown('/api/v1/backup/restore', new TypeError('connection lost'))));
    await act(async () => vi.advanceTimersByTimeAsync(250));
    expect(container.textContent).toContain('command outcome is unknown');
    expect(container.textContent).not.toContain('Restore complete.');
  });

  it('B3: a successful create aborts an earlier progress read before displaying its response', async () => {
    let finish!: (value: Awaited<ReturnType<typeof systemClient.createBackup>>) => void;
    const create = vi.spyOn(systemClient, 'createBackup').mockReturnValue(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    await act(async () => root.render(<BackupRestorePanel locale="en" platform={WINDOWS_PLATFORM} />));
    let deliver!: (value: Awaited<ReturnType<typeof systemClient.backupProgress>>) => void;
    vi.mocked(systemClient.backupProgress)
      .mockReturnValueOnce(
        new Promise((resolve) => {
          deliver = resolve;
        }),
      )
      .mockResolvedValue({ state: 'IDLE' });
    const button = [...container.querySelectorAll('button')].find((candidate) => candidate.textContent === 'Create backup')!;
    await act(async () => button.click());
    const oldSignal = vi.mocked(systemClient.backupProgress).mock.calls[1]![0]!;
    await act(async () => finish({ path: '/isolated/complete.sapbk', createdAtMs: 1, sizeBytes: 64, supportWarning: null }));
    expect(oldSignal.aborted).toBe(true);
    await act(async () => deliver(RUNNING));
    expect(container.textContent).toContain('/isolated/complete.sapbk');
    expect(container.querySelector('progress')).toBeNull();
    expect(create).toHaveBeenCalledOnce();
  });
});
