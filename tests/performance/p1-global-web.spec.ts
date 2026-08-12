import { expect, test, type Browser, type Page } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildCanonicalWebCorpus } from '../../apps/core/performance/web-performance-fixture.js';
import { startIsolatedCore } from '../../apps/core/performance/read-model-performance-runtime.js';
import { hiveTilePanDistance } from '../../apps/control-center/src/features/cognition-hive/hive-viewport.js';

const CORPUS_SIZE = 1_000;
const WARMUPS = 3;
const SAMPLES = 30;
let performanceRoot = '';
let baseDatabase = '';

type RouteKind = 'garden' | 'sources' | 'workshop' | 'hive';
type LatencyLimits = { p95: number; p99: number; max: number; responseBytes: number };

const ROUTES: ReadonlyArray<{ kind: RouteKind; path: string; limits: LatencyLimits }> = [
  { kind: 'garden', path: '/', limits: { p95: 1_500, p99: 2_200, max: 3_000, responseBytes: 16 * 1024 } },
  { kind: 'sources', path: '/sources', limits: { p95: 1_500, p99: 2_200, max: 3_000, responseBytes: 64 * 1024 } },
  { kind: 'workshop', path: '/workshop', limits: { p95: 1_500, p99: 2_200, max: 3_000, responseBytes: 64 * 1024 } },
  { kind: 'hive', path: '/hive', limits: { p95: 2_000, p99: 3_000, max: 4_000, responseBytes: 2 * 1024 * 1024 } },
];

const percentile = (values: readonly number[], fraction: number): number => {
  const sorted = [...values].sort((left, right) => left - right);
  return sorted[Math.max(0, Math.ceil(sorted.length * fraction) - 1)]!;
};

function metrics(samples: readonly number[]) {
  return {
    p50: percentile(samples, 0.5),
    p95: percentile(samples, 0.95),
    p99: percentile(samples, 0.99),
    max: Math.max(...samples),
  };
}

function assertLatency(label: string, samples: readonly number[], limits: LatencyLimits): void {
  const result = metrics(samples);
  expect(result.p95, `${label} p95`).toBeLessThanOrEqual(limits.p95);
  expect(result.p99, `${label} p99`).toBeLessThanOrEqual(limits.p99);
  expect(result.max, `${label} max`).toBeLessThanOrEqual(limits.max);
}

async function installBrowserState(page: Page, sessionToken: string): Promise<void> {
  await page.addInitScript((token) => {
    localStorage.setItem('sapilume.web-session.v1', token);
    Reflect.set(window, '__sapilumeLongTasks', []);
    new PerformanceObserver((list) => {
      const entries = Reflect.get(window, '__sapilumeLongTasks') as number[];
      entries.push(...list.getEntries().map((entry) => entry.duration));
    }).observe({ type: 'longtask', buffered: true });
  }, sessionToken);
}

async function meaningful(page: Page, kind: RouteKind): Promise<void> {
  if (kind === 'garden') {
    await expect(page.locator('[data-garden-hero]')).toBeVisible();
    await expect(page.locator('[data-garden-hero-metrics]')).toBeVisible();
    return;
  }
  const surface = page.locator(`[data-read-state="ready-data"][aria-busy="false"]`);
  await expect(surface).toBeVisible();
  if (kind === 'hive') {
    await expect(surface.locator('canvas')).toHaveAttribute('aria-busy', 'false');
    await expect.poll(async () => surface.getAttribute('data-hive-rendered-tile'))
      .toBe(await surface.getAttribute('data-hive-requested-tile'));
    await expect(surface.locator('section ul button').first()).toBeVisible();
  } else {
    await expect(surface.getByRole('listitem').first()).toBeVisible();
  }
}

async function waitForDisplayCache(page: Page): Promise<void> {
  await expect.poll(() => page.evaluate(() => new Promise<number>((resolve, reject) => {
    const request = indexedDB.open('sapilume-display-cache', 3);
    request.onerror = () => reject(request.error);
    request.onsuccess = () => {
      const database = request.result;
      const transaction = database.transaction('records', 'readonly');
      const count = transaction.objectStore('records').count();
      count.onerror = () => reject(count.error);
      count.onsuccess = () => {
        database.close();
        resolve(count.result);
      };
    };
  }))).toBeGreaterThan(0);
}

async function resetLongTasks(page: Page): Promise<void> {
  await page.evaluate(() => Reflect.set(window, '__sapilumeLongTasks', []));
}

async function longTaskMax(page: Page): Promise<number> {
  return page.evaluate(() => Math.max(0, ...(Reflect.get(window, '__sapilumeLongTasks') as number[])));
}

async function measureNavigation(page: Page, url: string, kind: RouteKind): Promise<number> {
  await resetLongTasks(page);
  const started = performance.now();
  await page.goto(url);
  await meaningful(page, kind);
  return performance.now() - started;
}

async function measureReload(page: Page, kind: RouteKind): Promise<number> {
  await resetLongTasks(page);
  const started = performance.now();
  await page.reload();
  await meaningful(page, kind);
  return performance.now() - started;
}

async function sampleRoute(
  browser: Browser,
  baseDatabase: string,
  root: string,
  kind: RouteKind,
  path: string,
  ordinal: number,
): Promise<{ coldMs: number; hotMs: number; maxLongTaskMs: number; maxResponseBytes: number; domNodes: number }> {
  const sampleDir = join(root, `${kind}-${ordinal}`);
  mkdirSync(sampleDir);
  copyFileSync(baseDatabase, join(sampleDir, 'sapilume.db'));
  const core = await startIsolatedCore(sampleDir);
  const context = await browser.newContext();
  const page = await context.newPage();
  const responseSizes: number[] = [];
  const responseReads: Promise<void>[] = [];
  page.on('response', (response) => {
    const url = new URL(response.url());
    const relevant = kind === 'sources'
      ? url.pathname === '/api/v1/sources'
      : kind === 'workshop'
        ? url.pathname === '/api/v1/cognition-operations'
        : kind === 'garden'
          ? url.pathname === '/api/v1/garden-summary'
          : url.pathname === '/api/v1/hive/tiles' || url.pathname === '/api/v1/cognitions';
    if (!relevant) return;
    responseReads.push(response.body().then((body) => { responseSizes.push(body.byteLength); }));
  });
  try {
    await installBrowserState(page, core.sessionToken);
    const coldMs = await measureNavigation(page, `${core.origin}${path}`, kind);
    if (kind !== 'garden') await waitForDisplayCache(page);
    const coldLongTask = await longTaskMax(page);
    const hotMs = await measureReload(page, kind);
    const hotLongTask = await longTaskMax(page);
    await Promise.all(responseReads);
    return {
      coldMs,
      hotMs,
      maxLongTaskMs: Math.max(coldLongTask, hotLongTask),
      maxResponseBytes: Math.max(0, ...responseSizes),
      domNodes: await page.locator('*').count(),
    };
  } finally {
    await context.close();
    await core.close();
    rmSync(sampleDir, { recursive: true, force: true });
  }
}

async function sampleHivePan(
  browser: Browser,
  baseDatabase: string,
  root: string,
): Promise<{ samples: number[]; maxLongTaskMs: number }> {
  const sampleDir = join(root, 'hive-pan');
  mkdirSync(sampleDir);
  copyFileSync(baseDatabase, join(sampleDir, 'sapilume.db'));
  const core = await startIsolatedCore(sampleDir);
  const context = await browser.newContext();
  const page = await context.newPage();
  try {
    await installBrowserState(page, core.sessionToken);
    await page.goto(`${core.origin}/hive`);
    await meaningful(page, 'hive');
    const surface = page.locator('[data-read-state="ready-data"]');
    const canvas = surface.locator('canvas');
    const samples: number[] = [];
    let maxLongTaskMs = 0;
    for (let ordinal = 0; ordinal < WARMUPS + SAMPLES; ordinal += 1) {
      await canvas.scrollIntoViewIfNeeded();
      const box = await canvas.boundingBox();
      if (box === null) throw new Error('Hive canvas has no layout box');
      const before = await surface.getAttribute('data-hive-requested-tile');
      const direction = ordinal % 2 === 0 ? -1 : 1;
      const distance = hiveTilePanDistance(1) * 1.25;
      if (box.width <= distance + 40) throw new Error(`Hive canvas is too narrow for one-tile pan: ${box.width}`);
      const startX = box.x + box.width * (direction < 0 ? 0.75 : 0.25);
      const startY = box.y + box.height / 2;
      const endX = startX + direction * distance;
      await resetLongTasks(page);
      const started = performance.now();
      await page.mouse.move(startX, startY);
      await page.mouse.down();
      await page.mouse.move(endX, startY, { steps: 2 });
      await page.mouse.up();
      await expect.poll(async () => {
        const requested = await surface.getAttribute('data-hive-requested-tile');
        const rendered = await surface.getAttribute('data-hive-rendered-tile');
        const busy = await surface.getAttribute('aria-busy');
        return requested !== before && requested === rendered && busy === 'false';
      }, {
        message: `Hive pan sample ${ordinal} must request and render a new tile; before=${before}; box=${JSON.stringify(box)}`,
        timeout: 15_000,
      }).toBe(true);
      const elapsedMs = performance.now() - started;
      maxLongTaskMs = Math.max(maxLongTaskMs, await longTaskMax(page));
      if (ordinal >= WARMUPS) samples.push(elapsedMs);
    }
    return { samples, maxLongTaskMs };
  } finally {
    await context.close();
    await core.close();
    rmSync(sampleDir, { recursive: true, force: true });
  }
}

test.beforeAll(async () => {
  performanceRoot = mkdtempSync(join(tmpdir(), 'sapilume-web-performance-'));
  const corpusDir = join(performanceRoot, 'corpus');
  mkdirSync(corpusDir);
  await buildCanonicalWebCorpus(corpusDir, CORPUS_SIZE);
  baseDatabase = join(corpusDir, 'sapilume.db');
});

test.afterAll(() => {
  if (performanceRoot !== '') rmSync(performanceRoot, { recursive: true, force: true });
});

test('P1R-08 browser paths are bounded and cache-validating', async ({ browser }) => {
  const report: Record<string, unknown> = {};
  for (const route of ROUTES) {
    const observations = [];
    for (let ordinal = 0; ordinal < WARMUPS + SAMPLES; ordinal += 1) {
      observations.push(await sampleRoute(
        browser,
        baseDatabase,
        performanceRoot,
        route.kind,
        route.path,
        ordinal,
      ));
    }
    const measured = observations.slice(WARMUPS);
    const cold = measured.map((sample) => sample.coldMs);
    const hot = measured.map((sample) => sample.hotMs);
    assertLatency(`${route.kind} cold`, cold, route.limits);
    assertLatency(`${route.kind} valid-cache reload`, hot, {
      p95: 1_200,
      p99: 1_800,
      max: 2_500,
      responseBytes: route.limits.responseBytes,
    });
    expect(Math.max(...measured.map((sample) => sample.maxLongTaskMs)), `${route.kind} long task`)
      .toBeLessThanOrEqual(100);
    expect(Math.max(...measured.map((sample) => sample.maxResponseBytes)), `${route.kind} API bytes`)
      .toBeLessThanOrEqual(route.limits.responseBytes);
    expect(Math.max(...measured.map((sample) => sample.domNodes)), `${route.kind} DOM nodes`)
      .toBeLessThanOrEqual(2_500);
    const routeReport = {
      cold: metrics(cold),
      hot: metrics(hot),
      maxLongTaskMs: Math.max(...measured.map((sample) => sample.maxLongTaskMs)),
      maxResponseBytes: Math.max(...measured.map((sample) => sample.maxResponseBytes)),
      maxDomNodes: Math.max(...measured.map((sample) => sample.domNodes)),
    };
    report[route.kind] = routeReport;
    console.info(JSON.stringify({ p1r08WebRoutePerformance: {
      route: route.kind,
      ...routeReport,
    } }));
  }
  console.info(JSON.stringify({ p1r08WebPerformance: report }));
});

test('P1R-08 Hive pan converges within the interaction budget', async ({ browser }) => {
  const pan = await sampleHivePan(browser, baseDatabase, performanceRoot);
  assertLatency('hive pan convergence', pan.samples, {
    p95: 250,
    p99: 500,
    max: 750,
    responseBytes: 2 * 1024 * 1024,
  });
  expect(pan.maxLongTaskMs, 'hive pan long task').toBeLessThanOrEqual(100);
  console.info(JSON.stringify({ p1r08HivePanPerformance: {
    ...metrics(pan.samples),
    maxLongTaskMs: pan.maxLongTaskMs,
  } }));
});

test('P1R-08 virtual lists navigate all 1000 items with a bounded accessible DOM', async ({ browser }) => {
  const sampleDir = join(performanceRoot, 'virtual-list-accessibility');
  mkdirSync(sampleDir);
  copyFileSync(baseDatabase, join(sampleDir, 'sapilume.db'));
  const core = await startIsolatedCore(sampleDir);
  const context = await browser.newContext();
  const page = await context.newPage();
  try {
    await installBrowserState(page, core.sessionToken);
    for (const [path, label] of [['/sources', 'Sources list'], ['/workshop', 'Cognition operations']] as const) {
      await page.goto(`${core.origin}${path}`);
      const list = page.getByRole('list', { name: label });
      await expect(list).toHaveAttribute('aria-busy', 'false');
      const first = list.getByRole('listitem').first();
      await expect(first).toHaveAttribute('aria-setsize', String(CORPUS_SIZE));
      await first.locator('button').focus();
      await page.keyboard.press('End');
      await expect.poll(() => page.locator('[data-virtual-index]:focus').getAttribute('data-virtual-index'))
        .toBe(String(CORPUS_SIZE - 1));
      const focusedRow = page.locator('[data-virtual-index]:focus').locator('xpath=..');
      await expect(focusedRow).toHaveAttribute('aria-posinset', String(CORPUS_SIZE));
      expect(await list.getByRole('listitem').count(), `${label} bounded window`).toBeLessThanOrEqual(20);
      const violations = (await new AxeBuilder({ page }).include(`[aria-label="${label}"]`).analyze())
        .violations.filter((violation) => violation.impact === 'serious' || violation.impact === 'critical');
      expect(violations, `${label} serious accessibility violations`).toEqual([]);
    }
  } finally {
    await context.close();
    await core.close();
    rmSync(sampleDir, { recursive: true, force: true });
  }
});
