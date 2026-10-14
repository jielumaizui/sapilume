// @vitest-environment happy-dom

import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SourceFileImportResponse } from '@sapilume/core/control-center/sources-contract';
import { sessionFixture } from './test-support/session-fixture';
import { App } from './App';

const mocks = vi.hoisted(() => ({ importSourceFile: vi.fn(), replaceDataUses: vi.fn() }));
let currentSession = sessionFixture();
vi.mock('./session/SessionProvider', () => ({
  SessionProvider: ({ children }: { children: ReactNode }) => children,
  useSession: () => ({ session: currentSession, loadState: 'ready', loadFailure: null, replaceDataUses: mocks.replaceDataUses }),
}));
vi.mock('./preferences/UiPreferencesProvider', () => ({ UiPreferencesProvider: ({ children }: { children: ReactNode }) => children }));
vi.mock('./app/inspector/InspectorOutlet', () => ({ InspectorOutlet: () => null }));
vi.mock('./api/sources-client', () => ({ sourcesClient: { importSourceFile: mocks.importSourceFile } }));
vi.mock('./app/AppRouter', async () => {
  const { FileImportPanel } = await import('./features/file-import/FileImportPanel');
  return { AppRouter: () => <FileImportPanel locale="en" /> };
});

describe('App session lifetime with an admitted file import', () => {
  let container: HTMLDivElement;
  let root: Root;
  beforeEach(() => {
    currentSession = sessionFixture();
    mocks.importSourceFile.mockReset();
    mocks.replaceDataUses.mockReset();
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
  });
  afterEach(async () => {
    try {
      await act(async () => root.unmount());
    } finally {
      container.remove();
    }
  });

  it.each(['installation', 'user', 'session'] as const)('discards old import UI on %s replacement but keeps ordinary refresh state', async (changed) => {
    const imported: SourceFileImportResponse = {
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
    let resolve!: (value: SourceFileImportResponse) => void;
    mocks.importSourceFile.mockReturnValue(
      new Promise<SourceFileImportResponse>((done) => {
        resolve = done;
      }),
    );
    try {
      await act(async () => root.render(<App />));
      await act(async () => vi.dynamicImportSettled());
      const fileInput = container.querySelector<HTMLInputElement>('input[type="file"]')!;
      Object.defineProperty(fileInput, 'files', { configurable: true, value: [new File(['hello'], 'old-session.txt', { type: 'text/plain' })] });
      await act(async () => {
        fileInput.dispatchEvent(new Event('change', { bubbles: true }));
      });
      currentSession = {
        ...currentSession,
        csrfToken: 'rotated',
        readModels: {
          ...currentSession.readModels,
          hive: {
            ...currentSession.readModels.hive,
            ownerWatermark: 9,
          },
        },
      };
      await act(async () => root.render(<App />));
      expect(container.querySelector('input[type="file"]')).toBe(fileInput);
      expect(container.textContent).toContain('old-session.txt');
      await act(async () => {
        container.querySelector('button')!.click();
      });
      expect(mocks.importSourceFile).toHaveBeenCalledTimes(1);
      currentSession =
        changed === 'installation'
          ? { ...currentSession, installationId: 'next-installation' }
          : changed === 'user'
            ? { ...currentSession, userControl: { ...currentSession.userControl, userId: 'next-user' } }
            : { ...currentSession, sessionId: 'next-session' };
      await act(async () => root.render(<App />));
      expect(container.querySelector('input[type="file"]')).not.toBe(fileInput);
      expect(container.textContent).not.toContain('old-session.txt');
      await act(async () => {
        resolve(imported);
      });
      expect(mocks.replaceDataUses).not.toHaveBeenCalled();
      expect(container.querySelector('[data-testid="file-import-result"]')).toBeNull();
      expect(container.querySelector('button')!.disabled).toBe(true);
    } finally {
      await act(async () => {
        resolve(imported);
      });
    }
  });
});
