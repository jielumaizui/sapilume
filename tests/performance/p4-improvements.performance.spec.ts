import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from '@playwright/test';
import { startIsolatedCore, percentile } from '../../apps/core/performance/read-model-performance-runtime.js';

test('P4 Improvements loads within budget and stops reading after navigation away', async ({ browser }) => {
  const root = mkdtempSync(join(tmpdir(), 'sapilume-p4-web-performance-'));
  let core: Awaited<ReturnType<typeof startIsolatedCore>> | undefined;
  let context: Awaited<ReturnType<typeof browser.newContext>> | undefined;
  try {
    core = await startIsolatedCore(root);
    context = await browser.newContext();
    const page = await context.newPage();
    await page.addInitScript((token) => {
      localStorage.setItem('sapilume.web-session.v1', token);
      Reflect.set(window, '__sapilumeLongTasks', []);
      new PerformanceObserver((list) => {
        const tasks = Reflect.get(window, '__sapilumeLongTasks') as number[];
        tasks.push(...list.getEntries().map((entry) => entry.duration));
      }).observe({ type: 'longtask', buffered: true });
      document.addEventListener(
        'DOMContentLoaded',
        () => {
          const ready = () => {
            if (Reflect.get(window, '__sapilumeImprovementsReadyAt') !== undefined) return;
            const programme = document.querySelector('#improvement-programme');
            const summary = document.querySelector('#improvement-current-summary');
            const mode = document.querySelector('[aria-labelledby="improvement-programme"] [data-status-tone]');
            if (programme === null || summary === null || mode?.textContent !== 'Arrange only') return;
            observer.disconnect();
            requestAnimationFrame(() => Reflect.set(window, '__sapilumeImprovementsReadyAt', performance.now()));
          };
          const observer = new MutationObserver(ready);
          observer.observe(document, { childList: true, subtree: true });
          ready();
        },
        { once: true },
      );
    }, core.sessionToken);
    const responseBytes: number[] = [];
    const responseReads: Promise<void>[] = [];
    let eagerEvaluationReads = 0;
    page.on('response', (response) => {
      const path = new URL(response.url()).pathname;
      if (!path.startsWith('/api/v1/evolution')) return;
      if (path === '/api/v1/evolution/evaluations') eagerEvaluationReads += 1;
      responseReads.push(
        response.body().then((body) => {
          responseBytes.push(body.byteLength);
        }),
      );
    });
    await page.goto(core.origin);
    await page.getByRole('button', { name: 'English', exact: true }).click();
    await page.getByRole('button', { name: '我知道了，继续 / Got it, continue', exact: true }).click();
    await page.getByRole('button', { name: 'Finish and open the Control Center', exact: true }).click();
    await expect(page.locator('[data-garden-hero]')).toBeVisible();
    const samples: number[] = [];
    const harnessSamples: number[] = [];
    const longTasks: number[] = [];
    const url = `${core.origin}/improvements`;
    for (let index = 0; index < 33; index += 1) {
      await page.evaluate(() => Reflect.set(window, '__sapilumeLongTasks', []));
      const started = performance.now();
      await page.goto(url, { waitUntil: 'domcontentloaded' });
      await expect(page.getByRole('heading', { name: 'Improvement programme' })).toBeVisible();
      await expect(page.locator('[aria-labelledby="improvement-programme"] [data-status-tone]')).toHaveText('Arrange only');
      await expect.poll(() => page.evaluate(() => Reflect.get(window, '__sapilumeImprovementsReadyAt'))).toBeTruthy();
      const readyAt = await page.evaluate(() => Reflect.get(window, '__sapilumeImprovementsReadyAt') as number | undefined);
      if (readyAt === undefined) throw new Error('browser did not mark the usable Improvements screen');
      if (index >= 3) {
        samples.push(readyAt);
        harnessSamples.push(performance.now() - started);
        longTasks.push(await page.evaluate(() => Math.max(0, ...(Reflect.get(window, '__sapilumeLongTasks') as number[]))));
      }
    }
    await Promise.all(responseReads);
    const maxLongTask = Math.max(0, ...longTasks);
    const evaluationRows = await page.locator('section[aria-labelledby="improvement-evaluations"] li').count();
    const maxResponseBytes = Math.max(0, ...responseBytes);
    console.info(
      `P4 Improvements web performance: ${JSON.stringify({
        samples: samples.length,
        p95Ms: percentile(samples, 0.95),
        harnessP95Ms: percentile(harnessSamples, 0.95),
        maxLongTask,
        evaluationRows,
        maxResponseBytes,
        eagerEvaluationReads,
      })}`,
    );
    expect(percentile(samples, 0.95)).toBeLessThanOrEqual(500);
    expect(evaluationRows).toBeLessThanOrEqual(60);
    expect(maxLongTask).toBeLessThanOrEqual(50);
    expect(maxResponseBytes).toBeLessThanOrEqual(128 * 1024);
    expect(eagerEvaluationReads).toBe(0);
    let offPageReads = 0;
    await page.goto(`${core.origin}/settings`);
    await expect(page.locator('[data-configuration-key="storage.warning_budget_gib"]')).toBeVisible();
    page.on('request', (request) => {
      if (new URL(request.url()).pathname.startsWith('/api/v1/evolution')) offPageReads += 1;
    });
    await page.waitForTimeout(1_000);
    expect(offPageReads).toBe(0);
  } finally {
    await context?.close();
    await core?.close();
    rmSync(root, { recursive: true, force: true });
  }
});
