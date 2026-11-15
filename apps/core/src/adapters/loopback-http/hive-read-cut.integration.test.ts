import { randomUUID } from 'node:crypto';
import { rmSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { RunningCore } from '../../composition/root.js';
import { seedCognitionFixture } from '../../test-support/cognition-fixture.mjs';
import { loopbackHttp } from '../../test-support/core-start-fixture.js';
import { createGlobalReadModelsTestHarness } from '../../test-support/global-read-models-test-support.js';
import { startJudgmentHttpFixture } from '../../test-support/judgment-http-fixture.js';
import { commitFileFixture } from '../../test-support/source-evidence-fixture.js';
import { SqliteCognitionRepository } from '../sqlite/cognition-repository.js';
import { COGNITION_HIVE_TILE_ROUTE, HiveTileResponseSchema } from './contracts/hive.js';

const roots: string[] = [];
const cores: RunningCore[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const core of cores.splice(0).reverse()) await core.close();
  for (const root of roots.splice(0).reverse()) rmSync(root, { recursive: true, force: true });
});

describe('Hive tile cut through compiled Core and real HTTP', () => {
  it('reads cells and status synchronously in one SQLite transaction and exposes a new cut after actual projection apply', async () => {
    const { core, readHeaders } = await startJudgmentHttpFixture(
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
    );
    const stack = core.stack;
    const evidence = await commitFileFixture(stack.sourceEvidence, {
      importRequestId: randomUUID(),
      fileOriginId: randomUUID(),
      userId: stack.userControl.getState().userId,
      mode: 'IMPORT_ONLY',
      displayName: 'synthetic.txt',
      permissionGeneration: 0,
      originalBytes: Buffer.from('Synthetic Hive read cut evidence.'),
      target: null,
      receivedAtMs: Date.now(),
    });
    const repository = new SqliteCognitionRepository(stack.db, stack.readModelStore);
    const cognitionId = randomUUID(),
      revisionId = randomUUID();
    seedCognitionFixture({
      database: stack.db,
      repository,
      cognitionId,
      revisionId,
      statement: 'Synthetic read cut.',
      basisSpanRefs: [{ sourceId: evidence.sourceId, sourceRevisionId: evidence.sourceRevisionId, evidenceSpanId: evidence.evidenceSpanId }],
    });
    const { drainReadModels } = createGlobalReadModelsTestHarness();
    await drainReadModels(stack.readModelMaintenance);
    const cell = stack.cognitionHiveReadModel.cell(cognitionId)!;
    expect(cell).not.toBeNull();
    const query = new URLSearchParams({
      minTileQ: String(cell.tileQ),
      maxTileQ: String(cell.tileQ),
      minTileR: String(cell.tileR),
      maxTileR: String(cell.tileR),
    });
    const actualTile = stack.cognitionHiveReadModel.tile.bind(stack.cognitionHiveReadModel);
    const actualStatus = stack.readModelStatus.status.bind(stack.readModelStatus);
    const tileRead = vi.spyOn(stack.cognitionHiveReadModel, 'tile').mockImplementation((input) => {
      expect(stack.db.inTransaction).toBe(true);
      return actualTile(input);
    });
    const statusRead = vi.spyOn(stack.readModelStatus, 'status').mockImplementation((space) => {
      if (space === 'hive') expect(stack.db.inTransaction).toBe(true);
      return actualStatus(space);
    });
    const read = async () => {
      const response = await loopbackHttp({ port: core.port, path: `${COGNITION_HIVE_TILE_ROUTE}?${query}`, headers: readHeaders });
      expect(response.status, response.body).toBe(200);
      expect(stack.db.inTransaction).toBe(false);
      return HiveTileResponseSchema.parse(JSON.parse(response.body));
    };
    const before = await read();
    expect(tileRead).toHaveBeenCalledOnce();
    expect(statusRead).toHaveBeenCalledWith('hive');
    expect(before.cells.map((candidate) => candidate.cognitionId)).toContain(cognitionId);
    expect(repository.compareAndSwapHead(cognitionId, revisionId, revisionId, 'WITHDRAWN')).toBe(true);
    await drainReadModels(stack.readModelMaintenance);
    const after = await read();
    expect(after.cells.map((candidate) => candidate.cognitionId)).not.toContain(cognitionId);
    expect(after.layoutVersion).toBe(before.layoutVersion);
    expect(after.readModel.readiness).toBe('CURRENT');
    expect(after.readModel.displayCacheGeneration).toBeGreaterThan(before.readModel.displayCacheGeneration);
    expect(after.readModel.ownerWatermark).toBeGreaterThan(before.readModel.ownerWatermark);
  }, 15_000);
});
