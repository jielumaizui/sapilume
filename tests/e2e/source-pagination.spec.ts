import type { SourceLibraryResponse } from '../../apps/core/src/adapters/loopback-http/contracts/sources.js';
import { type Browser, expect, navigateTo, openReadyControlCenter, test } from './control-center-fixture';
import { runE2EWithCleanup } from './process-message';

for (const count of [30_000, 300_000]) {
  test(`Sources End and Home preserve ${count} rows through paginated HTTP responses`, async ({ browser }: { browser: Browser }, testInfo) => {
    test.setTimeout(180_000);
    const context = await browser.newContext({ locale: 'en-US' });
    await runE2EWithCleanup('Source pagination browser', async () => {
      const page = await context.newPage();
      await openReadyControlCenter(page);
      let template: SourceLibraryResponse | undefined;
      let calls = 0;
      let responseBytes = 0;
      const errors: string[] = [];
      page.on('pageerror', (error) => errors.push(error.message));
      await page.route('**/api/v1/sources**', async (route) => {
        const url = new URL(route.request().url());
        if (url.pathname !== '/api/v1/sources') return route.continue();
        template ??= (await (await route.fetch()).json()) as SourceLibraryResponse;
        const offset = Number(url.searchParams.get('cursor') ?? 0);
        calls++;
        const rows = Array.from({ length: Math.min(100, count - offset) }, (_, index) => ({
          sourceId: `source-${offset + index}`,
          sourceKind: 'FILE' as const,
          originAgentId: null,
          latestRevisionId: `revision-${offset + index}`,
          latestRevisionSeq: 1,
          latestRevisionKind: 'FILE_IMPORT' as const,
          displayName: `Record ${String(offset + index).padStart(6, '0')}`,
          folderId: null,
          folderPath: null,
          organizationRevision: 1,
          receivedAtMs: 1,
          sourceGeneration: 1,
          lifecycleState: 'ACTIVE' as const,
          evidenceSpanCount: 1,
          referencedOperationCount: 0,
          coverageState: 'PROCESSED' as const,
        }));
        const response: SourceLibraryResponse = { ...template, rows, totalCount: count, nextCursor: offset + 100 < count ? String(offset + 100) : null };
        const body = JSON.stringify(response);
        responseBytes += Buffer.byteLength(body);
        await route.fulfill({ status: 200, contentType: 'application/json', body });
      });
      await navigateTo(page, '/sources');
      const list = page.getByRole('list', { name: 'Sources list', exact: true });
      await expect(list.getByRole('button').first()).toContainText('Record 000000');
      await list.getByRole('button').first().focus();
      const cdp = await context.newCDPSession(page);
      await cdp.send('Performance.enable');
      const before = await cdp.send('Performance.getMetrics');
      await page.evaluate(() => {
        const tasks: number[] = [];
        Object.assign(window, { sourcePaginationLongTasks: tasks });
        new PerformanceObserver((entries) => tasks.push(...entries.getEntries().map((entry) => entry.duration))).observe({ type: 'longtask' });
      });
      const start = performance.now();
      await page.keyboard.press('End');
      await expect(list.getByRole('button', { name: new RegExp(`^Record ${String(count - 1).padStart(6, '0')}`) })).toBeFocused({ timeout: 120_000 });
      const endMs = performance.now() - start;
      expect(calls).toBe(count / 100);
      const mountedRows = await list.getByRole('listitem').count();
      expect(mountedRows).toBeLessThan(20);
      await expect(list.locator(`[aria-posinset="${count}"]`)).toHaveAttribute('aria-setsize', String(count));
      const after = await cdp.send('Performance.getMetrics');
      const longTasks = await page.evaluate(() => (window as unknown as { sourcePaginationLongTasks: number[] }).sourcePaginationLongTasks);
      const homeStart = performance.now();
      await page.keyboard.press('Home');
      await expect(list.getByRole('button', { name: /^Record 000000/ })).toBeFocused();
      const homeMs = performance.now() - homeStart;
      await page.keyboard.press('PageDown');
      await expect(list.locator('[data-virtual-index="5"]')).toBeFocused();
      expect(calls).toBe(count / 100);
      expect(errors).toEqual([]);
      await testInfo.attach('source-pagination-measurements', {
        body: JSON.stringify(
          {
            count,
            calls,
            responseBytes,
            mountedRows,
            endMs,
            homeMs,
            longTasks,
            browser: browser.version(),
            before,
            after,
            scope: 'Real production page and typed HTTP client with intercepted Source summaries; no synthetic Source rows written to SQLite.',
          },
          null,
          2,
        ),
        contentType: 'application/json',
      });
    }, [() => context.close()]);
  });
}
