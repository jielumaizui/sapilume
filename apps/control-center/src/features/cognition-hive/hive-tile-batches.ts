import type { HiveCell, HiveEdge, HiveTileResponse } from '@sapilume/core/control-center/hive-contract';
import { HIVE_TILE_SIZE, type HiveTileWindow } from './hive-viewport';

export const HIVE_TILE_RESPONSE_CELL_LIMIT = 1_200;
export const HIVE_TILE_RESPONSE_EDGE_LIMIT = 2_400;
const HIVE_TILE_CELL_CAPACITY = HIVE_TILE_SIZE * HIVE_TILE_SIZE;
const HIVE_TILES_PER_REQUEST = Math.floor(HIVE_TILE_RESPONSE_CELL_LIMIT / HIVE_TILE_CELL_CAPACITY);

function tileCount(window: HiveTileWindow): number {
  return (window.maxTileQ - window.minTileQ + 1) * (window.maxTileR - window.minTileR + 1);
}

/** Partitions a rectangular tile window so a fully dense batch cannot hit the cell cap. */
export function hiveTileBatches(window: HiveTileWindow): readonly HiveTileWindow[] {
  const width = window.maxTileQ - window.minTileQ + 1;
  const height = window.maxTileR - window.minTileR + 1;
  if (![window.minTileQ, window.maxTileQ, window.minTileR, window.maxTileR].every(Number.isSafeInteger) || width < 1 || height < 1) {
    throw new Error('HIVE_TILE_WINDOW_INVALID');
  }
  const qBatchSize = Math.min(width, HIVE_TILES_PER_REQUEST);
  const rBatchSize = Math.max(1, Math.floor(HIVE_TILES_PER_REQUEST / qBatchSize));
  const batches: HiveTileWindow[] = [];
  for (let minTileR = window.minTileR; minTileR <= window.maxTileR; minTileR += rBatchSize) {
    const maxTileR = Math.min(window.maxTileR, minTileR + rBatchSize - 1);
    for (let minTileQ = window.minTileQ; minTileQ <= window.maxTileQ; minTileQ += qBatchSize) {
      const batch = {
        minTileQ,
        maxTileQ: Math.min(window.maxTileQ, minTileQ + qBatchSize - 1),
        minTileR,
        maxTileR,
      };
      if (tileCount(batch) > HIVE_TILES_PER_REQUEST) throw new Error('HIVE_TILE_BATCH_CAPACITY_EXCEEDED');
      batches.push(batch);
    }
  }
  return batches;
}

export class HiveTileBatchDrift extends Error {
  constructor(readonly reason: 'LAYOUT' | 'CUT') {
    super(`HIVE_TILE_BATCH_${reason}_DRIFT`);
    this.name = 'HiveTileBatchDrift';
  }
}

function sameReadCut(left: HiveTileResponse['readModel'], right: HiveTileResponse['readModel']): boolean {
  return (
    left.schemaVersion === right.schemaVersion &&
    left.displayCacheGeneration === right.displayCacheGeneration &&
    left.ownerWatermark === right.ownerWatermark &&
    left.latestWrittenOwnerWatermark === right.latestWrittenOwnerWatermark &&
    left.permissionGeneration === right.permissionGeneration &&
    left.deletionGeneration === right.deletionGeneration &&
    left.readiness === right.readiness &&
    left.backlogCount === right.backlogCount &&
    left.lastErrorCode === right.lastErrorCode
  );
}

/** Merges disjoint batch responses while keeping the existing bounded edge disclosure contract. */
export function mergeHiveTileBatches(responses: readonly HiveTileResponse[]): HiveTileResponse {
  const first = responses[0];
  if (first === undefined) throw new Error('HIVE_TILE_BATCH_EMPTY');
  if (responses.some((response) => response.layoutVersion !== first.layoutVersion)) throw new HiveTileBatchDrift('LAYOUT');
  if (responses.some((response) => !sameReadCut(response.readModel, first.readModel))) throw new HiveTileBatchDrift('CUT');

  const cellsById = new Map<string, HiveCell>();
  const edgesById = new Map<string, HiveEdge>();
  const omissionReasons = new Set<HiveTileResponse['edgeWindow']['omissionReasons'][number]>();
  let pathsOmitted = false;
  let hasMore = false;
  for (const response of responses) {
    for (const cell of response.cells) cellsById.set(cell.cognitionId, cell);
    for (const edge of response.edges) {
      const existing = edgesById.get(edge.relationId);
      if (existing === undefined || (existing.path === undefined && edge.path !== undefined)) edgesById.set(edge.relationId, edge);
    }
    for (const reason of response.edgeWindow.omissionReasons) omissionReasons.add(reason);
    pathsOmitted ||= response.edgeWindow.pathsOmitted;
    hasMore ||= response.edgeWindow.hasMore;
  }
  const cells = [...cellsById.values()].sort(
    (left, right) => left.tileQ - right.tileQ || left.tileR - right.tileR || left.cognitionId.localeCompare(right.cognitionId),
  );
  const allEdges = [...edgesById.values()].sort((left, right) => left.relationId.localeCompare(right.relationId));
  if (allEdges.length > HIVE_TILE_RESPONSE_EDGE_LIMIT) {
    hasMore = true;
    omissionReasons.add('EDGE_LIMIT');
  }
  const edges = allEdges.slice(0, HIVE_TILE_RESPONSE_EDGE_LIMIT);
  return {
    layoutVersion: first.layoutVersion,
    cells,
    edges,
    edgeWindow: {
      requestedLimit: HIVE_TILE_RESPONSE_EDGE_LIMIT,
      returnedCount: edges.length,
      hasMore,
      pathsOmitted,
      omissionReasons: [...omissionReasons].sort(),
    },
    readModel: first.readModel,
  };
}
