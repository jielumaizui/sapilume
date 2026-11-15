import { randomUUID } from 'node:crypto';
import { rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { expect, test } from '@playwright/test';
import type { RunningCore } from '../../apps/core/src/composition/root.js';
import { openControlCenter } from '../../apps/core/src/composition/control-center-launcher.js';
import { SqliteCognitionRepository } from '../../apps/core/src/adapters/sqlite/cognition-repository.js';
import { COGNITION_HIVE_TILE_ROUTE, HiveTileResponseSchema, type HiveTileResponse } from '../../apps/core/src/adapters/loopback-http/contracts/hive.js';
import { seedCognitionFixture } from '../../apps/core/src/test-support/cognition-fixture.mjs';
import { createGlobalReadModelsTestHarness } from '../../apps/core/src/test-support/global-read-models-test-support.js';
import { startJudgmentHttpFixture } from '../../apps/core/src/test-support/judgment-http-fixture.js';
import { loopbackHttp } from '../../apps/core/src/test-support/core-start-fixture.js';
import { commitFileFixture } from '../../apps/core/src/test-support/source-evidence-fixture.js';
import { hiveTileBatches, mergeHiveTileBatches } from '../../apps/control-center/src/features/cognition-hive/hive-tile-batches';

declare global {
  interface Window {
    hiveCutDrawnTitles: string[];
    hiveCutCapture: boolean;
  }
}

const roots: string[] = [],
  cores: RunningCore[] = [];
const releases: Array<() => void> = [];
const forwards: Array<Promise<unknown>> = [];
test.afterEach(async () => {
  for (const release of releases.splice(0)) release();
  await Promise.allSettled(forwards.splice(0));
  for (const core of cores.splice(0).reverse()) await core.close();
  for (const root of roots.splice(0).reverse()) rmSync(root, { recursive: true, force: true });
});

test('real Core route batches reject a mixed cut and the browser converges without publishing or caching the withdrawn cell', async ({ page }) => {
  const f = await startJudgmentHttpFixture(
    roots,
    cores,
    {
      async request() {
        throw new Error('EXTERNAL_NETWORK_FORBIDDEN');
      },
    },
    async () => {
      throw new Error('REMOTE_MODEL_FORBIDDEN');
    },
    fileURLToPath(new URL('../../apps/control-center/dist/', import.meta.url)),
  );
  const { core } = f;
  core.stack.userControl.acknowledgeBookmark();
  core.stack.userControl.completeOnboarding('en');
  const file = await commitFileFixture(core.stack.sourceEvidence, {
    importRequestId: randomUUID(),
    fileOriginId: randomUUID(),
    userId: core.stack.userControl.getState().userId,
    mode: 'IMPORT_ONLY',
    displayName: 'synthetic-hive.md',
    permissionGeneration: 0,
    originalBytes: Buffer.from('Synthetic Hive cut evidence.'),
    target: null,
    receivedAtMs: Date.now(),
  });
  const cognitionId = 'cut-cognition',
    revisionId = 'cut-revision',
    title = 'Old cut cell';
  const repository = new SqliteCognitionRepository(core.stack.db, core.stack.readModelStore);
  seedCognitionFixture({
    database: core.stack.db,
    repository,
    cognitionId,
    revisionId,
    statement: title,
    basisSpanRefs: [{ evidenceSpanId: file.evidenceSpanId, sourceRevisionId: file.sourceRevisionId, sourceId: file.sourceId }],
  });
  const { drainReadModels } = createGlobalReadModelsTestHarness();
  await drainReadModels(core.stack.readModelMaintenance);
  const original = core.stack.cognitionHiveReadModel.cell(cognitionId)!;
  expect(original).not.toBeNull();
  const origin = new URL(core.url).origin;
  await page.context().route('**/*', (route) => (new URL(route.request().url()).origin === origin ? route.continue() : route.abort()));
  await page.setViewportSize({ width: 2800, height: 1800 });
  await page.addInitScript(() => {
    window.hiveCutDrawnTitles = [];
    window.hiveCutCapture = false;
    const draw = CanvasRenderingContext2D.prototype.fillText;
    CanvasRenderingContext2D.prototype.fillText = function (...args) {
      if (window.hiveCutCapture) window.hiveCutDrawnTitles.push(args[0]);
      return draw.apply(this, args);
    };
  });
  let release!: () => void;
  const changed = new Promise<void>((resolve) => {
    release = resolve;
  });
  releases.push(() => release());
  let captured = false;
  const oldResponses: HiveTileResponse[] = [];
  const freshResponses: HiveTileResponse[] = [];
  const requestCounts = new Map<string, number>();
  const opened = await openControlCenter({ runtimeRoot: f.platform.defaultDataDir() }, f.platform);
  const url = new URL(opened.openUrl);
  url.pathname = '/hive';
  await page.goto(url.href);
  await expect(page.locator('[data-hive-requested-tile]')).toHaveAttribute('data-read-state', 'ready-data');
  await page.getByRole('button', { name: 'Zoom out', exact: true }).click();
  await page.getByRole('button', { name: 'Zoom out', exact: true }).click();
  await expect(page.locator('[data-hive-requested-tile]')).toHaveAttribute('data-read-state', 'ready-data');
  await page.route(
    (url) => url.pathname === COGNITION_HIVE_TILE_ROUTE,
    async (route) => {
      const work = (async () => {
        const request = route.request(),
          url = new URL(request.url());
        const queryKey = ['minTileQ', 'maxTileQ', 'minTileR', 'maxTileR'].map((key) => url.searchParams.get(key)).join(':');
        requestCounts.set(queryKey, (requestCounts.get(queryKey) ?? 0) + 1);
        const containsOriginal =
          Number(url.searchParams.get('minTileQ')) <= original.tileQ &&
          Number(url.searchParams.get('maxTileQ')) >= original.tileQ &&
          Number(url.searchParams.get('minTileR')) <= original.tileR &&
          Number(url.searchParams.get('maxTileR')) >= original.tileR;
        const first = !captured && containsOriginal;
        if (first) captured = true;
        else await changed;
        // Same browser request headers, real loopback HTTP; no wildcard DNS dependency in the Node test process.
        const response = await loopbackHttp({
          port: core.port,
          path: `${url.pathname}${url.search}`,
          headers: { ...request.headers(), host: new URL(core.url).host },
        });
        expect(response.status, response.body).toBe(200);
        const value = HiveTileResponseSchema.parse(JSON.parse(response.body));
        if (first) {
          await page.evaluate(() => {
            window.hiveCutCapture = true;
          });
          oldResponses.push(value);
          expect(value.cells.map((cell) => cell.cognitionId)).toContain(cognitionId);
          // Canonical withdrawal publishes real invalidation receipts; no manual cut/epoch edits.
          expect(repository.compareAndSwapHead(cognitionId, revisionId, revisionId, 'WITHDRAWN')).toBe(true);
          await drainReadModels(core.stack.readModelMaintenance);
          release();
        } else freshResponses.push(value);
        await route.fulfill({ status: response.status, contentType: 'application/json', body: response.body });
      })();
      forwards.push(work);
      await work;
    },
  );
  // At the supported 0.8 scale, this real pan crosses a tile boundary and opens
  // four tile rows. No click or gesture is used to retry the mixed cut.
  const canvas = await page.locator('[data-hive-requested-tile] canvas').boundingBox();
  expect(canvas).not.toBeNull();
  await page.mouse.move(canvas!.x + 80, canvas!.y + 80);
  await page.mouse.down();
  await page.mouse.move(canvas!.x + 80, canvas!.y + 90);
  await page.mouse.up();
  await expect(page.locator('[data-hive-requested-tile]')).toHaveAttribute('data-read-state', 'ready-empty');
  expect(oldResponses).toHaveLength(1);
  expect(freshResponses.length).toBeGreaterThan(1);
  const originalResponse = oldResponses[0]!;
  const fresh = freshResponses[0]!;
  expect(fresh.layoutVersion).toBe(originalResponse.layoutVersion);
  expect(fresh.readModel.ownerWatermark).toBeGreaterThan(originalResponse.readModel.ownerWatermark);
  expect(() => mergeHiveTileBatches([originalResponse, fresh])).toThrow('HIVE_TILE_BATCH_CUT_DRIFT');
  expect(await page.evaluate(() => window.hiveCutDrawnTitles)).not.toContain(title);
  const requestedWindow = (await page.locator('[data-hive-requested-tile]').getAttribute('data-hive-requested-tile'))!.split(':').map(Number);
  const batchKeys = hiveTileBatches({
    minTileQ: requestedWindow[0]!,
    maxTileQ: requestedWindow[1]!,
    minTileR: requestedWindow[2]!,
    maxTileR: requestedWindow[3]!,
  })
    .map((batch) => [batch.minTileQ, batch.maxTileQ, batch.minTileR, batch.maxTileR].join(':'))
    .sort();
  expect(batchKeys.length).toBeGreaterThan(1);
  for (const key of batchKeys) expect(requestCounts.get(key)).toBeGreaterThanOrEqual(2);
  await expect
    .poll(() =>
      page.evaluate(async () => {
        const db = await new Promise<IDBDatabase>((resolve, reject) => {
          const request = indexedDB.open('sapilume-display-cache');
          request.onsuccess = () => resolve(request.result);
          request.onerror = () => reject(request.error);
        });
        try {
          return await new Promise<{ keys: string[]; oldCell: boolean; cuts: HiveTileResponse['readModel'][] }>((resolve, reject) => {
            const transaction = db.transaction('records', 'readonly');
            const request = transaction.objectStore('records').getAll();
            transaction.oncomplete = () => {
              const entries = (request.result as { key: { space: string; queryKey: string }; value: HiveTileResponse }[]).filter(
                (entry) => entry.key.space === 'hive',
              );
              resolve({
                keys: entries.map((entry) => entry.key.queryKey).sort(),
                oldCell: entries.some((entry) => entry.value.cells.some((cell) => cell.cognitionId === 'cut-cognition')),
                cuts: entries.map((entry) => entry.value.readModel),
              });
            };
            transaction.onabort = () => reject(transaction.error);
          });
        } finally {
          db.close();
        }
      }),
    )
    .toEqual({ keys: batchKeys, oldCell: false, cuts: batchKeys.map(() => fresh.readModel) });
  // This is a display-contract withdrawal scenario, not a DataLifecycle deletion proof.
});
