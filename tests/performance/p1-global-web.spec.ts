import { copyFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import AxeBuilder from '@axe-core/playwright';
import { type Browser, type BrowserContext, type CDPSession, chromium, expect, type Page, type Request, test } from '@playwright/test';
import { HIVE_TILE_SIZE, hivePosition } from '../../apps/control-center/src/features/cognition-hive/hive-viewport.js';
import { startIsolatedCore } from '../../apps/core/performance/read-model-performance-runtime.js';
import { buildCanonicalWebCorpus } from '../../apps/core/performance/web-performance-fixture.js';
import { completedResponseBytes, type EndpointResponseSample, requiredEndpointBudgetFailures } from '../../apps/core/performance/web-response-budget.js';
import { COGNITION_HIVE_TILE_ROUTE, COGNITION_LIST_ROUTE } from '../../apps/core/src/adapters/loopback-http/contracts/hive.js';

const CORPUS_SIZE = 1_000;
const WARMUPS = 3;
const SAMPLES = 30;
const COLD_STARTUP_SAMPLES = process.platform === 'win32' ? 20 : 5;
let performanceRoot = '';
let baseDatabase = '';

type RouteKind = 'garden' | 'sources' | 'workshop' | 'hive';
type LatencyLimits = { p95: number; p99: number; max: number; responseBytes: number };
type ScriptWork = { scriptDurationMs: number };
type ModuleTrace = { parseMs: number; compileMs: number; evaluateMs: number };

const ROUTES: ReadonlyArray<{ kind: RouteKind; path: string; limits: LatencyLimits }> = [
  { kind: 'garden', path: '/', limits: { p95: 1_500, p99: 2_200, max: 3_000, responseBytes: 16 * 1024 } },
  { kind: 'sources', path: '/sources', limits: { p95: 1_500, p99: 2_200, max: 3_000, responseBytes: 64 * 1024 } },
  { kind: 'workshop', path: '/workshop', limits: { p95: 1_500, p99: 2_200, max: 3_000, responseBytes: 64 * 1024 } },
  { kind: 'hive', path: '/hive', limits: { p95: 2_000, p99: 3_000, max: 4_000, responseBytes: 2 * 1024 * 1024 } },
];

const REQUIRED_API_PATHS: Readonly<Record<RouteKind, readonly string[]>> = {
  garden: ['/api/v1/garden-summary'],
  sources: ['/api/v1/sources'],
  workshop: ['/api/v1/cognition-operations'],
  hive: [COGNITION_HIVE_TILE_ROUTE, COGNITION_LIST_ROUTE],
};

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
  const surface = page.locator(kind === 'hive' ? '[data-hive-requested-tile]' : '[data-read-state="ready-data"][aria-busy="false"]');
  await expect(surface).toBeVisible();
  if (kind === 'hive') {
    await expect(surface).toHaveAttribute('data-read-state', 'ready-data');
    await expect(surface).toHaveAttribute('aria-busy', 'false');
    await expect(surface.locator('canvas')).toHaveAttribute('aria-busy', 'false');
    await expect.poll(async () => surface.getAttribute('data-hive-rendered-tile')).toBe(await surface.getAttribute('data-hive-requested-tile'));
    await expect(
      page.getByRole('region', { name: 'Cognition list (keyboard and screen-reader equivalent)', exact: true }).locator('ul button').first(),
    ).toBeVisible();
  } else {
    await expect(surface.getByRole('listitem').first()).toBeVisible();
  }
}

async function waitForDisplayCache(page: Page): Promise<void> {
  await expect
    .poll(() =>
      page.evaluate(
        () =>
          new Promise<number>((resolve, reject) => {
            const request = indexedDB.open('sapilume-display-cache');
            request.onerror = () => reject(request.error);
            request.onsuccess = () => {
              const database = request.result;
              const transaction = database.transaction('records', 'readonly');
              const count = transaction.objectStore('records').count();
              count.onerror = () => {
                database.close();
                reject(count.error);
              };
              count.onsuccess = () => {
                database.close();
                resolve(count.result);
              };
            };
          }),
      ),
    )
    .toBeGreaterThan(0);
}

async function resetLongTasks(page: Page): Promise<void> {
  await page.evaluate(() => Reflect.set(window, '__sapilumeLongTasks', []));
}

async function longTaskMax(page: Page): Promise<number> {
  return page.evaluate(() => Math.max(0, ...(Reflect.get(window, '__sapilumeLongTasks') as number[])));
}

async function scriptWork(cdp: CDPSession): Promise<ScriptWork> {
  const { metrics: entries } = await cdp.send('Performance.getMetrics');
  const metrics = new Map(entries.map(({ name, value }) => [name, value]));
  const milliseconds = (name: string) => {
    const value = metrics.get(name);
    if (value === undefined) throw new Error(`Chromium did not report ${name}`);
    return value * 1_000;
  };
  return {
    scriptDurationMs: milliseconds('ScriptDuration'),
  };
}

async function startModuleTrace(cdp: CDPSession, deadlineMs: number): Promise<() => Promise<ModuleTrace>> {
  let resolveStream: ((stream: string) => void) | undefined;
  let rejectStream: ((error: Error) => void) | undefined;
  const completed = new Promise<string>((resolve, reject) => {
    resolveStream = resolve;
    rejectStream = reject;
  });
  const onComplete = ({ stream }: { stream?: string }) => {
    if (stream === undefined) rejectStream?.(new Error('Chromium trace completed without a stream'));
    else resolveStream?.(stream);
  };
  cdp.once('Tracing.tracingComplete', onComplete);
  if (process.platform === 'win32') void completed.catch(() => undefined);
  let startTimer: ReturnType<typeof setTimeout> | undefined;
  try {
    const starting = cdp.send('Tracing.start', {
      categories: 'devtools.timeline,v8,disabled-by-default-v8.compile',
      transferMode: 'ReturnAsStream',
    });
    if (process.platform === 'win32') {
      await Promise.race([
        starting,
        new Promise<never>((_resolve, reject) => {
          startTimer = setTimeout(
            () => reject(new Error('Chromium trace startup exceeded the performance test budget')),
            Math.max(0, deadlineMs - performance.now()),
          );
        }),
      ]);
    } else await starting;
  } catch (error) {
    if (process.platform === 'win32') cdp.off('Tracing.tracingComplete', onComplete);
    throw error;
  } finally {
    clearTimeout(startTimer);
  }
  return async () => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const expired = new Promise<never>((_resolve, reject) => {
      if (process.platform === 'win32')
        timer = setTimeout(
          () => reject(new Error('Chromium trace exceeded the configured performance test budget')),
          Math.max(0, deadlineMs - performance.now()),
        );
    });
    try {
      await Promise.race([cdp.send('Tracing.end'), expired]);
      const stream = await Promise.race([completed, expired]);
      let serialized = '';
      const failures: unknown[] = [];
      try {
        for (;;) {
          const chunk = await Promise.race([cdp.send('IO.read', { handle: stream }), expired]);
          serialized += chunk.data;
          if (chunk.eof === true) break;
        }
        if (process.platform !== 'win32') await cdp.send('IO.close', { handle: stream });
      } catch (error) {
        failures.push(error);
        throw error;
      } finally {
        if (process.platform === 'win32') {
          let closeTimer: ReturnType<typeof setTimeout> | undefined;
          try {
            await Promise.race([
              cdp.send('IO.close', { handle: stream }),
              new Promise<never>((_resolve, reject) => {
                closeTimer = setTimeout(() => reject(new Error('Chromium trace stream did not close')), 2_000);
              }),
            ]);
          } catch (error) {
            if (failures.length > 0) throw new AggregateError([...failures, error], 'Chromium trace read and close failed');
            throw error;
          } finally {
            clearTimeout(closeTimer);
          }
        }
      }
      const events = (
        JSON.parse(serialized) as {
          traceEvents: Array<{ name: string; ph: string; dur?: number }>;
        }
      ).traceEvents;
      const duration = (name: string) => {
        const matches = events.filter((event) => event.name === name && event.ph === 'X' && event.dur !== undefined);
        if (matches.length === 0) throw new Error(`Chromium trace did not report ${name}`);
        return matches.reduce((total, event) => total + event.dur!, 0) / 1_000;
      };
      return {
        parseMs: duration('V8.ParseProgram'),
        compileMs: duration('V8.CompileCode'),
        evaluateMs: duration('v8.evaluateModule'),
      };
    } finally {
      clearTimeout(timer);
      if (process.platform === 'win32') cdp.off('Tracing.tracingComplete', onComplete);
    }
  };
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
  traceDeadlineMs?: number,
): Promise<{
  coldMs: number;
  hotMs: number;
  maxLongTaskMs: number;
  maxResponseBytes: number;
  domNodes: number;
  scriptWork: ScriptWork;
  moduleTrace: ModuleTrace | null;
  responseSamples: Readonly<Record<string, EndpointResponseSample>>;
}> {
  const sampleDir = join(root, `${kind}-${ordinal}`);
  mkdirSync(sampleDir);
  let core: Awaited<ReturnType<typeof startIsolatedCore>> | undefined;
  let context: BrowserContext | undefined;
  const failures: unknown[] = [];
  const responseReads: Promise<void>[] = [];
  let stopResponseAdmissions = () => {};
  try {
    copyFileSync(baseDatabase, join(sampleDir, 'sapilume.db'));
    core = await startIsolatedCore(sampleDir);
    context = await browser.newContext();
    const page = await context.newPage();
    const cdp = await context.newCDPSession(page);
    await cdp.send('Performance.enable');
    const finishModuleTrace = traceDeadlineMs === undefined ? null : await startModuleTrace(cdp, traceDeadlineMs);
    const responseSizes: number[] = [];
    const responseSamples: Record<string, EndpointResponseSample> = Object.fromEntries(
      REQUIRED_API_PATHS[kind].map((requiredPath) => [requiredPath, { sampleCount: 0, maxResponseBytes: 0 }]),
    );
    const collectResponse = (request: Request) => {
      const url = new URL(request.url());
      if (!REQUIRED_API_PATHS[kind].includes(url.pathname)) return;
      const reading = (async () => {
        const byteLength = await completedResponseBytes(request);
        if (byteLength === null) return;
        responseSizes.push(byteLength);
        const current = responseSamples[url.pathname];
        if (current === undefined) throw new Error(`unregistered required endpoint ${url.pathname}`);
        responseSamples[url.pathname] = {
          sampleCount: current.sampleCount + 1,
          maxResponseBytes: Math.max(current.maxResponseBytes, byteLength),
        };
      })();
      void reading.catch(() => undefined);
      responseReads.push(reading);
    };
    page.on('request', collectResponse);
    stopResponseAdmissions = () => page.off('request', collectResponse);
    await installBrowserState(page, core.sessionToken);
    const coldMs = await measureNavigation(page, `${core.origin}${path}`, kind);
    if (kind !== 'garden') await waitForDisplayCache(page);
    const coldLongTask = await longTaskMax(page);
    const coldScriptWork = await scriptWork(cdp);
    const moduleTrace = finishModuleTrace === null ? null : await finishModuleTrace();
    stopResponseAdmissions();
    await Promise.all(responseReads);
    expect(requiredEndpointBudgetFailures([responseSamples], REQUIRED_API_PATHS[kind], Number.POSITIVE_INFINITY), `${kind} cold response samples`).toEqual([]);
    const coldCounts = Object.fromEntries(Object.entries(responseSamples).map(([key, sample]) => [key, sample.sampleCount]));
    // Reload invalidates old-document response bodies. Admit hot requests only
    // after the new main document commits, before its application scripts run.
    page.once('framenavigated', () => page.on('request', collectResponse));
    const hotMs = await measureReload(page, kind);
    const hotLongTask = await longTaskMax(page);
    stopResponseAdmissions();
    await Promise.all(responseReads);
    for (const requiredPath of REQUIRED_API_PATHS[kind]) {
      expect(responseSamples[requiredPath]!.sampleCount, `${kind} hot response sample: ${requiredPath}`).toBeGreaterThan(coldCounts[requiredPath]!);
    }
    return {
      coldMs,
      hotMs,
      maxLongTaskMs: Math.max(coldLongTask, hotLongTask),
      maxResponseBytes: Math.max(0, ...responseSizes),
      domNodes: await page.locator('*').count(),
      scriptWork: coldScriptWork,
      moduleTrace,
      responseSamples,
    };
  } catch (error) {
    failures.push(error);
    throw error;
  } finally {
    stopResponseAdmissions();
    for (const cleanup of [
      async () => {
        const results = await Promise.allSettled(responseReads);
        for (const result of results) {
          if (result.status === 'rejected' && !failures.includes(result.reason)) failures.push(result.reason);
        }
      },
      () => context?.close(),
      () => core?.close(),
      () => rmSync(sampleDir, { recursive: true, force: true }),
    ]) {
      try {
        await cleanup();
      } catch (error) {
        failures.push(error);
      }
    }
    if (failures.length > 1) throw new AggregateError(failures, 'web performance sample and cleanup failed');
    if (failures.length === 1) throw failures[0];
  }
}

async function sampleHivePan(browser: Browser, baseDatabase: string, root: string): Promise<{ samples: number[]; maxLongTaskMs: number }> {
  const sampleDir = join(root, 'hive-pan');
  mkdirSync(sampleDir);
  let core: Awaited<ReturnType<typeof startIsolatedCore>> | undefined;
  let context: BrowserContext | undefined;
  const failures: unknown[] = [];
  try {
    copyFileSync(baseDatabase, join(sampleDir, 'sapilume.db'));
    core = await startIsolatedCore(sampleDir);
    context = await browser.newContext();
    const page = await context.newPage();
    await installBrowserState(page, core.sessionToken);
    await page.goto(`${core.origin}/hive`);
    await meaningful(page, 'hive');
    const surface = page.locator('[data-hive-requested-tile]');
    const canvas = surface.locator('canvas');
    const samples: number[] = [];
    let maxLongTaskMs = 0;
    const distance = hivePosition({ axialQ: HIVE_TILE_SIZE, axialR: 0 }, 1, { x: 0, y: 0 }).x * 1.25;
    for (let ordinal = 0; ordinal < WARMUPS + SAMPLES; ordinal += 1) {
      await canvas.scrollIntoViewIfNeeded();
      const box = await canvas.boundingBox();
      if (box === null) throw new Error('Hive canvas has no layout box');
      const before = await surface.getAttribute('data-hive-requested-tile');
      const direction = ordinal % 2 === 0 ? -1 : 1;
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
      await expect
        .poll(
          async () => {
            const requested = await surface.getAttribute('data-hive-requested-tile');
            const rendered = await surface.getAttribute('data-hive-rendered-tile');
            const busy = await surface.getAttribute('aria-busy');
            return requested !== before && requested === rendered && busy === 'false';
          },
          {
            message: `Hive pan sample ${ordinal} must request and render a new tile; before=${before}; box=${JSON.stringify(box)}`,
            timeout: 15_000,
          },
        )
        .toBe(true);
      const elapsedMs = performance.now() - started;
      maxLongTaskMs = Math.max(maxLongTaskMs, await longTaskMax(page));
      if (ordinal >= WARMUPS) samples.push(elapsedMs);
    }
    return { samples, maxLongTaskMs };
  } catch (error) {
    failures.push(error);
    throw error;
  } finally {
    if (process.platform === 'win32') {
      for (const cleanup of [() => context?.close(), () => core?.close(), () => rmSync(sampleDir, { recursive: true, force: true })]) {
        try {
          await cleanup();
        } catch (error) {
          failures.push(error);
        }
      }
      if (failures.length > 1) throw new AggregateError(failures, 'web performance sample and cleanup failed');
      if (failures.length === 1) throw failures[0];
    } else {
      await context?.close();
      await core?.close();
      rmSync(sampleDir, { recursive: true, force: true });
    }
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

test('P1R-08 cold startup has bounded compile, evaluation and interaction work', async () => {
  const traceDeadlineMs = performance.now() + test.info().timeout;
  const observations = [];
  for (let ordinal = 0; ordinal < COLD_STARTUP_SAMPLES; ordinal += 1) {
    const coldBrowser = await chromium.launch({ headless: true });
    try {
      observations.push(await sampleRoute(coldBrowser, baseDatabase, performanceRoot, 'garden', '/', ordinal, traceDeadlineMs));
    } finally {
      await coldBrowser.close();
    }
  }
  const cold = observations.map((sample) => sample.coldMs);
  const moduleTraces = observations.map((sample) => {
    if (sample.moduleTrace === null) throw new Error('cold startup sample did not capture a module trace');
    return sample.moduleTrace;
  });
  const moduleParse = moduleTraces.map((trace) => trace.parseMs);
  const moduleCompile = moduleTraces.map((trace) => trace.compileMs);
  const moduleEvaluate = moduleTraces.map((trace) => trace.evaluateMs);
  const scriptDuration = observations.map((sample) => sample.scriptWork.scriptDurationMs);
  const report = {
    cold: { ...metrics(cold), rawSamples: cold },
    v8Parse: { ...metrics(moduleParse), rawSamples: moduleParse },
    v8Compile: { ...metrics(moduleCompile), rawSamples: moduleCompile },
    moduleEvaluate: { ...metrics(moduleEvaluate), rawSamples: moduleEvaluate },
    scriptDuration: { ...metrics(scriptDuration), rawSamples: scriptDuration },
    maxLongTaskMs: Math.max(...observations.map((sample) => sample.maxLongTaskMs)),
  };
  console.info(JSON.stringify({ p1r08ColdStartupPerformance: report }));
  assertLatency('fresh-process Garden startup', cold, ROUTES[0]!.limits);
  expect(report.v8Parse.p95, 'fresh-process V8 parse p95').toBeLessThanOrEqual(30);
  expect(report.v8Parse.max, 'fresh-process V8 parse max').toBeLessThanOrEqual(50);
  expect(report.v8Compile.p95, 'fresh-process V8 compile p95').toBeLessThanOrEqual(50);
  expect(report.v8Compile.max, 'fresh-process V8 compile max').toBeLessThanOrEqual(75);
  expect(report.moduleEvaluate.p95, 'fresh-process module evaluate p95').toBeLessThanOrEqual(75);
  expect(report.moduleEvaluate.max, 'fresh-process module evaluate max').toBeLessThanOrEqual(100);
  expect(report.scriptDuration.p95, 'fresh-process script duration p95').toBeLessThanOrEqual(100);
  expect(report.scriptDuration.max, 'fresh-process script duration max').toBeLessThanOrEqual(150);
  expect(report.maxLongTaskMs, 'fresh-process long task').toBeLessThanOrEqual(100);
});

test('P1R-08 browser paths are bounded and cache-validating', async ({ browser }) => {
  const report: Record<string, unknown> = {};
  for (const route of ROUTES) {
    const observations = [];
    for (let ordinal = 0; ordinal < WARMUPS + SAMPLES; ordinal += 1) {
      observations.push(await sampleRoute(browser, baseDatabase, performanceRoot, route.kind, route.path, ordinal));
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
    expect(Math.max(...measured.map((sample) => sample.maxLongTaskMs)), `${route.kind} long task`).toBeLessThanOrEqual(100);
    expect(
      requiredEndpointBudgetFailures(
        measured.map((sample) => sample.responseSamples),
        REQUIRED_API_PATHS[route.kind],
        route.limits.responseBytes,
      ),
      `${route.kind} required API samples and response bytes`,
    ).toEqual([]);
    expect(Math.max(...measured.map((sample) => sample.maxResponseBytes)), `${route.kind} API bytes`).toBeLessThanOrEqual(route.limits.responseBytes);
    expect(Math.max(...measured.map((sample) => sample.domNodes)), `${route.kind} DOM nodes`).toBeLessThanOrEqual(2_500);
    const scriptDuration = measured.map((sample) => sample.scriptWork.scriptDurationMs);
    expect(metrics(scriptDuration).p95, `${route.kind} script duration p95`).toBeLessThanOrEqual(250);
    expect(metrics(scriptDuration).max, `${route.kind} script duration max`).toBeLessThanOrEqual(350);
    const routeReport = {
      cold: metrics(cold),
      hot: metrics(hot),
      scriptDuration: metrics(scriptDuration),
      maxLongTaskMs: Math.max(...measured.map((sample) => sample.maxLongTaskMs)),
      maxResponseBytes: Math.max(...measured.map((sample) => sample.maxResponseBytes)),
      maxDomNodes: Math.max(...measured.map((sample) => sample.domNodes)),
    };
    report[route.kind] = routeReport;
    console.info(
      JSON.stringify({
        p1r08WebRoutePerformance: {
          route: route.kind,
          ...routeReport,
        },
      }),
    );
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
  console.info(
    JSON.stringify({
      p1r08HivePanPerformance: {
        ...metrics(pan.samples),
        maxLongTaskMs: pan.maxLongTaskMs,
      },
    }),
  );
});

test('P1R-08 virtual lists navigate all 1000 items with a bounded accessible DOM', async ({ browser }) => {
  const sampleDir = join(performanceRoot, 'virtual-list-accessibility');
  mkdirSync(sampleDir);
  let core: Awaited<ReturnType<typeof startIsolatedCore>> | undefined;
  let context: BrowserContext | undefined;
  const failures: unknown[] = [];
  try {
    copyFileSync(baseDatabase, join(sampleDir, 'sapilume.db'));
    core = await startIsolatedCore(sampleDir);
    context = await browser.newContext();
    const page = await context.newPage();
    await installBrowserState(page, core.sessionToken);
    for (const [path, label] of [
      ['/sources', 'Sources list'],
      ['/workshop', 'Cognition operations'],
    ] as const) {
      await page.goto(`${core.origin}${path}`);
      const list = page.getByRole('list', { name: label });
      await expect(list).toHaveAttribute('aria-busy', 'false');
      const first = list.getByRole('listitem').first();
      await expect(first).toHaveAttribute('aria-setsize', String(CORPUS_SIZE));
      await first.locator('button').focus();
      await page.keyboard.press('End');
      await expect.poll(() => page.locator('[data-virtual-index]:focus').getAttribute('data-virtual-index')).toBe(String(CORPUS_SIZE - 1));
      const focusedRow = page.locator('[data-virtual-index]:focus').locator('xpath=..');
      await expect(focusedRow).toHaveAttribute('aria-posinset', String(CORPUS_SIZE));
      expect(await list.getByRole('listitem').count(), `${label} bounded window`).toBeLessThanOrEqual(20);
      const violations = (await new AxeBuilder({ page }).include(`[aria-label="${label}"]`).analyze()).violations.filter(
        (violation) => violation.impact === 'serious' || violation.impact === 'critical',
      );
      expect(violations, `${label} serious accessibility violations`).toEqual([]);
    }
  } catch (error) {
    failures.push(error);
    throw error;
  } finally {
    if (process.platform === 'win32') {
      for (const cleanup of [() => context?.close(), () => core?.close(), () => rmSync(sampleDir, { recursive: true, force: true })]) {
        try {
          await cleanup();
        } catch (error) {
          failures.push(error);
        }
      }
      if (failures.length > 1) throw new AggregateError(failures, 'web performance sample and cleanup failed');
      if (failures.length === 1) throw failures[0];
    } else {
      await context?.close();
      await core?.close();
      rmSync(sampleDir, { recursive: true, force: true });
    }
  }
});
