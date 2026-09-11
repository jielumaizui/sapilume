// @vitest-environment happy-dom

import type { PortableRestorePreview } from '@sapilume/core/control-center/portable-restore-contract';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiCommandError } from '../../api/transport';
import { PortableRestoreForm } from './PortableRestoreForm';

const mocks = vi.hoisted(() => ({ previewRestore: vi.fn(), confirmRestore: vi.fn(), cancelRestore: vi.fn() }));

vi.mock('../../api/portable-archive-client', () => ({ portableArchiveClient: mocks }));

const preview: PortableRestorePreview = {
  operationId: '123e4567-e89b-42d3-a456-426614174000',
  previewBindingDigest: 'a'.repeat(64),
  format: 'SAPPA01',
  formatVersion: 1,
  cutCreatedAtMs: 1_750_000_000_000,
  databaseSchemaVersion: 29,
  restoreEpoch: 4,
  ownerRecordCount: 7,
  contentCount: 2,
  contentBytes: 2_048,
  source: { platform: 'win32', arch: 'arm64' },
  compatibility: {
    status: 'SUPPORTED',
    targetDatabaseSchemaVersion: 33,
    connectorVersion: 14,
    ownerSegmentVersion: 1,
  },
  resources: { archiveBytes: 4_096, authenticatedLogicalBytes: 3_072 },
  exclusions: {
    agentNativeState: 'EXCLUDED',
    credentials: 'EXCLUDED',
    derivedState: 'REBUILD',
    deviceLocalState: 'EXCLUDED',
    localModelArtifacts: 'ABSENT_BY_DESIGN',
  },
  target: { bootstrapUserWillBeReplaced: true, discardedRows: 3, rebuildableRows: 5 },
};

function setValue(element: HTMLInputElement, value: string): void {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(element, value);
  element.dispatchEvent(new Event('input', { bubbles: true }));
}

function fields(container: HTMLElement): { readonly path: HTMLInputElement; readonly passphrase: HTMLInputElement } {
  const path = container.querySelector<HTMLInputElement>('input[type="text"]');
  const passphrase = container.querySelector<HTMLInputElement>('input[type="password"]');
  if (path === null || passphrase === null) throw new Error('portable restore fields are absent');
  return { path, passphrase };
}

describe('PortableRestoreForm', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    vi.clearAllMocks();
    mocks.previewRestore.mockResolvedValue({ preview });
    mocks.confirmRestore.mockResolvedValue({
      operationId: preview.operationId,
      state: 'ACCEPTED_FOR_RESTART',
      reconnect: true,
    });
    mocks.cancelRestore.mockResolvedValue({ operationId: preview.operationId, state: 'CANCELLED' });
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    if (process.platform === 'win32') {
      try {
        await act(async () => root.unmount());
      } finally {
        container.remove();
      }
      return;
    }
    await act(async () => root.unmount());
    container.remove();
  });

  it('authenticates the archive twice, clears each passphrase, and renders the restart handoff', async () => {
    await act(async () => root.render(<PortableRestoreForm locale="en" />));
    let current = fields(container);
    await act(async () => {
      setValue(current.path, '/safe/restore.sappa');
      setValue(current.passphrase, 'first restore passphrase');
      container.querySelector<HTMLFormElement>('form')!.requestSubmit();
      await Promise.resolve();
    });

    expect(mocks.previewRestore).toHaveBeenCalledWith({
      archivePath: '/safe/restore.sappa',
      passphrase: 'first restore passphrase',
    });
    current = fields(container);
    expect(current.passphrase.value).toBe('');
    expect(container.textContent).toContain('win32/arm64');
    expect(container.textContent).toContain('The temporary bootstrap user will be replaced');
    expect(container.textContent).toContain('3 device-local rows will be discarded');
    expect(container.textContent).toContain('Vectors make no remote call');
    expect([...container.querySelectorAll('button')].some(({ textContent }) => /merge|selective/iu.test(textContent ?? ''))).toBe(false);

    await act(async () => {
      setValue(current.passphrase, 'second restore passphrase');
      container.querySelector<HTMLFormElement>('form')!.requestSubmit();
      await Promise.resolve();
    });
    expect(mocks.confirmRestore).toHaveBeenCalledWith({
      operationId: preview.operationId,
      previewBindingDigest: preview.previewBindingDigest,
      archivePath: '/safe/restore.sappa',
      passphrase: 'second restore passphrase',
    });
    expect(container.querySelector('input[type="password"]')).toBeNull();
    expect(container.querySelector('[data-testid="portable-restore-accepted"]')?.textContent).toContain('Sapilume is restarting');
  });

  it('shows exact empty-target refusal without an override control', async () => {
    mocks.previewRestore.mockRejectedValue(new ApiCommandError('PORTABLE_RESTORE_TARGET_NOT_EMPTY', 409, undefined));
    await act(async () => root.render(<PortableRestoreForm locale="en" />));
    const current = fields(container);
    await act(async () => {
      setValue(current.path, '/safe/restore.sappa');
      setValue(current.passphrase, 'portable restore passphrase');
      container.querySelector<HTMLFormElement>('form')!.requestSubmit();
      await Promise.resolve();
    });
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('not strictly empty');
    expect(container.textContent).not.toContain('continue anyway');
    expect(mocks.confirmRestore).not.toHaveBeenCalled();
  });

  it('cancels the durable preview before clearing the restore form', async () => {
    await act(async () => root.render(<PortableRestoreForm locale="en" />));
    let current = fields(container);
    await act(async () => {
      setValue(current.path, '/safe/restore.sappa');
      setValue(current.passphrase, 'portable restore passphrase');
      container.querySelector<HTMLFormElement>('form')!.requestSubmit();
      await Promise.resolve();
    });
    const reset = [...container.querySelectorAll('button')].find(({ textContent }) => textContent === 'Choose another archive');
    expect(reset).toBeDefined();
    await act(async () => {
      reset!.click();
      await Promise.resolve();
    });
    expect(mocks.cancelRestore).toHaveBeenCalledWith(preview.operationId);
    current = fields(container);
    expect(current.path.value).toBe('');
    expect(container.querySelector('[data-testid="portable-restore-facts"]')).toBeNull();
  });
});
