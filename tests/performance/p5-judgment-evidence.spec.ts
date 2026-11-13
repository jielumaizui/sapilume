import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test } from '@playwright/test';
import { createJudgmentStandardCorpus } from '../../apps/core/performance/p5-judgment-corpus.js';
import { COGNITION_HIVE_TILE_ROUTE, COGNITION_LIST_ROUTE } from '../../apps/core/src/adapters/loopback-http/contracts/hive.js';
import { type RunningCore, startCore } from '../../apps/core/src/composition/root.js';
import { openControlCenter } from '../../apps/core/src/composition/control-center-launcher.js';
import { FakePlatformAdapter } from '../../apps/core/src/platform/platform-adapter.js';
import { freePort, loopbackHttp } from '../../apps/core/src/test-support/core-start-fixture.js';
import { ISOLATED_AGENT_PROBES } from '../../apps/core/src/test-support/isolated-agent-probes.mjs';

const COUNT = 1_000;
const WARMUPS = 3;
const SAMPLES = 30;

function percentile(values: readonly number[], fraction: number) {
  const sorted = [...values].sort((left, right) => left - right);
  return sorted[Math.ceil(sorted.length * fraction) - 1]!;
}

test('P5 judgment Hive lists and inspects 1000 canonical current standards within the browser budget', async ({ browser }) => {
  const root = mkdtempSync(join(tmpdir(), 'sapilume-p5-web-performance-'));
  const dataDir = join(root, 'data');
  const uiDir = fileURLToPath(new URL('../../apps/control-center/dist/', import.meta.url));
  const platform = new FakePlatformAdapter(dataDir);
  let core: RunningCore | undefined;
  let context: Awaited<ReturnType<typeof browser.newContext>> | undefined;
  try {
    const compiledStart = (await import('../../apps/core/dist/composition/root.js')).startCore as unknown as typeof startCore;
    core = await compiledStart({ dataDir, uiDir, platform, port: await freePort(), autoOpen: false, ...ISOLATED_AGENT_PROBES });
    core.stack.userControl.acknowledgeBookmark();
    core.stack.userControl.completeOnboarding('en');
    core.stack.p5Settings.configure({
      p5Enabled: true,
      judgmentStandardFormationEnabled: true,
      proactiveReviewEnabled: true,
      expectedP5Revision: 0,
      expectedJudgmentStandardFormationRevision: 0,
      expectedProactiveReviewRevision: 0,
    });
    const { revisions, cognitions } = createJudgmentStandardCorpus(core, COUNT, 3);
    expect(new Set(revisions).size).toBe(COUNT);
    expect(new Set(cognitions).size).toBe(COUNT);
    await expect
      .poll(
        async () => {
          await core!.stack.durableWorkRunner.runDueNow({ lanes: ['MAINTENANCE'] });
          return core!.stack.db.get<{ count: number }>("SELECT count(*) AS count FROM app_cognition_fts_work_receipts WHERE status <> 'done'")?.count;
        },
        { timeout: 30_000, message: 'P5 browser cognition index must finish before measurement' },
      )
      .toBe(0);
    const opened = await openControlCenter({ runtimeRoot: dataDir }, platform);
    const ticket = new URLSearchParams(new URL(opened.openUrl).hash.slice(1)).get('sapilume-bootstrap');
    if (ticket === null) throw new Error('P5 browser session ticket missing');
    const canonical = new URL(core.url);
    const bootstrap = await loopbackHttp({
      port: core.port,
      path: '/api/v1/session/bootstrap',
      method: 'POST',
      headers: { host: canonical.host, origin: canonical.origin, 'content-type': 'application/json' },
      body: JSON.stringify({ ticket }),
    });
    if (bootstrap.status !== 200) throw new Error(`P5 browser session bootstrap failed: ${bootstrap.status}`);
    const { sessionToken } = JSON.parse(bootstrap.body) as { sessionToken: string };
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
        'click',
        (event) => {
          if (!(event.target instanceof Element) || event.target.closest('a[href="/hive"]') === null) return;
          Reflect.set(window, '__p5HiveClickAt', performance.now());
          let listScheduled = false;
          let tileScheduled = false;
          const observer = new MutationObserver(() => {
            const hive = document.querySelector('[data-hive-requested-tile]');
            if (hive === null) return;
            if (!listScheduled && document.querySelector('section[aria-label="Cognition list (keyboard and screen-reader equivalent)"] ul button') !== null) {
              listScheduled = true;
              requestAnimationFrame(() => requestAnimationFrame(() => Reflect.set(window, '__p5HiveListReadyAt', performance.now())));
            }
            if (!tileScheduled && hive.getAttribute('aria-busy') === 'false') {
              tileScheduled = true;
              requestAnimationFrame(() => requestAnimationFrame(() => Reflect.set(window, '__p5HiveTileReadyAt', performance.now())));
            }
            if (listScheduled && tileScheduled) observer.disconnect();
          });
          observer.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['data-read-state', 'aria-busy'] });
        },
        true,
      );
      document.addEventListener(
        'click',
        (event) => {
          const button =
            event.target instanceof Element
              ? event.target.closest('section[aria-label="Cognition list (keyboard and screen-reader equivalent)"] ul button')
              : null;
          if (button === null) return;
          const clickedAt = performance.now();
          const observer = new MutationObserver(() => {
            if (button.getAttribute('aria-pressed') !== 'true') return;
            observer.disconnect();
            requestAnimationFrame(() => Reflect.set(window, '__p5HivePressLatencyMs', performance.now() - clickedAt));
          });
          observer.observe(button, { attributes: true, attributeFilter: ['aria-pressed'] });
        },
        true,
      );
    }, sessionToken);
    const startupSamples: number[] = [];
    const listSamples: number[] = [];
    const tileSamples: number[] = [];
    const harnessListSamples: number[] = [];
    const interactionSamples: number[] = [];
    const detailSamples: number[] = [];
    const longTasks: number[] = [];
    const apiSamples: number[] = [];
    const postApiSamples: number[] = [];
    const apiFinishes: number[] = [];
    page.on('requestfinished', (request) => {
      const path = new URL(request.url()).pathname;
      if (path === COGNITION_LIST_ROUTE || path === COGNITION_HIVE_TILE_ROUTE) apiFinishes.push(performance.now());
    });
    for (let index = 0; index < WARMUPS + SAMPLES; index += 1) {
      const startupStarted = performance.now();
      await page.goto(canonical.origin, { waitUntil: 'domcontentloaded' });
      await expect(page.locator('[data-garden-hero]')).toBeVisible();
      const startupReady = performance.now();
      apiFinishes.length = 0;
      await page.getByRole('link', { name: 'Cognition Hive', exact: true }).click();
      const hive = page.locator('[data-hive-requested-tile]');
      const first = page.getByRole('region', { name: 'Cognition list (keyboard and screen-reader equivalent)', exact: true }).locator('ul button').first();
      await expect(first).toBeVisible();
      const listed = performance.now();
      await expect(hive).toHaveAttribute('aria-busy', 'false');
      await expect(hive).toHaveAttribute('data-read-state', 'ready-data');
      await expect(hive.locator('canvas')).toHaveAttribute('aria-busy', 'false');
      const tileReady = performance.now();
      await page.waitForFunction(
        () => typeof Reflect.get(window, '__p5HiveListReadyAt') === 'number' && typeof Reflect.get(window, '__p5HiveTileReadyAt') === 'number',
      );
      const visual = await page.evaluate(() => ({
        clickAt: Reflect.get(window, '__p5HiveClickAt') as number | undefined,
        listAt: Reflect.get(window, '__p5HiveListReadyAt') as number | undefined,
        tileAt: Reflect.get(window, '__p5HiveTileReadyAt') as number | undefined,
      }));
      if (visual.clickAt === undefined || visual.listAt === undefined || visual.tileAt === undefined) throw new Error('P5 Hive browser paint markers missing');
      await first.click();
      const inspector = page.getByRole('dialog', { name: 'Cognition Hive' });
      await expect(inspector.getByRole('heading', { name: 'Structured rule', exact: true })).toBeVisible();
      const inspected = performance.now();
      const pressLatency = await page.evaluate(() => Reflect.get(window, '__p5HivePressLatencyMs') as number | undefined);
      if (pressLatency === undefined) throw new Error('P5 Hive click feedback marker missing');
      if (index >= WARMUPS) {
        startupSamples.push(startupReady - startupStarted);
        listSamples.push(visual.listAt - visual.clickAt);
        tileSamples.push(visual.tileAt - visual.clickAt);
        harnessListSamples.push(listed - startupReady);
        interactionSamples.push(pressLatency);
        detailSamples.push(inspected - tileReady);
        const lastApi = Math.max(0, ...apiFinishes);
        if (lastApi > 0) {
          apiSamples.push(lastApi - startupReady);
          postApiSamples.push(tileReady - lastApi);
        }
        longTasks.push(await page.evaluate(() => Math.max(0, ...(Reflect.get(window, '__sapilumeLongTasks') as number[]))));
      }
    }
    const metrics = {
      corpus: COUNT,
      historicalRevisions: 3,
      warmups: WARMUPS,
      samples: SAMPLES,
      node: process.version,
      platform: process.platform,
      arch: process.arch,
      startupSamplesMs: startupSamples,
      listSamplesMs: listSamples,
      tileSamplesMs: tileSamples,
      detailSamplesMs: detailSamples,
      apiSamplesMs: apiSamples,
      navigationSamplesMs: harnessListSamples,
      interactionSamplesMs: interactionSamples,
      longTaskSamplesMs: longTasks,
      startupP95Ms: percentile(startupSamples, 0.95),
      listP95Ms: percentile(listSamples, 0.95),
      tileP95Ms: percentile(tileSamples, 0.95),
      harnessListP95Ms: percentile(harnessListSamples, 0.95),
      interactionP95Ms: percentile(interactionSamples, 0.95),
      detailP95Ms: percentile(detailSamples, 0.95),
      apiSamples: apiSamples.length,
      apiP95Ms: apiSamples.length === 0 ? null : percentile(apiSamples, 0.95),
      postApiP95Ms: postApiSamples.length === 0 ? null : percentile(postApiSamples, 0.95),
      maxLongTaskMs: Math.max(...longTasks),
    };
    console.info(`P5 judgment Hive web performance: ${JSON.stringify(metrics)}`);
    expect(metrics.startupP95Ms).toBeLessThanOrEqual(1_500);
    expect(metrics.listP95Ms).toBeLessThanOrEqual(750);
    expect(metrics.tileP95Ms).toBeLessThanOrEqual(2_000);
    expect(metrics.detailP95Ms).toBeLessThanOrEqual(1_000);
    expect(metrics.interactionP95Ms).toBeLessThanOrEqual(100);
    expect(metrics.maxLongTaskMs).toBeLessThan(50);
  } finally {
    await context?.close();
    await core?.close();
    rmSync(root, { recursive: true, force: true });
  }
});
