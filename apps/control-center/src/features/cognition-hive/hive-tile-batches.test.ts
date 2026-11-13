import type { HiveCell, HiveTileResponse } from '@sapilume/core/control-center/hive-contract';
import { describe, expect, it } from 'vitest';
import { HIVE_TILE_RESPONSE_CELL_LIMIT, hiveTileBatches, mergeHiveTileBatches } from './hive-tile-batches';
import { HIVE_TILE_SIZE, type HiveTileWindow } from './hive-viewport';

const readModel = {
  schemaVersion: 1 as const,
  ownerWatermark: 1,
  latestWrittenOwnerWatermark: 1,
  displayCacheGeneration: 1,
  permissionGeneration: 1,
  deletionGeneration: 0,
  readiness: 'CURRENT' as const,
  backlogCount: 0,
  lastErrorCode: null,
};

function cell(tileQ: number, tileR: number, offset: number): HiveCell {
  const cognitionId = `${tileQ}:${tileR}:${offset}`;
  return {
    cognitionId,
    cognitiveRevisionId: `${cognitionId}:revision`,
    title: cognitionId,
    cognitionType: 'WorldClaim',
    axialQ: tileQ * HIVE_TILE_SIZE + (offset % HIVE_TILE_SIZE),
    axialR: tileR * HIVE_TILE_SIZE + Math.floor(offset / HIVE_TILE_SIZE),
    tileQ,
    tileR,
    layoutVersion: 1,
    freshnessStatus: 'FRESH',
    qualityFindingCount: 0,
  };
}

function denseResponse(window: HiveTileWindow): HiveTileResponse {
  const cells: HiveCell[] = [];
  for (let tileR = window.minTileR; tileR <= window.maxTileR; tileR += 1) {
    for (let tileQ = window.minTileQ; tileQ <= window.maxTileQ; tileQ += 1) {
      for (let offset = 0; offset < HIVE_TILE_SIZE * HIVE_TILE_SIZE; offset += 1) cells.push(cell(tileQ, tileR, offset));
    }
  }
  return {
    layoutVersion: 1,
    cells,
    edges: [],
    edgeWindow: { requestedLimit: 2_400, returnedCount: 0, hasMore: false, pathsOmitted: false, omissionReasons: [] },
    readModel,
  };
}

describe('Hive tile batching', () => {
  it('rejects differing schema versions at the merge boundary', () => {
    const first = denseResponse({ minTileQ: 0, maxTileQ: 0, minTileR: 0, maxTileR: 0 });
    const changed = structuredClone(first);
    Reflect.set(changed.readModel, 'schemaVersion', 2);
    expect(() => mergeHiveTileBatches([first, changed])).toThrowError('HIVE_TILE_BATCH_CUT_DRIFT');
  });
  it.each([
    { displayCacheGeneration: 2 },
    { ownerWatermark: 2 },
    { latestWrittenOwnerWatermark: 2 },
    { permissionGeneration: 2 },
    { deletionGeneration: 1 },
    { readiness: 'UPDATING' as const },
    { backlogCount: 1 },
    { lastErrorCode: 'PROJECTION_RETRY' },
  ])('rejects a distinct read cut without labeling old cells with a later status: %j', (change) => {
    const first = denseResponse({ minTileQ: 0, maxTileQ: 0, minTileR: 0, maxTileR: 0 });
    const later = { ...first, cells: [], readModel: { ...readModel, ...change } };
    expect(() => mergeHiveTileBatches([first, later])).toThrowError('HIVE_TILE_BATCH_CUT_DRIFT');
  });

  it('accepts identical CURRENT cuts with future scheduled work beyond the applied watermark', () => {
    const first = denseResponse({ minTileQ: 0, maxTileQ: 0, minTileR: 0, maxTileR: 0 });
    const scheduled = { ...first, readModel: { ...readModel, latestWrittenOwnerWatermark: 2 } };
    expect(mergeHiveTileBatches([scheduled, scheduled]).readModel).toEqual(scheduled.readModel);
  });

  it('covers a dense 21-tile viewport without overlap and keeps every request below the cell cap', () => {
    const requested = { minTileQ: -3, maxTileQ: 3, minTileR: -1, maxTileR: 1 };
    const batches = hiveTileBatches(requested);
    const covered = new Set<string>();
    for (const batch of batches) {
      const batchCells = (batch.maxTileQ - batch.minTileQ + 1) * (batch.maxTileR - batch.minTileR + 1) * HIVE_TILE_SIZE * HIVE_TILE_SIZE;
      expect(batchCells).toBeLessThanOrEqual(HIVE_TILE_RESPONSE_CELL_LIMIT);
      for (let tileR = batch.minTileR; tileR <= batch.maxTileR; tileR += 1) {
        for (let tileQ = batch.minTileQ; tileQ <= batch.maxTileQ; tileQ += 1) {
          const key = `${tileQ}:${tileR}`;
          expect(covered.has(key)).toBe(false);
          covered.add(key);
        }
      }
    }
    expect(covered).toHaveLength(21);
  });

  it('merges more than 1200 dense cells without loss or duplication', () => {
    const batches = hiveTileBatches({ minTileQ: -3, maxTileQ: 3, minTileR: -1, maxTileR: 1 });
    const merged = mergeHiveTileBatches(batches.map(denseResponse));
    expect(merged.cells).toHaveLength(21 * HIVE_TILE_SIZE * HIVE_TILE_SIZE);
    expect(new Set(merged.cells.map((candidate) => candidate.cognitionId))).toHaveLength(merged.cells.length);
  });

  it('deduplicates cells and edges and rejects responses from different layout epochs', () => {
    const first = denseResponse({ minTileQ: 0, maxTileQ: 0, minTileR: 0, maxTileR: 0 });
    const duplicateCell = first.cells[0]!;
    const edge = {
      relationId: 'relation-1',
      cognitionId: duplicateCell.cognitionId,
      relatedCognitionId: 'external',
      relation: 'SUPPORTS' as const,
      axialQ: 0,
      axialR: 0,
      relatedAxialQ: 1,
      relatedAxialR: 0,
    };
    const second: HiveTileResponse = {
      ...first,
      cells: [duplicateCell],
      edges: [edge],
      edgeWindow: { requestedLimit: 2_400, returnedCount: 1, hasMore: false, pathsOmitted: false, omissionReasons: [] },
    };
    const withDuplicateEdge: HiveTileResponse = {
      ...second,
      edges: [
        {
          ...edge,
          path: [
            { axialQ: 0, axialR: 0 },
            { axialQ: 1, axialR: 0 },
          ],
        },
      ],
    };
    const merged = mergeHiveTileBatches([second, withDuplicateEdge]);
    expect(merged.cells).toEqual([duplicateCell]);
    expect(merged.edges).toHaveLength(1);
    expect(merged.edges[0]?.path).toHaveLength(2);
    expect(() => mergeHiveTileBatches([first, { ...second, layoutVersion: 2 }])).toThrowError('HIVE_TILE_BATCH_LAYOUT_DRIFT');
  });
});
