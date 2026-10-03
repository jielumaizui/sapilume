import { rmSync } from 'node:fs';
import { resolve } from 'node:path';
import { chromium, expect, test } from '@playwright/test';
import { createCapabilityLoadCorpus } from '../../apps/core/performance/p6-capability-corpus.js';
import type { RunningCore } from '../../apps/core/src/composition/root.js';
import { openControlCenter } from '../../apps/core/dist/composition/control-center-launcher.js';
import { expectLayoutIntegrity, expectNoSeriousAccessibilityViolations } from '../e2e/control-center-fixture.js';
import { withOwnedBrowserProfile } from '../e2e/owned-browser-profile.js';

const roots: string[] = [],
  cores: RunningCore[] = [];
test.use({ actionTimeout: 30_000 });
test.afterEach(async () => {
  for (const core of cores.splice(0)) await core.close();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
const p95 = (values: readonly number[]) => [...values].sort((a, b) => a - b)[Math.ceil(values.length * 0.95) - 1]!;

test('P6 Workshop reads a bounded page of 1000 canonical problems and executions, with keyboard, zoom and honest active capability state', async ({ page }) => {
  const f = await createCapabilityLoadCorpus(roots, cores, resolve('apps/control-center/dist'));
  const opened = await openControlCenter({ runtimeRoot: f.platform.defaultDataDir() }, f.platform);
  const url = new URL(opened.openUrl);
  url.pathname = '/workshop';
  const bytes: number[] = [];
  const payloads: Promise<void>[] = [];
  page.on('response', (response) => {
    if (!/\/api\/v1\/(?:problems(?:\?|$)|improvements\/capabilities(?:\?|$))/u.test(response.url())) return;
    payloads.push(
      response.body().then((body) => {
        bytes.push(body.length);
      }),
    );
  });
  await page.addInitScript(() => {
    Reflect.set(window, '__p6LongTasks', []);
    new PerformanceObserver((list) => {
      (Reflect.get(window, '__p6LongTasks') as number[]).push(...list.getEntries().map((entry) => entry.duration));
    }).observe({ type: 'longtask', buffered: true });
  });
  await page.goto(url.href);
  const panel = page.getByRole('region', { name: 'Problem analysis', exact: true });
  const saved = panel.getByRole('region', { name: 'Saved questions', exact: true });
  const samples: number[] = [],
    detailSamples: number[] = [],
    longTasks: number[] = [];
  for (let index = 0; index < 33; index++) {
    const started = performance.now();
    await page.reload();
    await expect(saved.locator('li')).toHaveCount(20);
    await expect(saved.locator('li button').first()).toBeVisible();
    await page.evaluate(() => new Promise<void>((done) => requestAnimationFrame(() => requestAnimationFrame(() => done()))));
    const loaded = performance.now();
    await saved.locator('li button').first().focus();
    await page.keyboard.press('Enter');
    const current = panel.getByRole('region', { name: 'Current question', exact: true });
    await expect(current.getByRole('status')).toHaveText('Analysis ready');
    await expect(current.getByRole('table', { name: 'Group measurements', exact: true })).toContainText('12');
    await expect(current.getByRole('combobox', { name: 'Analysis method', exact: true }).locator('option')).toHaveCount(3);
    await page.evaluate(() => new Promise<void>((done) => requestAnimationFrame(() => done())));
    if (index >= 3) {
      samples.push(loaded - started);
      detailSamples.push(performance.now() - loaded);
      longTasks.push(...(await page.evaluate(() => Reflect.get(window, '__p6LongTasks') as number[])));
    }
    expect(await page.locator('*').count()).toBeLessThan(3000);
  }
  const firstQuestion = await saved.locator('li button').first().textContent();
  await saved.getByRole('button', { name: 'Next questions page', exact: true }).click();
  await expect(saved.locator('li')).toHaveCount(20);
  await expect(saved.locator('li button').first()).not.toHaveText(firstQuestion!);
  await saved.getByRole('button', { name: 'First questions page', exact: true }).click();
  await expect(saved.locator('li button').first()).toHaveText(firstQuestion!);
  await expectNoSeriousAccessibilityViolations(page, 'P6 1000 item corpus');
  await page.setViewportSize({ width: 320, height: 900 });
  await page.evaluate(() => {
    document.documentElement.style.fontSize = '200%';
  });
  await expectLayoutIntegrity(page, 'P6 1000 item corpus 200%');
  await withOwnedBrowserProfile(
    'P6 200%/400% Chrome zoom',
    {
      launch: (profile) =>
        chromium.launchPersistentContext(profile, {
          channel: 'chrome',
          headless: true,
          locale: 'en-US',
          viewport: { width: 1280, height: 900 },
        }),
    },
    async (context) => {
      const zoomPage = context.pages()[0] ?? (await context.newPage());
      context.setDefaultTimeout(30_000);
      const baselinePixelRatio = await zoomPage.evaluate(() => window.devicePixelRatio);
      const fresh = await openControlCenter({ runtimeRoot: f.platform.defaultDataDir() }, f.platform);
      const zoomUrl = new URL(fresh.openUrl);
      zoomUrl.pathname = '/workshop';
      for (const scale of ['200%', '400%']) {
        console.info(`P6_CHROME_ZOOM ${scale}: settings`);
        await zoomPage.goto('chrome://settings/appearance');
        await zoomPage
          .getByRole('combobox')
          .filter({ has: zoomPage.getByRole('option', { name: scale, exact: true }) })
          .selectOption({ label: scale });
        console.info(`P6_CHROME_ZOOM ${scale}: workshop`);
        await zoomPage.goto(zoomUrl.href);
        zoomUrl.hash = '';
        const viewport = await zoomPage.evaluate(() => ({ width: window.innerWidth, height: window.innerHeight, pixelRatio: window.devicePixelRatio }));
        console.info(`P6_CHROME_ZOOM ${scale}: ${JSON.stringify(viewport)}`);
        expect(viewport.pixelRatio).toBeCloseTo((baselinePixelRatio * Number.parseInt(scale, 10)) / 100, 1);
        const zoomSaved = zoomPage.getByRole('region', { name: 'Saved questions', exact: true });
        await expect(zoomSaved.locator('li')).toHaveCount(20);
        await zoomSaved.locator('li button').first().click();
        await expect(zoomPage.getByRole('table', { name: 'Group measurements', exact: true })).toContainText('12');
        await expectLayoutIntegrity(zoomPage, `P6 real Chrome ${scale}`);
        await expectNoSeriousAccessibilityViolations(zoomPage, `P6 real Chrome ${scale}`);
        console.info(`P6_CHROME_ZOOM ${scale}: verified`);
      }
    },
  );
  await Promise.all(payloads);
  const result = {
    corpus: 1000,
    activeCapabilities: 1,
    warmups: 3,
    samples: 30,
    listP95Ms: p95(samples),
    detailP95Ms: p95(detailSamples),
    maxResponseBytes: Math.max(...bytes),
    maxLongTaskMs: Math.max(0, ...longTasks),
  };
  process.stdout.write(`${JSON.stringify({ schema: 'P6_CAPABILITY_BROWSER_PERFORMANCE_V1', ...result })}\n`);
  expect(bytes.length).toBeGreaterThan(0);
  expect(result.listP95Ms).toBeLessThanOrEqual(2000);
  expect(result.detailP95Ms).toBeLessThanOrEqual(1000);
  expect(result.maxResponseBytes).toBeLessThanOrEqual(65536);
  expect(result.maxLongTaskMs).toBeLessThan(50);
  await page.screenshot({ path: 'test-results/p6-capability-performance.png', fullPage: true });
});
