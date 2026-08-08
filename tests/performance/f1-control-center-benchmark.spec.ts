import { expect, test, type Page, type Request } from '@playwright/test';
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDatabase } from '../../apps/core/src/adapters/sqlite/database.js';
import { runMigrations } from '../../apps/core/src/adapters/sqlite/migrations.js';
import { defaultMigrationsDir } from '../../apps/core/src/composition/paths.js';
import { CognitionHiveReadModel } from '../../apps/core/src/support/read-models/cognition-hive-read-model.js';
import { CognitionWorkshopReadModel } from '../../apps/core/src/support/read-models/cognition-workshop-read-model.js';
import { ReadModelStore } from '../../apps/core/src/support/read-models/read-model-store.js';
import { SourceLibraryReadModel } from '../../apps/core/src/support/read-models/source-library-read-model.js';
import {
  F1_SCALE,
  seedF1SyntheticCorpus,
} from '../../apps/core/performance/f1-synthetic-corpus.js';
import {
  HIVE_HEX_RADIUS,
  hiveTilePanDistance,
} from '../../apps/control-center/src/features/cognition-hive/hive-viewport.js';

const credentialBrokerScript = fileURLToPath(
  new URL('../e2e/credential-broker.mjs', import.meta.url),
);
const commandWorkerScript = fileURLToPath(new URL('../e2e/command-worker.mjs', import.meta.url));

interface ProcessMessage {
  readonly type: string;
  readonly canonicalUrl?: string;
  readonly url?: string;
  readonly error?: { readonly code?: string; readonly message: string };
}

let dataDir: string;
let credentialSocketPath: string;
let canonicalUrl: string;
let credentialBroker: ChildProcess | null = null;
let coreProcess: ChildProcess | null = null;

function waitForProcessMessage(child: ChildProcess, expectedType: string): Promise<ProcessMessage> {
  return new Promise((resolveMessage, rejectMessage) => {
    const cleanup = () => {
      child.off('message', onMessage);
      child.off('error', onError);
      child.off('exit', onExit);
    };
    const onMessage = (rawMessage: unknown) => {
      const message = rawMessage as ProcessMessage;
      if (message.type === 'fatal') {
        cleanup();
        rejectMessage(new Error(`${message.error?.code ?? 'E2E_COMMAND_FAILED'}: ${message.error?.message ?? 'unknown error'}`));
      } else if (message.type === expectedType) {
        cleanup();
        resolveMessage(message);
      }
    };
    const onError = (error: Error) => {
      cleanup();
      rejectMessage(error);
    };
    const onExit = (code: number | null) => {
      cleanup();
      rejectMessage(new Error(`command process exited before ${expectedType}: ${code ?? 'signal'}`));
    };
    child.on('message', onMessage);
    child.once('error', onError);
    child.once('exit', onExit);
  });
}

function freePort(): Promise<number> {
  return new Promise((resolvePort, rejectPort) => {
    const server = createServer();
    server.once('error', rejectPort);
    server.listen(0, '127.0.0.1', () => {
      const port = (server.address() as AddressInfo).port;
      server.close((error) => error === undefined ? resolvePort(port) : rejectPort(error));
    });
  });
}

async function startCredentialBroker(): Promise<void> {
  const child = spawn(process.execPath, [credentialBrokerScript, credentialSocketPath], {
    stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
  });
  credentialBroker = child;
  await waitForProcessMessage(child, 'credential-broker-ready');
}

async function startCore(): Promise<void> {
  const port = await freePort();
  const child = spawn(
    process.execPath,
    [commandWorkerScript, 'core', dataDir, credentialSocketPath, String(port)],
    {
      env: {
        ...process.env,
        SAPILUME_E2E_NO_CODEX_PROBE: '1',
        SAPILUME_NO_AUTO_OPEN: '1',
      },
      stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
    },
  );
  coreProcess = child;
  const ready = await waitForProcessMessage(child, 'core-ready');
  if (ready.canonicalUrl === undefined) {
    throw new Error('Core command process did not return a canonical URL');
  }
  canonicalUrl = ready.canonicalUrl;
}

async function stopCore(child: ChildProcess | null): Promise<void> {
  if (child === null || child.exitCode !== null) return;
  const exited = new Promise<void>((resolveExit) => child.once('exit', () => resolveExit()));
  const confirmed = waitForProcessMessage(child, 'core-stopped');
  child.send?.({ type: 'stop' });
  await confirmed;
  await exited;
}

async function stopCredentialBroker(child: ChildProcess | null): Promise<void> {
  if (child === null || child.exitCode !== null) return;
  const exited = new Promise<void>((resolveExit) => child.once('exit', () => resolveExit()));
  if (child.connected) {
    child.send({ type: 'shutdown' });
  }
  await exited;
}

async function openControlCenter(): Promise<string> {
  const child = spawn(process.execPath, [commandWorkerScript, 'open', dataDir, credentialSocketPath], {
    env: { ...process.env, SAPILUME_NO_AUTO_OPEN: '1' },
    stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
  });
  return new Promise((resolveOpen, rejectOpen) => {
    let browserUrl: string | null = null;
    const cleanup = () => {
      child.off('message', onMessage);
      child.off('error', onError);
      child.off('exit', onExit);
    };
    const onMessage = (rawMessage: unknown) => {
      const message = rawMessage as ProcessMessage;
      if (message.type === 'browser-open') {
        browserUrl = message.url ?? null;
      } else if (message.type === 'launcher-done' && browserUrl !== null) {
        cleanup();
        resolveOpen(browserUrl);
      } else if (message.type === 'fatal') {
        cleanup();
        rejectOpen(new Error(`${message.error?.code ?? 'E2E_COMMAND_FAILED'}: ${message.error?.message ?? 'unknown error'}`));
      }
    };
    const onError = (error: Error) => {
      cleanup();
      rejectOpen(error);
    };
    const onExit = (code: number | null) => {
      cleanup();
      rejectOpen(new Error(`launcher exited before its browser-open action: ${code ?? 'signal'}`));
    };
    child.on('message', onMessage);
    child.once('error', onError);
    child.once('exit', onExit);
  });
}

async function finishOnboardingAndSelectBenchmarkProject(page: Page): Promise<void> {
  await page.goto(await openControlCenter());
  await page.getByRole('button', { name: 'English', exact: true }).click();
  await page.getByRole('button', { name: '我知道了，继续 / Got it, continue', exact: true }).click();
  await page.getByRole('button', { name: 'Finish and open the Control Center', exact: true }).click();
  const project = page.getByText('Synthetic Project 1', { exact: true }).locator('..');
  await project.getByRole('button', { name: 'Set as current', exact: true }).click();
  await expect(project.getByText('Current', { exact: true })).toBeVisible();
}

async function openRoute(
  page: Page,
  path: '/sources' | '/workshop' | '/hive',
  responsePath: string,
): Promise<{ elapsedMs: number; response: unknown }> {
  const responsePromise = page.waitForResponse((response) => new URL(response.url()).pathname === responsePath);
  const startedAt = performance.now();
  await page.locator(`nav a[href="${path}"]`).click();
  const response = await responsePromise;
  return { elapsedMs: performance.now() - startedAt, response: await response.json() };
}

test.beforeAll(async () => {
  dataDir = mkdtempSync(join(tmpdir(), 'sapilume-f1-control-center-'));
  // macOS has a short UNIX-domain-socket path limit. Keep this below the
  // limit even when its per-user temporary-directory prefix is long.
  credentialSocketPath = join(dataDir, 'cred.sock');
  const db = openDatabase(join(dataDir, 'sapilume.db'), 5_000);
  try {
    runMigrations(db, defaultMigrationsDir);
    const corpus = seedF1SyntheticCorpus(db);
    const store = new ReadModelStore(db);
    const sources = new SourceLibraryReadModel(db, store);
    const workshop = new CognitionWorkshopReadModel(db, store);
    const hive = new CognitionHiveReadModel(db, store);
    for (const row of db.all<{ source_id: string }>(
      "SELECT source_id FROM se_sources WHERE project_id = 'project-1' ORDER BY source_id LIMIT 120",
    )) {
      sources.applySource(row.source_id, Date.now());
    }
    for (const row of db.all<{ operation_id: string }>(
      `SELECT operation.operation_id
       FROM cg_operations AS operation
       JOIN cg_triggers AS trigger ON trigger.trigger_id = operation.trigger_id
       JOIN se_source_revisions AS revision ON revision.source_revision_id = trigger.source_revision_id
       WHERE revision.project_id = 'project-1'
       ORDER BY operation.operation_id LIMIT 120`,
    )) {
      workshop.applyOperation(row.operation_id, Date.now());
    }
    if (!hive.rebuildProject(corpus.projectId, Date.now())) {
      throw new Error('fixed F1 Hive corpus unexpectedly did not materialize');
    }
    const cells = db.get<{ n: number }>(
      "SELECT COUNT(*) AS n FROM app_cognition_hive_cells WHERE project_id = 'project-1'",
    )?.n ?? 0;
    if (cells < F1_SCALE.activeCognitiveRevisions / F1_SCALE.projects) {
      throw new Error('fixed F1 Hive corpus did not retain the expected Project-scale cells');
    }
  } finally {
    db.close();
  }
  await startCredentialBroker();
  await startCore();
});

test.afterAll(async () => {
  const core = coreProcess;
  coreProcess = null;
  await stopCore(core);
  const broker = credentialBroker;
  credentialBroker = null;
  await stopCredentialBroker(broker);
  rmSync(dataDir, { recursive: true, force: true });
});

test('keeps the three Control Center cognition spaces bounded on the fixed F1 corpus', async ({ page }) => {
  await finishOnboardingAndSelectBenchmarkProject(page);

  const sources = await openRoute(page, '/sources', '/api/v1/sources');
  await expect(page.getByRole('heading', { name: 'Sources', exact: true })).toBeVisible();
  const sourceRows = sources.response as { rows: unknown[] };
  expect(sourceRows.rows.length).toBeGreaterThan(0);
  expect(sourceRows.rows.length).toBeLessThanOrEqual(80);

  const workshop = await openRoute(page, '/workshop', '/api/v1/cognition-operations');
  await expect(page.getByRole('heading', { name: 'Cognition Workshop', exact: true })).toBeVisible();
  const workshopRows = workshop.response as { rows: unknown[] };
  expect(workshopRows.rows.length).toBeGreaterThan(0);
  expect(workshopRows.rows.length).toBeLessThanOrEqual(80);

  const hive = await openRoute(page, '/hive', '/api/v1/cognition-hive/tiles');
  const canvas = page.locator('canvas[aria-label="Cognition Hive canvas"]');
  await expect(canvas).toBeVisible();
  const hiveTile = hive.response as { cells: unknown[] };
  expect(hiveTile.cells.length).toBeGreaterThan(0);
  expect(hiveTile.cells.length).toBeLessThanOrEqual(1_200);
  const accessibleCells = page.locator('section[aria-label="Cognition list (keyboard and screen-reader equivalent)"] li');
  await expect(accessibleCells.first()).toBeVisible();
  const accessibleHiveCells = await accessibleCells.count();
  expect(accessibleHiveCells).toBeLessThanOrEqual(100);

  // Locator visibility only requires some intersection with the viewport. Put
  // the canvas centre inside the viewport before sending physical mouse input.
  await canvas.scrollIntoViewIfNeeded();
  const panResponse = page.waitForResponse(
    (response) => new URL(response.url()).pathname === '/api/v1/cognition-hive/tiles',
  );
  const panStartedAt = performance.now();
  const bounds = await canvas.boundingBox();
  if (bounds === null) throw new Error('Cognition Hive canvas was not measurable');
  // Cross a complete axial tile plus one hex radius. The former hard-coded
  // 400px drag was shorter than the real 415.7px tile at scale 1, so it could
  // correctly leave the tile window unchanged and then wait forever for a
  // request that the UI had no reason to issue.
  const panDistance = hiveTilePanDistance(1) + HIVE_HEX_RADIUS;
  await page.mouse.move(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2);
  await page.mouse.down();
  await page.mouse.move(bounds.x + bounds.width / 2 + panDistance, bounds.y + bounds.height / 2);
  await page.mouse.up();
  await panResponse;
  const panMs = performance.now() - panStartedAt;

  let cachedTileRequests = 0;
  let cachedVersionRequests = 0;
  const cachedRequestStartedAt = new Map<Request, number>();
  const cachedRequestDurations: Array<{ path: string; elapsedMs: number }> = [];
  const onCachedRequest = (request: Request) => {
    if (new URL(request.url()).pathname === '/api/v1/cognition-hive/tiles') {
      cachedTileRequests += 1;
    }
    if (new URL(request.url()).pathname === '/api/v1/display-cache-version') {
      cachedVersionRequests += 1;
    }
    cachedRequestStartedAt.set(request, performance.now());
  };
  const onCachedResponse = (response: { request(): Request; url(): string }) => {
    const request = response.request();
    const startedAt = cachedRequestStartedAt.get(request);
    if (startedAt === undefined) return;
    const path = new URL(response.url()).pathname;
    if (path.startsWith('/api/')) {
      cachedRequestDurations.push({
        path,
        elapsedMs: Math.round((performance.now() - startedAt) * 100) / 100,
      });
    }
  };
  page.on('request', onCachedRequest);
  page.on('response', onCachedResponse);
  const cachedStartedAt = performance.now();
  let cachedHiveMs = 0;
  let cachedResources: Array<{
    name: string;
    startMs: number;
    durationMs: number;
    transferSize: number;
  }> = [];
  let cachedNavigation: {
    responseEndMs: number;
    domContentLoadedMs: number;
    loadMs: number;
  } | null = null;
  try {
    await page.reload();
    await expect(canvas).toBeVisible();
    await expect(canvas).toHaveAttribute('aria-busy', 'false');
    cachedHiveMs = performance.now() - cachedStartedAt;
    cachedResources = await page.evaluate(() => performance
      .getEntriesByType('resource')
      .map((entry) => entry as PerformanceResourceTiming)
      .filter((entry) => entry.duration > 50)
      .map((entry) => ({
        name: new URL(entry.name).pathname,
        startMs: Math.round(entry.startTime * 100) / 100,
        durationMs: Math.round(entry.duration * 100) / 100,
        transferSize: entry.transferSize,
      }))
      .sort((left, right) => right.durationMs - left.durationMs)
      .slice(0, 12));
    cachedNavigation = await page.evaluate(() => {
      const entry = performance.getEntriesByType('navigation')[0] as PerformanceNavigationTiming | undefined;
      return entry === undefined ? null : {
        responseEndMs: Math.round(entry.responseEnd * 100) / 100,
        domContentLoadedMs: Math.round(entry.domContentLoadedEventEnd * 100) / 100,
        loadMs: Math.round(entry.loadEventEnd * 100) / 100,
      };
    });
    expect(cachedTileRequests, JSON.stringify({
      cachedVersionRequests,
      cachedRequestDurations,
      cachedResources,
      cachedNavigation,
    })).toBe(0);
    // The cache eligibility stamp is deliberately fetched on every Hive read:
    // a session snapshot can become stale after a revoke or deletion. Cache
    // restoration must remove the bounded tile request, not bypass this owner
    // authority check.
    expect(cachedVersionRequests).toBe(1);
    expect(cachedHiveMs, JSON.stringify({ cachedRequestDurations, cachedResources, cachedNavigation }))
      .toBeLessThan(3_500);
  } finally {
    page.off('request', onCachedRequest);
    page.off('response', onCachedResponse);
  }

  console.info(JSON.stringify({
    f1ControlCenterPerformance: {
      corpus: F1_SCALE,
      canonicalUrl,
      coldSourcesMs: Math.round(sources.elapsedMs * 100) / 100,
      coldWorkshopMs: Math.round(workshop.elapsedMs * 100) / 100,
      coldHiveMs: Math.round(hive.elapsedMs * 100) / 100,
      hivePanMs: Math.round(panMs * 100) / 100,
      cachedHiveMs: Math.round(cachedHiveMs * 100) / 100,
      sourceRows: sourceRows.rows.length,
      workshopRows: workshopRows.rows.length,
      hiveCells: hiveTile.cells.length,
      accessibleHiveCells,
      cachedTileRequests,
      cachedVersionRequests,
      cachedRequestDurations,
      cachedResources,
      cachedNavigation,
    },
  }));
});
