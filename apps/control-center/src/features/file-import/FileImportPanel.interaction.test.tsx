// @vitest-environment happy-dom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SourceFileImportResponse } from '@sapilume/core/control-center/sources-contract';
import { FileImportPanel } from './FileImportPanel';

const mocks = vi.hoisted(() => ({ importSourceFile: vi.fn(), replaceDataUses: vi.fn() }));
vi.mock('../../api/sources-client', () => ({ sourcesClient: { importSourceFile: mocks.importSourceFile } }));
vi.mock('../../session/SessionProvider', () => ({ useSession: () => ({ replaceDataUses: mocks.replaceDataUses }) }));

const response: SourceFileImportResponse = {
  outcome: 'COMMITTED',
  sourceId: 'source-1',
  sourceRevisionId: 'revision-1',
  evidenceId: 'evidence-1',
  evidenceSpanId: 'span-1',
  mode: 'IMPORT_ONLY',
  distillationOperationId: null,
  originalSha256: 'abc',
  canonicalSha256: 'abc',
  originalByteLength: 5,
  canonicalByteLength: 5,
  transformCode: 'IDENTITY',
  dataUses: [],
};

describe('FileImportPanel request intent', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(async () => {
    mocks.importSourceFile.mockReset();
    mocks.replaceDataUses.mockReset();
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    await act(async () => root.render(<FileImportPanel locale="en" />));
  });

  afterEach(async () => {
    try {
      await act(async () => root.unmount());
    } finally {
      container.remove();
    }
  });

  async function choose(file: File): Promise<void> {
    const input = container.querySelector<HTMLInputElement>('input[type="file"]')!;
    Object.defineProperty(input, 'files', { configurable: true, value: [file] });
    await act(async () => {
      input.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(input.value).toBe('');
  }

  async function submit(): Promise<void> {
    await act(async () => {
      container.querySelector('button')!.click();
    });
  }

  it('reuses an unknown request, then permits an explicit new import of the same file', async () => {
    const file = new File(['hello'], 'notes.txt', { type: 'text/plain' });
    mocks.importSourceFile
      .mockRejectedValueOnce(new Error('response lost'))
      .mockResolvedValueOnce({ ...response, outcome: 'REPLAYED' })
      .mockResolvedValueOnce(response);
    await choose(file);
    await submit();
    await submit();
    expect(mocks.importSourceFile).toHaveBeenCalledTimes(2);
    expect(mocks.importSourceFile.mock.calls[1]![0]).toEqual(mocks.importSourceFile.mock.calls[0]![0]);
    expect(container.querySelector('[data-testid="file-import-result"]')).not.toBeNull();
    expect(container.querySelector('button')!.disabled).toBe(true);
    await choose(file);
    await submit();
    expect(mocks.importSourceFile.mock.calls[2]![0].importRequestId).not.toBe(mocks.importSourceFile.mock.calls[0]![0].importRequestId);
    expect(mocks.replaceDataUses).toHaveBeenCalledTimes(2);
  });

  it.each(['file', 'mode'] as const)('ignores an old success after the %s intent changes', async (change) => {
    let resolve!: (value: SourceFileImportResponse) => void;
    mocks.importSourceFile
      .mockReturnValueOnce(
        new Promise<SourceFileImportResponse>((done) => {
          resolve = done;
        }),
      )
      .mockResolvedValueOnce(response);
    try {
      await choose(new File(['hello'], 'first.txt', { type: 'text/plain' }));
      await act(async () => {
        const button = container.querySelector('button')!;
        button.click();
        button.click();
      });
      expect(mocks.importSourceFile).toHaveBeenCalledTimes(1);
      if (change === 'file') await choose(new File(['new'], 'second.txt', { type: 'text/plain' }));
      else
        await act(async () => {
          container.querySelector<HTMLInputElement>('[data-testid="file-import-mode-distill"]')!.click();
        });
      await act(async () => {
        resolve(response);
      });
      expect(mocks.replaceDataUses).not.toHaveBeenCalled();
      expect(container.querySelector('[data-testid="file-import-result"]')).toBeNull();
      expect(container.textContent).toContain(change === 'file' ? 'second.txt' : 'first.txt');
      expect(container.querySelector('button')!.disabled).toBe(false);
      await submit();
      expect(mocks.importSourceFile.mock.calls[1]![0].importRequestId).not.toBe(mocks.importSourceFile.mock.calls[0]![0].importRequestId);
      expect(mocks.importSourceFile.mock.calls[1]![0].mode).toBe(change === 'mode' ? 'IMPORT_AND_DISTILL' : 'IMPORT_ONLY');
    } finally {
      await act(async () => {
        resolve(response);
      });
    }
  });

  it('does not adopt a completed import after the panel unmounts', async () => {
    let resolve!: (value: SourceFileImportResponse) => void;
    mocks.importSourceFile.mockReturnValueOnce(
      new Promise<SourceFileImportResponse>((done) => {
        resolve = done;
      }),
    );
    try {
      await choose(new File(['hello'], 'notes.txt', { type: 'text/plain' }));
      await submit();
      await act(async () => root.render(null));
      await act(async () => {
        resolve(response);
      });
      expect(mocks.replaceDataUses).not.toHaveBeenCalled();
    } finally {
      await act(async () => {
        resolve(response);
      });
    }
  });
});
