// @vitest-environment happy-dom

import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { sessionFixture } from '../test-support/session-fixture';
import SystemPage from './SystemPage';

const { recheck } = vi.hoisted(() => ({ recheck: vi.fn() }));
vi.mock('../api/diagnostics-client', () => ({ diagnosticsClient: { recheck } }));
vi.mock('../session/SessionProvider', () => ({
  useSession: () => ({
    session: sessionFixture(),
    loadMoreNeedsAttention: vi.fn(),
    refreshFailed: false,
    cacheMaintenanceFailed: false,
    refreshedAtMs: 1,
  }),
}));
vi.mock('../features/diagnostics/DiagnosticsPanels', () => ({
  DiagnosticsSummary: () => null,
  RecentActivityPanel: () => null,
}));
vi.mock('../features/diagnostics/SupportBundlePanel', () => ({ SupportBundlePanel: () => null }));
vi.mock('../features/needs-attention/NeedsAttentionPanel', () => ({ NeedsAttentionPanel: () => null }));
vi.mock('react-router', () => ({ Link: ({ children }: { children: ReactNode }) => <span>{children}</span> }));

const receipt = {
  schema: 'DIAGNOSTIC_RUN_RECEIPT_V1' as const,
  registryVersion: 'P2_06G_DIAGNOSTIC_REGISTRY_V1' as const,
  mode: 'ONLINE' as const,
  cost: 'FULL' as const,
  status: 'WARN' as const,
  startedAtMs: 1,
  completedAtMs: 2,
  checks: [
    {
      checkId: 'installation.lifecycle',
      area: 'INSTALLATION' as const,
      status: 'WARN' as const,
      reasonCode: 'LIFECYCLE_REVIEW_REQUIRED',
      recoveryAction: 'OPEN_SYSTEM_DIAGNOSTICS' as const,
      durationMs: 1,
      facts: {},
    },
  ],
  cut: { storeRevision: 1, activePairRevision: 1, activePairBindingId: 'pair-1', ownerWatermark: 0 },
  stale: false,
};

describe('SystemPage diagnostics receipt owner', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    recheck.mockReset();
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

  it('retains the last Core-confirmed receipt when a later recheck fails', async () => {
    recheck.mockResolvedValueOnce(receipt).mockRejectedValueOnce(new Error('synthetic failure'));
    await act(async () => root.render(<SystemPage eyebrow="System" title="System" displayTitle="System" gardenPath="/garden" dataPrivacyPath="/data" />));
    const button = container.querySelector('button') as HTMLButtonElement;
    await act(async () => {
      button.click();
      await Promise.resolve();
    });
    expect(container.textContent).toContain('installation.lifecycle');
    await act(async () => {
      button.click();
      await Promise.resolve();
    });
    expect(container.textContent).toContain('Checks failed; the last Core-confirmed state is retained.');
    expect(container.textContent).toContain('installation.lifecycle');
    expect(recheck).toHaveBeenCalledTimes(2);
  });
});
