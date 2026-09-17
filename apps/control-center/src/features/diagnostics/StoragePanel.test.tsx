// @vitest-environment happy-dom

import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { StoragePanel } from './StoragePanel';

const { storageSummary, cleanupStorage, clearDisplayCache } = vi.hoisted(() => ({
  storageSummary: vi.fn(),
  cleanupStorage: vi.fn(),
  clearDisplayCache: vi.fn(),
}));
vi.mock('../../api/diagnostics-client', () => ({ diagnosticsClient: { storageSummary, cleanupStorage } }));
vi.mock('../../display-cache/indexed-display-cache', () => ({ displayCache: { clear: clearDisplayCache } }));
vi.mock('react-router', () => ({ Link: ({ children, to }: { children: ReactNode; to: string }) => <a href={to}>{children}</a> }));

const summary = {
  measuredAtMs: 1_000,
  databaseBytes: 1_073_741_824,
  walBytes: 0,
  availableDiskBytes: 2_147_483_648,
  warningBudgetGiB: 1,
  warningActive: true,
  counts: { sources: 2, cognitions: 3, runs: 4, packs: 5, evaluations: 6, samples: 7 },
  expiredPackCount: 2,
  packRetentionDays: 30,
  lastCleanup: { atMs: 900, expiredPacksRemoved: 1, evolutionHistory: 'BLOCKED' },
};

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  storageSummary.mockReset();
  cleanupStorage.mockReset();
  clearDisplayCache.mockReset();
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
});

async function click(label: string): Promise<void> {
  const button = [...container.querySelectorAll('button')].find((item) => item.textContent === label);
  if (button === undefined) throw new Error(`missing button: ${label}`);
  await act(async () => button.click());
}

it('shows a measured warning, clears it on refresh, and reports only completed cleanup', async () => {
  storageSummary
    .mockResolvedValueOnce(summary)
    .mockResolvedValueOnce({ ...summary, measuredAtMs: 2_000, databaseBytes: 10, warningActive: false, lastCleanup: null })
    .mockResolvedValueOnce({ ...summary, measuredAtMs: 3_000, databaseBytes: 10, warningActive: false, lastCleanup: null });
  cleanupStorage.mockResolvedValue({ expiredPacksRemoved: 2, evolutionHistory: 'PROGRESS' });
  clearDisplayCache.mockResolvedValue(undefined);
  await act(async () => root.render(<StoragePanel locale="en" />));
  expect(container.textContent).toContain('Database and WAL reached the 1 GiB soft warning threshold');
  expect(container.textContent).toContain('2 / 3 / 4 / 5 / 6 / 7');
  expect(container.textContent).toContain('All current history is referenced');
  await click('Refresh storage summary');
  expect(container.textContent).not.toContain('Database and WAL reached');
  expect(container.textContent).not.toContain('All current history is referenced');
  await click('Clean expired Packs and unused improvement history');
  expect(cleanupStorage).toHaveBeenCalledTimes(1);
  expect(container.textContent).toContain('Removed 2 expired Pack items');
  expect(container.textContent).toContain('you can continue');
  await click('Clear display cache');
  expect(clearDisplayCache).toHaveBeenCalledTimes(1);
  expect(container.textContent).toContain('Rebuildable display cache cleared');
  expect(storageSummary).toHaveBeenCalledTimes(3);
});

it('retains the last summary when refresh fails and labels failed actions in Chinese', async () => {
  storageSummary.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce(summary).mockRejectedValueOnce(new Error('offline'));
  cleanupStorage.mockRejectedValue(new Error('blocked'));
  clearDisplayCache.mockRejectedValue(new Error('blocked'));
  await act(async () => root.render(<StoragePanel locale="zh" />));
  expect(container.textContent).toContain('容量摘要暂不可用');
  await click('刷新容量摘要');
  expect(container.textContent).toContain('数据库与 WAL 达到 1 GiB');
  await click('刷新容量摘要');
  expect(container.textContent).toContain('容量摘要暂不可用');
  expect(container.textContent).toContain('2 / 3 / 4 / 5 / 6 / 7');
  await click('清理到期 Pack 与未引用改进历史');
  expect(container.textContent).toContain('清理失败');
  expect(container.textContent).not.toContain('已清理 2 项到期 Pack');
  await click('清理展示缓存');
  expect(container.textContent).toContain('展示缓存清理失败');
});

it('keeps bounded cleanup outcomes distinct in Chinese', async () => {
  storageSummary.mockResolvedValue(summary);
  cleanupStorage
    .mockResolvedValueOnce({ expiredPacksRemoved: 3, evolutionHistory: 'PROGRESS' })
    .mockResolvedValueOnce({ expiredPacksRemoved: 0, evolutionHistory: 'SPACE' });
  await act(async () => root.render(<StoragePanel locale="zh" />));
  await click('清理到期 Pack 与未引用改进历史');
  expect(container.textContent).toContain('已清理 3 项到期 Pack');
  expect(container.textContent).toContain('可再次清理');
  await click('清理到期 Pack 与未引用改进历史');
  expect(container.textContent).toContain('已清理 0 项到期 Pack');
  expect(container.textContent).toContain('没有待清理记录');
  expect(cleanupStorage).toHaveBeenCalledTimes(2);
});
