// @vitest-environment happy-dom

import type { PortableArchivePreview, PortableArchiveStatus } from '@sapilume/core/control-center/portable-archive-contract';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiCommandError, ApiCommandOutcomeUnknown, ApiRequestTimeout } from '../../api/transport';
import { PortableArchivePanel } from './PortableArchivePanel';

const mocks = vi.hoisted(() => ({
  preview: vi.fn(),
  start: vi.fn(),
  status: vi.fn(),
  current: vi.fn(),
  cancel: vi.fn(),
}));

vi.mock('../../api/portable-archive-client', () => ({
  portableArchiveClient: mocks,
}));

const operationId = '123e4567-e89b-42d3-a456-426614174000';

const preview: PortableArchivePreview = {
  operationId,
  format: 'SAPPA01',
  formatVersion: 1,
  cutCreatedAtMs: 1_750_000_000_000,
  cutDigest: 'a'.repeat(64),
  expiresAtMs: 1_750_000_600_000,
  totalItems: 7,
  totalBytes: 4_096,
  contentFileCount: 2,
  owners: [
    { ownerId: 'user-control', recordCount: 1, contentRefCount: 0, logicalBytes: 512 },
    { ownerId: 'data-lifecycle', recordCount: 2, contentRefCount: 0, logicalBytes: 512 },
    { ownerId: 'source-evidence', recordCount: 3, contentRefCount: 2, logicalBytes: 2_048 },
    { ownerId: 'cognition', recordCount: 1, contentRefCount: 0, logicalBytes: 1_024 },
  ],
  exclusions: {
    agentNativeState: 'EXCLUDED',
    credentials: 'EXCLUDED',
    derivedState: 'REBUILD',
    deviceLocalState: 'EXCLUDED',
    localModelArtifacts: 'ABSENT_BY_DESIGN',
  },
  limits: { logicalItemMax: 500_000, archiveMaxBytes: 128 * 1024 * 1024 * 1024 },
};

function status(state: PortableArchiveStatus['state']): PortableArchiveStatus {
  return {
    operationId,
    cutDigest: preview.cutDigest,
    state,
    completedItems: 2,
    totalItems: 7,
    completedBytes: 1_024,
    totalBytes: 4_096,
    cleanupState: 'PENDING',
    failureCode: null,
    createdAtMs: preview.cutCreatedAtMs,
    expiresAtMs: preview.expiresAtMs,
    updatedAtMs: preview.cutCreatedAtMs,
    completedAtMs: null,
    archive: null,
  };
}

function input(container: HTMLElement, type: string): HTMLInputElement {
  const element = container.querySelector<HTMLInputElement>(`input[type="${type}"]`);
  if (element === null) throw new Error(`Missing ${type} input`);
  return element;
}

function setInputValue(element: HTMLInputElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
  setter?.call(element, value);
  element.dispatchEvent(new Event('input', { bubbles: true }));
}

function visibility(state: DocumentVisibilityState): void {
  Object.defineProperty(document, 'visibilityState', { configurable: true, value: state });
  document.dispatchEvent(new Event('visibilitychange'));
}

function buttonWithText(container: HTMLElement, text: string): HTMLButtonElement {
  const button = [...container.querySelectorAll('button')].find((candidate) => candidate.textContent === text);
  if (button === undefined) throw new Error(`Missing ${text} button`);
  return button;
}

const releasePending: Array<() => Promise<unknown>> = [];

function deferred<T>(signal?: AbortSignal) {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  const abort = () => reject(signal?.reason);
  const settled = promise.catch(() => undefined).finally(() => signal?.removeEventListener('abort', abort));
  if (signal?.aborted) abort();
  else signal?.addEventListener('abort', abort, { once: true });
  releasePending.push(() => {
    reject(new Error('portable archive fixture disposed'));
    return settled;
  });
  return { promise, resolve, reject };
}

describe('PortableArchivePanel', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    vi.resetAllMocks();
    visibility('visible');
    mocks.preview.mockResolvedValue({ preview });
    mocks.current.mockResolvedValue({ status: null });
    mocks.start.mockResolvedValue({ status: status('COMPLETED') });
    mocks.status.mockImplementation((_operationId: string, signal?: AbortSignal) => deferred<{ status: PortableArchiveStatus }>(signal).promise);
    // The first read follows the real preview response, before any start/cancel.
    mocks.status.mockResolvedValueOnce({ status: status('CUT_READY') });
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    const failures: unknown[] = [];
    try {
      await act(async () => root.unmount());
    } catch (error) {
      failures.push(error);
    }
    try {
      await act(async () => {
        await Promise.all(releasePending.splice(0).map((release) => release()));
      });
    } catch (error) {
      failures.push(error);
    } finally {
      container.remove();
      vi.useRealTimers();
      visibility('visible');
    }
    if (failures.length > 0) throw new AggregateError(failures, 'portable archive fixture cleanup failed');
  });

  it.each(['start', 'cancel'].flatMap((action) => ['success', 'unknown', 'conflict'].map((outcome) => ({ action, outcome }))))(
    'starts no observation after unmount during $action $outcome',
    async ({ action, outcome }) => {
      const { promise: pending, resolve, reject } = deferred<{ status: PortableArchiveStatus }>();
      mocks.start.mockReturnValue(action === 'start' ? pending : Promise.resolve({ status: status('CUT_READY') }));
      mocks.cancel.mockReturnValue(pending);
      await act(async () => root.render(<PortableArchivePanel locale="en" />));
      await act(async () => {
        setInputValue(input(container, 'text'), '/safe/archive.sappa');
        container.querySelector<HTMLFormElement>('form')?.requestSubmit();
      });
      await act(async () => {
        setInputValue(input(container, 'password'), 'a safe passphrase');
        container.querySelector<HTMLFormElement>('[data-testid="portable-archive-preview"]')?.requestSubmit();
      });
      if (action === 'cancel') await act(async () => buttonWithText(container, 'Cancel archive').click());
      expect(action === 'start' ? mocks.start : mocks.cancel).toHaveBeenCalledTimes(1);
      const reads = mocks.status.mock.calls.length;
      await act(async () => root.render(null));
      await act(async () => {
        if (outcome === 'success') resolve({ status: status('ENCRYPTING') });
        else
          reject(
            outcome === 'unknown'
              ? new ApiCommandOutcomeUnknown(
                  action === 'start' ? `/api/v1/portable-archives/${operationId}/start` : `/api/v1/portable-archives/${operationId}/cancel`,
                  new Error('response lost'),
                )
              : new ApiCommandError('PORTABLE_ARCHIVE_NOT_CANCELLABLE', 409, undefined),
          );
      });
      expect(mocks.status).toHaveBeenCalledTimes(reads);
      expect(container.textContent).toBe('');
    },
  );

  it.each([
    ['ENCRYPTING', 'portable-archive-progress'],
    ['COMPLETED', 'portable-archive-result'],
    ['CUT_READY', 'portable-archive-preview'],
  ] as const)('restores a persisted %s operation on mount without issuing a command', async (state, testId) => {
    mocks.current.mockResolvedValue({ status: status(state) });
    mocks.status.mockReset().mockResolvedValue({ status: status(state) });
    await act(async () => root.render(<PortableArchivePanel locale="en" />));
    expect(container.querySelector(`[data-testid="${testId}"]`)).not.toBeNull();
    expect(container.querySelector('[data-testid="portable-archive-recovered-facts"]')?.textContent).toContain(operationId);
    expect(mocks.current).toHaveBeenCalledTimes(1);
    expect(mocks.preview).not.toHaveBeenCalled();
    expect(mocks.start).not.toHaveBeenCalled();
    expect(mocks.cancel).not.toHaveBeenCalled();
  });

  it('starts the recovered CUT_READY operation only after fresh explicit destination and passphrase input', async () => {
    mocks.current.mockResolvedValue({ status: status('CUT_READY') });
    mocks.status.mockReset().mockResolvedValue({ status: status('CUT_READY') });
    mocks.start.mockImplementation(async () => {
      const completed = { ...status('COMPLETED'), cleanupState: 'RELEASED' as const };
      mocks.status.mockResolvedValue({ status: completed });
      return { status: completed };
    });
    await act(async () => root.render(<PortableArchivePanel locale="en" />));
    expect(container.querySelector('[data-testid="portable-archive-recovered-facts"]')?.textContent).toContain(preview.cutDigest);
    expect(container.textContent).not.toContain('source-evidence: 3 records');
    expect(input(container, 'password').value).toBe('');
    await act(async () => {
      setInputValue(input(container, 'text'), '/isolated/recovered.sappa');
      setInputValue(input(container, 'password'), 'fresh recovered archive secret');
    });
    await act(async () => container.querySelector<HTMLFormElement>('[data-testid="portable-archive-preview"]')?.requestSubmit());
    expect(mocks.start).toHaveBeenCalledExactlyOnceWith({
      operationId,
      destinationPath: '/isolated/recovered.sappa',
      passphrase: 'fresh recovered archive secret',
    });
    expect(mocks.preview).not.toHaveBeenCalled();
    expect(mocks.cancel).not.toHaveBeenCalled();
    expect(container.querySelector('[data-testid="portable-archive-result"]')).not.toBeNull();
  });

  it.each([null, status('CUT_READY')])('reads current after a lost preview response without repeating the command (%s)', async (recovered) => {
    mocks.current.mockResolvedValueOnce({ status: null }).mockResolvedValue({ status: recovered });
    mocks.preview.mockRejectedValue(new ApiCommandOutcomeUnknown('/api/v1/portable-archives/preview', new Error('response lost')));
    await act(async () => root.render(<PortableArchivePanel locale="en" />));
    await act(async () => {
      setInputValue(input(container, 'text'), '/isolated/unknown.sappa');
      container.querySelector<HTMLFormElement>('form')?.requestSubmit();
    });
    expect(mocks.current).toHaveBeenCalledTimes(2);
    expect(mocks.preview).toHaveBeenCalledTimes(1);
    expect(mocks.start).not.toHaveBeenCalled();
    expect(mocks.cancel).not.toHaveBeenCalled();
    expect(container.querySelector('[data-testid="portable-archive-reconciliation"]')).not.toBeNull();
    expect(container.textContent).not.toContain('Create archive preview');
    expect(container.querySelector('[role="alert"]')).not.toBeNull();
  });

  it.each(['manual', 'visible'])('does not pin an uncertain preview to an older current receipt (%s)', async (trigger) => {
    const newerId = '223e4567-e89b-42d3-a456-426614174000';
    const newer = { ...status('CUT_READY'), operationId: newerId, cutDigest: 'b'.repeat(64) };
    mocks.current
      .mockResolvedValueOnce({ status: null })
      .mockResolvedValueOnce({ status: status('CUT_READY') })
      .mockResolvedValue({ status: newer });
    mocks.status.mockReset().mockResolvedValue({ status: status('CUT_READY') });
    mocks.preview.mockRejectedValue(new ApiCommandOutcomeUnknown('/api/v1/portable-archives/preview', new Error('request result unknown')));
    await act(async () => root.render(<PortableArchivePanel locale="en" />));
    await act(async () => {
      setInputValue(input(container, 'text'), '/isolated/uncertain-current.sappa');
      container.querySelector<HTMLFormElement>('form')?.requestSubmit();
    });
    expect(container.querySelector('[data-testid="portable-archive-recovered-facts"]')?.textContent).toContain(operationId);
    await act(async () => setInputValue(input(container, 'password'), 'secret for the older cut'));
    if (trigger === 'manual') await act(async () => buttonWithText(container, 'Check archive status').click());
    else {
      await act(async () => visibility('hidden'));
      await act(async () => visibility('visible'));
    }
    expect(container.querySelector('[data-testid="portable-archive-recovered-facts"]')?.textContent).toContain(newerId);
    expect(input(container, 'password').value).toBe('');
    expect(container.querySelector('[data-testid="portable-archive-reconciliation"]')).not.toBeNull();
    expect(mocks.preview).toHaveBeenCalledTimes(1);
    expect(mocks.start).not.toHaveBeenCalled();
    expect(mocks.cancel).not.toHaveBeenCalled();
    const completed = { ...newer, state: 'COMPLETED' as const, cleanupState: 'RELEASED' as const };
    mocks.start.mockResolvedValue({ status: completed });
    mocks.status.mockResolvedValue({ status: completed });
    await act(async () => setInputValue(input(container, 'password'), 'fresh explicitly supplied secret'));
    await act(async () => container.querySelector<HTMLFormElement>('[data-testid="portable-archive-preview"]')?.requestSubmit());
    expect(mocks.start).toHaveBeenCalledExactlyOnceWith({
      operationId: newerId,
      destinationPath: '/isolated/uncertain-current.sappa',
      passphrase: 'fresh explicitly supplied secret',
    });
    const currentReads = mocks.current.mock.calls.length;
    await act(async () => visibility('hidden'));
    await act(async () => visibility('visible'));
    expect(mocks.current).toHaveBeenCalledTimes(currentReads);
    expect(mocks.status).toHaveBeenLastCalledWith(newerId, expect.any(AbortSignal));
  });

  it('aborts a hidden current read and ignores its late receipt before reading again on visibility', async () => {
    const old = deferred<{ status: PortableArchiveStatus }>();
    mocks.current.mockReturnValueOnce(old.promise).mockResolvedValue({ status: status('CANCELLED') });
    mocks.status.mockReset().mockResolvedValue({ status: status('CANCELLED') });
    await act(async () => root.render(<PortableArchivePanel locale="en" />));
    const signal = mocks.current.mock.calls[0]?.[0] as AbortSignal;
    await act(async () => visibility('hidden'));
    expect(signal.aborted).toBe(true);
    await act(async () => old.resolve({ status: status('COMPLETED') }));
    expect(container.querySelector('[data-testid="portable-archive-result"]')).toBeNull();
    expect(mocks.current).toHaveBeenCalledTimes(1);
    await act(async () => visibility('visible'));
    expect(mocks.current).toHaveBeenCalledTimes(2);
    expect(container.textContent).toContain('The archive was cancelled; no file was published.');
    expect(mocks.preview).not.toHaveBeenCalled();
    expect(mocks.start).not.toHaveBeenCalled();
    expect(mocks.cancel).not.toHaveBeenCalled();
  });

  it('keeps an explicit new draft detached from the old receipt across visibility changes', async () => {
    mocks.current.mockResolvedValue({ status: status('COMPLETED') });
    mocks.status.mockReset().mockResolvedValue({ status: status('COMPLETED') });
    await act(async () => root.render(<PortableArchivePanel locale="en" />));
    await act(async () => buttonWithText(container, 'Create another archive').click());
    await act(async () => visibility('hidden'));
    await act(async () => visibility('visible'));
    expect(mocks.current).toHaveBeenCalledTimes(1);
    expect(mocks.status).toHaveBeenCalledTimes(1);
    expect(container.querySelector('[data-testid="portable-archive-result"]')).toBeNull();
    expect(buttonWithText(container, 'Create archive preview')).toBeDefined();
    expect(mocks.preview).not.toHaveBeenCalled();
  });

  it('discards a late current receipt after an explicit preview takes ownership', async () => {
    const old = deferred<{ status: PortableArchiveStatus }>();
    mocks.current.mockReturnValue(old.promise);
    await act(async () => root.render(<PortableArchivePanel locale="en" />));
    const signal = mocks.current.mock.calls[0]?.[0] as AbortSignal;
    await act(async () => {
      setInputValue(input(container, 'text'), '/isolated/new.sappa');
      container.querySelector<HTMLFormElement>('form')?.requestSubmit();
    });
    expect(signal.aborted).toBe(true);
    await act(async () => old.resolve({ status: { ...status('COMPLETED'), operationId: '643e4567-e89b-42d3-a456-426614174000' } }));
    expect(container.querySelector('[data-testid="portable-archive-preview"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="portable-archive-result"]')).toBeNull();
    expect(mocks.preview).toHaveBeenCalledTimes(1);
    expect(mocks.start).not.toHaveBeenCalled();
  });

  it('requires an exact Core preview before collecting a passphrase and sends it once to start', async () => {
    await act(async () => root.render(<PortableArchivePanel locale="en" />));
    expect(container.querySelector('#portable-archive-passphrase')).toBeNull();

    await act(async () => {
      setInputValue(input(container, 'text'), '/safe/archive.sappa');
      container.querySelector<HTMLFormElement>('form')?.requestSubmit();
      await Promise.resolve();
    });

    expect(mocks.preview).toHaveBeenCalledTimes(1);
    expect(container.querySelector('[data-testid="portable-archive-preview"]')?.textContent).toContain('source-evidence: 3 records');
    expect(container.textContent).toContain('2 content files');
    expect(container.textContent).toContain('source-evidence: 3 records · 2048 bytes');
    expect(container.textContent).toContain('Native Agent state: excluded');
    expect(container.textContent).toContain('Local model artifacts: absent by design');
    expect(container.textContent).toContain('Safety limits: 500,000 items and a 128 GiB file.');
    expect(container.querySelector('time')?.dateTime).toBe(new Date(preview.expiresAtMs).toISOString());

    await act(async () => {
      setInputValue(input(container, 'password'), 'a safe passphrase');
      container.querySelector<HTMLFormElement>('[data-testid="portable-archive-preview"]')?.requestSubmit();
      await Promise.resolve();
    });

    expect(mocks.start).toHaveBeenCalledWith({
      operationId,
      passphrase: 'a safe passphrase',
      destinationPath: '/safe/archive.sappa',
    });
    expect(container.querySelector('#portable-archive-passphrase')).toBeNull();
  });

  it('aborts an in-flight reconciliation and never starts its next attempt after unmount', async () => {
    const { promise: pending, reject: failRead } = deferred<unknown>();
    mocks.start.mockRejectedValue(new ApiCommandOutcomeUnknown(`/api/v1/portable-archives/${operationId}/start`, new Error('response lost')));
    mocks.status.mockReturnValue(pending);
    await act(async () => root.render(<PortableArchivePanel locale="en" />));
    await act(async () => {
      setInputValue(input(container, 'text'), '/safe/archive.sappa');
      container.querySelector<HTMLFormElement>('form')?.requestSubmit();
    });
    await act(async () => {
      setInputValue(input(container, 'password'), 'a safe passphrase');
      container.querySelector<HTMLFormElement>('[data-testid="portable-archive-preview"]')?.requestSubmit();
    });
    expect(mocks.status).toHaveBeenCalledTimes(2);
    const signal = mocks.status.mock.calls[1]?.[1] as AbortSignal;
    expect(signal.aborted).toBe(false);
    await act(async () => root.render(null));
    expect(signal.aborted).toBe(true);
    await act(async () => failRead(new Error('late status failure')));
    expect(mocks.status).toHaveBeenCalledTimes(2);
  });

  it('offers cancellation only during encryption, not while verification is authoritative', async () => {
    mocks.start.mockResolvedValue({ status: status('ENCRYPTING') });
    await act(async () => root.render(<PortableArchivePanel locale="en" />));
    await act(async () => {
      setInputValue(input(container, 'text'), '/safe/archive.sappa');
      container.querySelector<HTMLFormElement>('form')?.requestSubmit();
      await Promise.resolve();
    });
    await act(async () => {
      setInputValue(input(container, 'password'), 'a safe passphrase');
      container.querySelector<HTMLFormElement>('[data-testid="portable-archive-preview"]')?.requestSubmit();
      await Promise.resolve();
    });
    expect(container.textContent).toContain('Cancel archive');

    await act(async () => root.unmount());
    container.remove();
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    mocks.start.mockResolvedValue({ status: status('VERIFYING') });

    await act(async () => root.render(<PortableArchivePanel locale="en" />));
    await act(async () => {
      setInputValue(input(container, 'text'), '/safe/archive.sappa');
      container.querySelector<HTMLFormElement>('form')?.requestSubmit();
      await Promise.resolve();
    });
    await act(async () => {
      setInputValue(input(container, 'password'), 'a safe passphrase');
      container.querySelector<HTMLFormElement>('[data-testid="portable-archive-preview"]')?.requestSubmit();
      await Promise.resolve();
    });
    expect(container.textContent).not.toContain('Cancel archive');
  });

  it('cancels a durable preview before collecting a passphrase', async () => {
    mocks.cancel.mockResolvedValue({
      status: {
        ...status('CANCELLED'),
        cleanupState: 'RELEASED',
        completedAtMs: preview.cutCreatedAtMs + 1,
      },
    });
    await act(async () => root.render(<PortableArchivePanel locale="en" />));
    await act(async () => {
      setInputValue(input(container, 'text'), '/safe/archive.sappa');
      container.querySelector<HTMLFormElement>('form')?.requestSubmit();
      await Promise.resolve();
    });

    expect(container.querySelector('#portable-archive-passphrase')).not.toBeNull();
    await act(async () => {
      buttonWithText(container, 'Cancel archive').click();
      await Promise.resolve();
    });

    expect(mocks.cancel).toHaveBeenCalledWith(operationId);
    expect(container.textContent).toContain('The archive was cancelled; no file was published.');
    expect(container.querySelector('#portable-archive-passphrase')).toBeNull();
  });

  it('clears a typed passphrase even when preview cancellation fails', async () => {
    mocks.cancel.mockRejectedValue(new Error('temporary cancellation failure'));
    await act(async () => root.render(<PortableArchivePanel locale="en" />));
    await act(async () => {
      setInputValue(input(container, 'text'), '/safe/archive.sappa');
      container.querySelector<HTMLFormElement>('form')?.requestSubmit();
      await Promise.resolve();
    });
    await act(async () => {
      setInputValue(input(container, 'password'), 'a sensitive passphrase');
      buttonWithText(container, 'Cancel archive').click();
      await Promise.resolve();
    });

    expect(input(container, 'password').value).toBe('');
    expect(container.querySelector('[role="alert"]')).not.toBeNull();
  });

  it('reconciles a stale encryption cancellation against the Core-authoritative terminal state', async () => {
    mocks.start.mockResolvedValue({ status: status('ENCRYPTING') });
    mocks.status.mockImplementationOnce((_operationId: string, signal?: AbortSignal) => deferred<{ status: PortableArchiveStatus }>(signal).promise);
    mocks.status.mockResolvedValue({
      status: {
        ...status('COMPLETED'),
        cleanupState: 'RELEASED',
        completedAtMs: preview.cutCreatedAtMs + 1,
        archive: { sha256: 'd'.repeat(64), bytes: 4_096 },
      },
    });
    mocks.cancel.mockRejectedValue(new ApiCommandError('PORTABLE_ARCHIVE_NOT_CANCELLABLE', 409, undefined));
    await act(async () => root.render(<PortableArchivePanel locale="en" />));
    await act(async () => {
      setInputValue(input(container, 'text'), '/safe/archive.sappa');
      container.querySelector<HTMLFormElement>('form')?.requestSubmit();
      await Promise.resolve();
    });
    await act(async () => {
      setInputValue(input(container, 'password'), 'a safe passphrase');
      container.querySelector<HTMLFormElement>('[data-testid="portable-archive-preview"]')?.requestSubmit();
      await Promise.resolve();
    });
    await act(async () => {
      buttonWithText(container, 'Cancel archive').click();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(mocks.cancel).toHaveBeenCalledWith(operationId);
    expect(mocks.status).toHaveBeenCalledWith(operationId, expect.any(AbortSignal));
    expect(container.textContent).toContain('The archive was verified and published.');
    expect(container.querySelector('[role="alert"]')).toBeNull();
  });

  it('stops polling and reports a published archive that needs cleanup repair in both locales', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date', 'performance'] });
    mocks.start.mockResolvedValue({
      status: {
        ...status('CLEANUP_PENDING'),
        cleanupState: 'CLEANUP_PENDING',
        archive: { sha256: 'b'.repeat(64), bytes: 4_096 },
      },
    });
    mocks.status.mockResolvedValue({
      status: { ...status('CLEANUP_PENDING'), cleanupState: 'CLEANUP_PENDING', archive: { sha256: 'b'.repeat(64), bytes: 4_096 } },
    });
    await act(async () => root.render(<PortableArchivePanel locale="zh" />));
    await act(async () => {
      setInputValue(input(container, 'text'), '/safe/archive.sappa');
      container.querySelector<HTMLFormElement>('form')?.requestSubmit();
      await Promise.resolve();
    });
    await act(async () => {
      setInputValue(input(container, 'password'), 'a safe passphrase');
      container.querySelector<HTMLFormElement>('[data-testid="portable-archive-preview"]')?.requestSubmit();
      await Promise.resolve();
    });
    expect(container.querySelector('[data-testid="portable-archive-progress"]')).toBeNull();
    expect(container.querySelector('[data-testid="portable-archive-result"]')?.className).toContain('resultAttention');
    expect(container.textContent).toContain('归档已发布，但本地清理需要修复；系统会在下次启动时安全重试。');
    expect(container.textContent).toContain('b'.repeat(64));
    expect(mocks.status).toHaveBeenCalledTimes(2);
    await act(async () => vi.advanceTimersByTimeAsync(65_000));
    expect(mocks.status).toHaveBeenCalledTimes(2);
    await act(async () => root.render(<PortableArchivePanel locale="en" />));
    expect(container.textContent).toContain('The archive was published, but local cleanup needs repair');
  });

  it.each([
    new ApiRequestTimeout(`/api/v1/portable-archives/${operationId}/start`, true),
    new ApiCommandOutcomeUnknown(`/api/v1/portable-archives/${operationId}/start`, new Error('response lost')),
    new ApiCommandError('INTERNAL_ERROR', 500, undefined),
  ])('reconciles an uncertain start against the same durable operation and renders the full final receipt: %s', async (error) => {
    mocks.start.mockRejectedValue(error);
    mocks.status.mockResolvedValue({
      status: {
        ...status('COMPLETED'),
        cleanupState: 'RELEASED',
        completedAtMs: preview.cutCreatedAtMs + 1,
        archive: { sha256: 'c'.repeat(64), bytes: 4_096 },
      },
    });
    await act(async () => root.render(<PortableArchivePanel locale="en" />));
    await act(async () => {
      setInputValue(input(container, 'text'), '/safe/archive.sappa');
      container.querySelector<HTMLFormElement>('form')?.requestSubmit();
      await Promise.resolve();
    });
    await act(async () => {
      setInputValue(input(container, 'password'), 'a safe passphrase');
      container.querySelector<HTMLFormElement>('[data-testid="portable-archive-preview"]')?.requestSubmit();
      await Promise.resolve();
    });

    expect(mocks.status).toHaveBeenCalledWith(operationId, expect.any(AbortSignal));
    expect(mocks.start).toHaveBeenCalledTimes(1);
    const receipt = container.querySelector('[data-testid="portable-archive-receipt-facts"]');
    expect(receipt?.textContent).toContain('SAPPA01 v1');
    expect(receipt?.textContent).toContain(preview.cutDigest);
    expect(receipt?.textContent).toContain('source-evidence: 3 records');
    expect(receipt?.textContent).toContain('Local model artifacts: absent by design');
    expect(receipt?.querySelector('time')?.dateTime).toBe(new Date(preview.cutCreatedAtMs + 1).toISOString());
    expect(container.textContent).toContain('c'.repeat(64));
  });

  it('keeps a timed-out CUT_READY operation observable and follows a late transition to encryption without resubmitting the secret', async () => {
    mocks.start.mockRejectedValue(new ApiRequestTimeout(`/api/v1/portable-archives/${operationId}/start`, true));
    mocks.status.mockResolvedValueOnce({ status: status('CUT_READY') }).mockResolvedValueOnce({ status: status('ENCRYPTING') });
    await act(async () => root.render(<PortableArchivePanel locale="en" />));
    await act(async () => {
      setInputValue(input(container, 'text'), '/safe/archive.sappa');
      container.querySelector<HTMLFormElement>('form')?.requestSubmit();
      await Promise.resolve();
    });
    await act(async () => {
      setInputValue(input(container, 'password'), 'a safe passphrase');
      container.querySelector<HTMLFormElement>('[data-testid="portable-archive-preview"]')?.requestSubmit();
      await Promise.resolve();
      await Promise.resolve();
    });

    const waiting = container.querySelector('[data-testid="portable-archive-waiting"]');
    expect(waiting?.textContent).toContain('Waiting for confirmation');
    expect(waiting?.textContent).toContain('Check archive status');
    expect(waiting?.textContent).toContain('Cancel archive');
    expect(container.querySelector('#portable-archive-passphrase')).toBeNull();
    expect(container.textContent).not.toContain('Create encrypted archive');
    expect(mocks.start).toHaveBeenCalledTimes(1);

    await act(async () => {
      buttonWithText(container, 'Check archive status').click();
      await Promise.resolve();
    });

    expect(container.querySelector('[data-testid="portable-archive-waiting"]')).toBeNull();
    expect(container.querySelector('[data-testid="portable-archive-progress"]')?.textContent).toContain('Encrypting');
    expect(mocks.start).toHaveBeenCalledTimes(1);
  });

  it('reconciles a transient active-status read instead of abandoning the durable operation', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date', 'performance'] });
    mocks.start.mockResolvedValue({ status: status('ENCRYPTING') });
    mocks.status.mockRejectedValueOnce(new Error('transient status failure')).mockResolvedValueOnce({
      status: {
        ...status('COMPLETED'),
        cleanupState: 'RELEASED',
        completedAtMs: preview.cutCreatedAtMs + 1,
        archive: { sha256: 'd'.repeat(64), bytes: 4_096 },
      },
    });
    await act(async () => root.render(<PortableArchivePanel locale="en" />));
    await act(async () => {
      setInputValue(input(container, 'text'), '/safe/archive.sappa');
      container.querySelector<HTMLFormElement>('form')?.requestSubmit();
      await Promise.resolve();
    });
    await act(async () => {
      setInputValue(input(container, 'password'), 'a safe passphrase');
      container.querySelector<HTMLFormElement>('[data-testid="portable-archive-preview"]')?.requestSubmit();
      await Promise.resolve();
    });

    expect(mocks.status).toHaveBeenCalledTimes(2);
    expect(container.textContent).not.toContain('The archive was verified and published.');
    await act(async () => vi.advanceTimersByTimeAsync(250));
    expect(mocks.status).toHaveBeenCalledTimes(3);
    expect(container.querySelector('[data-testid="portable-archive-reconciliation"]')).toBeNull();
    expect(container.textContent).toContain('The archive was verified and published.');
    expect(container.textContent).toContain('d'.repeat(64));
  });

  it('uses bounded reconciliation and blocks a duplicate create while the outcome remains unknown', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date', 'performance'] });
    mocks.start.mockRejectedValue(new ApiRequestTimeout(`/api/v1/portable-archives/${operationId}/start`, true));
    mocks.status.mockRejectedValue(new Error('transient status failure'));
    await act(async () => root.render(<PortableArchivePanel locale="en" />));
    await act(async () => {
      setInputValue(input(container, 'text'), '/safe/archive.sappa');
      container.querySelector<HTMLFormElement>('form')?.requestSubmit();
      await Promise.resolve();
    });
    await act(async () => {
      setInputValue(input(container, 'password'), 'a safe passphrase');
      container.querySelector<HTMLFormElement>('[data-testid="portable-archive-preview"]')?.requestSubmit();
      await Promise.resolve();
    });

    expect(mocks.status).toHaveBeenCalledTimes(2);
    expect(container.querySelector('[data-testid="portable-archive-preview"]')).toBeNull();
    expect(container.querySelector('[data-testid="portable-archive-reconciliation"]')?.textContent).toContain(
      'Check this archive operation before creating again.',
    );
    await act(async () => vi.advanceTimersByTimeAsync(60_000));
    expect(mocks.status).toHaveBeenCalledTimes(34);
    expect(container.textContent).toContain('Automatic status checks are paused.');
    await act(async () => visibility('hidden'));
    await act(async () => visibility('visible'));
    await act(async () => vi.advanceTimersByTimeAsync(60_000));
    expect(mocks.status).toHaveBeenCalledTimes(34);
    expect(mocks.preview).toHaveBeenCalledTimes(1);
    expect(mocks.start).toHaveBeenCalledTimes(1);

    mocks.status.mockResolvedValue({
      status: { ...status('CANCELLED'), cleanupState: 'RELEASED', completedAtMs: preview.cutCreatedAtMs + 1 },
    });
    await act(async () => {
      buttonWithText(container, 'Check archive status').click();
      await Promise.resolve();
    });
    expect(container.textContent).toContain('The archive was cancelled; no file was published.');
    expect(mocks.status).toHaveBeenCalledTimes(35);
  });

  it('labels the live progress value and keeps a failed cleanup outcome distinct from successful publication', async () => {
    mocks.start.mockResolvedValue({ status: status('ENCRYPTING') });
    await act(async () => root.render(<PortableArchivePanel locale="en" />));
    await act(async () => {
      setInputValue(input(container, 'text'), '/safe/archive.sappa');
      container.querySelector<HTMLFormElement>('form')?.requestSubmit();
      await Promise.resolve();
    });
    await act(async () => {
      setInputValue(input(container, 'password'), 'a safe passphrase');
      container.querySelector<HTMLFormElement>('[data-testid="portable-archive-preview"]')?.requestSubmit();
      await Promise.resolve();
    });
    expect(container.querySelector('progress')?.getAttribute('aria-labelledby')).toBe('portable-archive-progress-label');

    await act(async () => root.unmount());
    container.remove();
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    mocks.start.mockResolvedValue({
      status: {
        ...status('FAILED'),
        cleanupState: 'CLEANUP_PENDING',
        failureCode: 'PORTABLE_CUT_FAILED',
        completedAtMs: preview.cutCreatedAtMs + 1,
      },
    });
    await act(async () => root.render(<PortableArchivePanel locale="en" />));
    await act(async () => {
      setInputValue(input(container, 'text'), '/safe/archive.sappa');
      container.querySelector<HTMLFormElement>('form')?.requestSubmit();
      await Promise.resolve();
    });
    await act(async () => {
      setInputValue(input(container, 'password'), 'a safe passphrase');
      container.querySelector<HTMLFormElement>('[data-testid="portable-archive-preview"]')?.requestSubmit();
      await Promise.resolve();
    });
    expect(container.querySelector('[data-testid="portable-archive-result"]')?.className).toContain('resultAttention');
    expect(container.textContent).toContain('The archive did not complete; cleanup follows its durable operation state.');
    expect(container.textContent).toContain('Local cleanup needs repair and will be retried safely at startup.');
  });
});
