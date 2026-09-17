// @vitest-environment happy-dom

import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { sessionFixture } from '../test-support/session-fixture';
import SystemPage from './SystemPage';

const { recheck, storageSummary, cleanupStorage, sessionLocale } = vi.hoisted(() => ({
  recheck: vi.fn(),
  storageSummary: vi.fn(),
  cleanupStorage: vi.fn(),
  sessionLocale: { value: 'en' as 'en' | 'zh' },
}));
vi.mock('../api/diagnostics-client', () => ({ diagnosticsClient: { recheck, storageSummary, cleanupStorage } }));
vi.mock('../session/SessionProvider', () => ({
  useSession: () => {
    const session = sessionFixture();
    return {
      session: { ...session, userControl: { ...session.userControl, locale: sessionLocale.value } },
      loadMoreNeedsAttention: vi.fn(),
      refreshFailed: false,
      cacheMaintenanceFailed: false,
      refreshedAtMs: 1,
    };
  },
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
    sessionLocale.value = 'en';
    storageSummary.mockResolvedValue({
      measuredAtMs: 1,
      databaseBytes: 0,
      walBytes: 0,
      availableDiskBytes: 0,
      warningBudgetGiB: 0,
      warningActive: false,
      counts: { sources: 0, cognitions: 0, runs: 0, packs: 0, evaluations: 0, samples: 0 },
      expiredPackCount: 0,
      packRetentionDays: 30,
      lastCleanup: null,
    });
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

  it('explains each diagnostic outcome and its next action while keeping technical codes available', async () => {
    recheck.mockResolvedValue({
      ...receipt,
      checks: [
        { ...receipt.checks[0], checkId: 'healthy', status: 'PASS', recoveryAction: 'RETRY' },
        { ...receipt.checks[0], checkId: 'not-run', status: 'SKIPPED', recoveryAction: 'CONTACT_SUPPORT' },
        { ...receipt.checks[0], checkId: 'needs-review', status: 'WARN', recoveryAction: 'OPEN_SYSTEM_DIAGNOSTICS' },
      ],
    });
    await act(async () => root.render(<SystemPage eyebrow="System" title="System" displayTitle="System" gardenPath="/garden" dataPrivacyPath="/data" />));
    const button = container.querySelector('button') as HTMLButtonElement;
    await act(async () => button.click());
    expect(container.textContent).toContain('Passed; no impact found. Next: fix the cause and retry.');
    expect(container.textContent).toContain('This check did not run; current status is unconfirmed. Next: save a support bundle and seek help.');
    expect(container.textContent).toContain('The check found an issue; related features may be unavailable. Next: inspect System diagnostics.');
    expect(container.querySelector('section[aria-labelledby="diagnostic-check-results-heading"] strong')?.textContent).toBe('System check · Installation');
    expect(container.querySelectorAll('section[aria-labelledby="diagnostic-check-results-heading"] details')).toHaveLength(3);
    expect(container.textContent).toContain('needs-review · LIFECYCLE_REVIEW_REQUIRED');
  });

  it('gives the same diagnostic recovery steps in Chinese', async () => {
    sessionLocale.value = 'zh';
    recheck.mockResolvedValue({
      ...receipt,
      checks: [
        { ...receipt.checks[0], checkId: 'healthy', status: 'PASS', recoveryAction: 'RETRY' },
        { ...receipt.checks[0], checkId: 'not-run', status: 'SKIPPED', recoveryAction: 'CONTACT_SUPPORT' },
        { ...receipt.checks[0], checkId: 'needs-review', status: 'WARN', recoveryAction: 'OPEN_SYSTEM_DIAGNOSTICS' },
      ],
    });
    await act(async () => root.render(<SystemPage eyebrow="系统" title="系统" displayTitle="系统" gardenPath="/garden" dataPrivacyPath="/data" />));
    const button = container.querySelector('button') as HTMLButtonElement;
    await act(async () => button.click());
    expect(container.textContent).toContain('检查通过，暂无影响。 下一步：修复原因后重试。');
    expect(container.textContent).toContain('此检查未运行；当前状态尚未确认。 下一步：保存诊断包并寻求支持。');
    expect(container.textContent).toContain('检查发现问题，相关功能可能暂不可用。 下一步：查看系统诊断详情。');
    expect(container.querySelector('section[aria-labelledby="diagnostic-check-results-heading"] strong')?.textContent).toBe('系统检查 · 安装');
    expect(container.textContent).toContain('技术详情');
  });
});
