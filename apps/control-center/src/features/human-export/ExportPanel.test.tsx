// @vitest-environment happy-dom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiCommandError, ApiRequestTimeout } from '../../api/transport';
import { ExportPanel } from './ExportPanel';

const { previewExport, startExport, exportStatus, cancelExport } = vi.hoisted(() => ({
  previewExport: vi.fn(),
  startExport: vi.fn(),
  exportStatus: vi.fn(),
  cancelExport: vi.fn(),
}));
vi.mock('../../api/exports-client', () => ({
  exportsClient: { previewExport, startExport, exportStatus, cancelExport },
}));

function previewButton(container: HTMLElement): HTMLButtonElement {
  const button = [...container.querySelectorAll('button')].find((candidate) => candidate.textContent === 'Preview export');
  if (button === undefined) throw new Error('Preview export button was not rendered');
  return button;
}

async function click(element: HTMLElement): Promise<void> {
  await act(async () => {
    element.click();
    await Promise.resolve();
    await Promise.resolve();
  });
}

function exportPreview(requestId: string, includeEvidence = false) {
  return {
    preview: {
      previewId: `preview-${requestId}`,
      requestId,
      includeEvidence,
      cognitionCount: 1,
      evidenceSpanCount: includeEvidence ? 2 : 0,
      estimatedBytes: 100,
      cutDigest: '0'.repeat(64),
      status: 'ACTIVE' as const,
      createdAtMs: 1,
      expiresAtMs: 9_999_999_999_999,
    },
  };
}

const runningStatus = {
  state: 'RUNNING' as const,
  phase: 'WRITE' as const,
  processedFiles: 1,
  exportOperationId: 'export-operation',
  startedAtMs: 1,
  updatedAtMs: 2,
};

const completedStatus = {
  state: 'COMPLETED' as const,
  exportOperationId: 'export-operation',
  path: '/safe/export',
  cognitionCount: 1,
  evidenceSpanCount: 0,
  sizeBytes: 100,
  finishedAtMs: 3,
};

describe('ExportPanel preview request identity', () => {
  let container: HTMLDivElement;
  let root: Root;
  let nextUuid: number;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    nextUuid = 0;
    vi.stubGlobal('crypto', { randomUUID: () => `request-${++nextUuid}` });
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    previewExport.mockReset();
    startExport.mockReset();
    exportStatus.mockReset();
    cancelExport.mockReset();
  });

  afterEach(async () => {
    try {
      await act(async () => root.unmount());
    } finally {
      container.remove();
      vi.restoreAllMocks();
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });

  it.each(['IDLE', 'CONSUMED'] as const)('does not infer publication from %s', async (outcome) => {
    vi.useFakeTimers();
    previewExport.mockImplementation(({ requestId }: { requestId: string }) => Promise.resolve(exportPreview(requestId)));
    startExport.mockRejectedValue(
      outcome === 'IDLE' ? new ApiRequestTimeout('/api/v1/exports', true) : new ApiCommandError('EXPORT_PREVIEW_CONSUMED', 409, undefined),
    );
    exportStatus.mockResolvedValue({ status: { state: 'IDLE' } });
    await act(async () => root.render(<ExportPanel locale="en" />));
    await click(previewButton(container));
    const confirm = container.querySelector<HTMLButtonElement>('[data-testid="export-preview-summary"] button');
    if (confirm === null) throw new Error('Export confirmation missing');
    await click(confirm);
    await act(async () => vi.advanceTimersByTimeAsync(250));
    const message = container.querySelector('[data-testid="export-error"]')?.textContent;
    expect(message).toContain(outcome === 'IDLE' ? 'publication is unknown' : 'does not prove export success');
    expect(message).not.toContain('nothing was published');
    expect(message).not.toContain('was already exported');
    expect(container.querySelector('[data-testid="export-result"]')).toBeNull();
    expect(startExport).toHaveBeenCalledTimes(1);
  });

  it('observes a structured server failure without resubmitting a possibly committed export', async () => {
    vi.useFakeTimers();
    previewExport.mockImplementation(({ requestId }: { requestId: string }) => Promise.resolve(exportPreview(requestId)));
    startExport.mockRejectedValue(new ApiCommandError('INTERNAL_ERROR', 500, undefined));
    exportStatus.mockResolvedValue({ status: completedStatus });
    await act(async () => root.render(<ExportPanel locale="en" />));
    await click(previewButton(container));
    const confirm = container.querySelector<HTMLButtonElement>('[data-testid="export-preview-summary"] button');
    if (confirm === null) throw new Error('Export confirmation missing');
    await click(confirm);
    await act(async () => vi.advanceTimersByTimeAsync(250));
    expect(exportStatus).toHaveBeenCalledTimes(1);
    expect(startExport).toHaveBeenCalledTimes(1);
    expect(container.querySelector('[data-testid="export-result"]')?.textContent).toContain('/safe/export');
  });

  it('admits one start synchronously and freezes the intent until its response arrives', async () => {
    previewExport.mockImplementation(({ requestId }: { requestId: string }) => Promise.resolve(exportPreview(requestId)));
    let finishStart!: (value: { status: typeof completedStatus }) => void;
    startExport.mockReturnValue(
      new Promise((resolve) => {
        finishStart = resolve;
      }),
    );
    try {
      await act(async () => root.render(<ExportPanel locale="en" />));
      await click(previewButton(container));
      const confirm = container.querySelector<HTMLButtonElement>('[data-testid="export-preview-summary"] button');
      const destination = container.querySelector<HTMLInputElement>('input[type="text"]');
      const evidence = container.querySelectorAll<HTMLInputElement>('input[type="radio"]')[1];
      const form = container.querySelector('form');
      if (confirm === null || destination === null || evidence === undefined || form === null) throw new Error('Export controls missing');

      await act(async () => {
        confirm.click();
        confirm.click();
        evidence.click();
        form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      });
      expect(startExport).toHaveBeenCalledExactlyOnceWith({ previewRequestId: 'request-1' });
      expect(previewExport).toHaveBeenCalledTimes(1);
      expect(confirm.disabled).toBe(true);
      expect(destination.disabled).toBe(true);
      expect(container.querySelector('fieldset')?.disabled).toBe(true);
      expect(evidence.checked).toBe(false);
      expect(previewButton(container).disabled).toBe(true);
      expect(exportStatus).not.toHaveBeenCalled();

      await act(async () => finishStart({ status: completedStatus }));
      expect(container.querySelector('[data-testid="export-result"]')?.textContent).toContain('/safe/export');
      expect(container.querySelector('[data-testid="export-preview-summary"]')).toBeNull();
      expect(destination.disabled).toBe(false);
      await click(previewButton(container));
      expect(previewExport).toHaveBeenLastCalledWith({ requestId: 'request-2', includeEvidence: false });
      expect(startExport).toHaveBeenCalledTimes(1);
    } finally {
      await act(async () => finishStart({ status: completedStatus }));
    }
  });

  it('requires a fresh preview after a rejected start and releases the controls', async () => {
    previewExport.mockImplementation(({ requestId }: { requestId: string }) => Promise.resolve(exportPreview(requestId)));
    startExport.mockRejectedValue(new ApiCommandError('EXPORT_PREVIEW_EXPIRED', 409, undefined));
    await act(async () => root.render(<ExportPanel locale="en" />));
    await click(previewButton(container));
    const confirm = container.querySelector<HTMLButtonElement>('[data-testid="export-preview-summary"] button');
    if (confirm === null) throw new Error('Export confirmation missing');
    await click(confirm);
    expect(container.querySelector('[data-testid="export-error"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="export-preview-summary"]')).toBeNull();
    expect(previewButton(container).disabled).toBe(false);
    expect(exportStatus).not.toHaveBeenCalled();
    await click(previewButton(container));
    expect(previewExport).toHaveBeenLastCalledWith({ requestId: 'request-2', includeEvidence: false });
  });

  it('rotates the request id every time the content intent changes', async () => {
    previewExport.mockImplementation(({ requestId, includeEvidence }: { requestId: string; includeEvidence: boolean }) =>
      Promise.resolve({
        preview: {
          previewId: `preview-${requestId}`,
          requestId,
          includeEvidence,
          cognitionCount: 1,
          evidenceSpanCount: includeEvidence ? 2 : 0,
          estimatedBytes: 100,
          cutDigest: '0'.repeat(64),
          status: 'ACTIVE',
          createdAtMs: 1,
          expiresAtMs: 9_999_999_999_999,
        },
      }),
    );
    await act(async () => root.render(<ExportPanel locale="en" />));
    const [cognitionsOnly, withEvidence] = [...container.querySelectorAll<HTMLInputElement>('input[type="radio"]')];
    if (cognitionsOnly === undefined || withEvidence === undefined) throw new Error('Content choices were not rendered');

    await click(previewButton(container));
    await click(withEvidence);
    expect(container.querySelector('[data-testid="export-preview-summary"]')).toBeNull();
    await click(previewButton(container));
    await click(cognitionsOnly);
    await click(previewButton(container));

    expect(previewExport.mock.calls.map(([input]) => input)).toEqual([
      { requestId: 'request-1', includeEvidence: false },
      { requestId: 'request-2', includeEvidence: true },
      { requestId: 'request-3', includeEvidence: false },
    ]);
  });

  it('reuses an id for same-intent unknown-result retries but rotates it after each intent change', async () => {
    previewExport.mockRejectedValue(new Error('unknown transport outcome'));
    await act(async () => root.render(<ExportPanel locale="en" />));
    const [cognitionsOnly, withEvidence] = [...container.querySelectorAll<HTMLInputElement>('input[type="radio"]')];
    if (cognitionsOnly === undefined || withEvidence === undefined) throw new Error('Content choices were not rendered');

    await click(previewButton(container));
    await click(previewButton(container));
    await click(withEvidence);
    await click(previewButton(container));
    await click(previewButton(container));
    await click(cognitionsOnly);
    await click(previewButton(container));

    expect(previewExport.mock.calls.map(([input]) => input)).toEqual([
      { requestId: 'request-1', includeEvidence: false },
      { requestId: 'request-1', includeEvidence: false },
      { requestId: 'request-2', includeEvidence: true },
      { requestId: 'request-2', includeEvidence: true },
      { requestId: 'request-3', includeEvidence: false },
    ]);
  });

  it('pauses permanent read failures at the foreground observation boundary and completes after a manual check', async () => {
    vi.useFakeTimers();
    previewExport.mockImplementation(({ requestId }: { requestId: string }) => Promise.resolve(exportPreview(requestId)));
    startExport.mockResolvedValue({ status: runningStatus });
    exportStatus.mockRejectedValue(new Error('Core status unavailable'));
    await act(async () => root.render(<ExportPanel locale="en" />));
    await click(previewButton(container));
    const confirm = [...container.querySelectorAll('button')].find((button) => button.textContent === 'Confirm export');
    if (confirm === undefined) throw new Error('Confirm export button was not rendered');
    await click(confirm);

    await act(async () => vi.runAllTimersAsync());
    expect(container.querySelector('[data-testid="export-progress"]')?.textContent).toContain('Automatic status checks are paused');
    expect(exportStatus.mock.calls.length).toBeGreaterThan(0);
    expect(exportStatus.mock.calls.length).toBeLessThan(40);

    exportStatus.mockResolvedValue({ status: completedStatus });
    const check = [...container.querySelectorAll('button')].find((button) => button.textContent === 'Check export status');
    if (check === undefined) throw new Error('Check export status button was not rendered');
    await act(async () => {
      check.click();
      await vi.advanceTimersByTimeAsync(250);
    });
    expect(container.querySelector('[data-testid="export-result"]')?.textContent).toContain('/safe/export');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('keeps observing after start and cancel responses are lost, then renders the authoritative cancelled state', async () => {
    vi.useFakeTimers();
    previewExport.mockImplementation(({ requestId }: { requestId: string }) => Promise.resolve(exportPreview(requestId)));
    startExport.mockRejectedValue(new ApiRequestTimeout('/api/v1/exports', true));
    exportStatus
      .mockResolvedValueOnce({ status: runningStatus })
      .mockResolvedValueOnce({ status: { state: 'CANCELLED', exportOperationId: 'export-operation', finishedAtMs: 4 } });
    cancelExport.mockRejectedValue(new ApiRequestTimeout('/api/v1/exports/current/cancel', true));
    await act(async () => root.render(<ExportPanel locale="en" />));
    await click(previewButton(container));
    const confirm = [...container.querySelectorAll('button')].find((button) => button.textContent === 'Confirm export');
    if (confirm === undefined) throw new Error('Confirm export button was not rendered');
    await click(confirm);
    expect(container.querySelector('[data-testid="export-progress"]')).not.toBeNull();
    expect(container.textContent).not.toContain('Export again');

    await act(async () => vi.advanceTimersByTimeAsync(250));
    const cancel = [...container.querySelectorAll('button')].find((button) => button.textContent === 'Cancel export');
    if (cancel === undefined) throw new Error('Cancel export button was not rendered');
    await click(cancel);
    expect(container.querySelector('[data-testid="export-progress"]')).not.toBeNull();
    expect(container.textContent).not.toContain('Export again');

    await act(async () => vi.advanceTimersByTimeAsync(500));
    expect(container.querySelector('[data-testid="export-cancelled"]')).not.toBeNull();
    expect(startExport).toHaveBeenCalledTimes(1);
    expect(cancelExport).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('pauses without reading while hidden and removes the pending observation timer on unmount', async () => {
    vi.useFakeTimers();
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    previewExport.mockImplementation(({ requestId }: { requestId: string }) => Promise.resolve(exportPreview(requestId)));
    startExport.mockResolvedValue({ status: runningStatus });
    await act(async () => root.render(<ExportPanel locale="en" />));
    await click(previewButton(container));
    const confirm = [...container.querySelectorAll('button')].find((button) => button.textContent === 'Confirm export');
    if (confirm === undefined) throw new Error('Confirm export button was not rendered');
    await click(confirm);

    expect(container.querySelector('[data-testid="export-progress"]')?.textContent).toContain('Automatic status checks are paused');
    expect(exportStatus).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
    visibility.mockReturnValue('visible');
    const check = [...container.querySelectorAll('button')].find((button) => button.textContent === 'Check export status');
    if (check === undefined) throw new Error('Check export status button was not rendered');
    let releaseRead!: () => void;
    let readSignal: AbortSignal | undefined;
    const pending = new Promise<never>((_resolve, reject) => {
      releaseRead = () => reject(new Error('export fixture disposed'));
    });
    const settled = pending.catch(() => undefined);
    exportStatus.mockImplementation((signal?: AbortSignal) => {
      readSignal = signal;
      if (signal?.aborted) releaseRead();
      else signal?.addEventListener('abort', releaseRead, { once: true });
      return pending;
    });
    try {
      await click(check);
      expect(vi.getTimerCount()).toBe(1);
      await act(async () => root.unmount());
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      readSignal?.removeEventListener('abort', releaseRead);
      await act(async () => {
        releaseRead();
        await settled;
      });
      visibility.mockRestore();
    }
  });
});
