import type { HiveCell } from '@sapilume/core/control-center/hive-contract';

export const HIVE_HEX_RADIUS = 30;
export const HIVE_TILE_SIZE = 8;
const HIVE_HEX_HORIZONTAL_RADIUS_RATIO = Math.sqrt(3) / 2;

export interface HiveViewport {
  readonly width: number;
  readonly height: number;
}

export interface HivePan {
  readonly x: number;
  readonly y: number;
}

export interface HiveTileWindow {
  readonly minTileQ: number;
  readonly maxTileQ: number;
  readonly minTileR: number;
  readonly maxTileR: number;
}

export function hivePosition(cell: Pick<HiveCell, 'axialQ' | 'axialR'>, scale: number, pan: HivePan): HivePan {
  return {
    x: pan.x + scale * HIVE_HEX_RADIUS * Math.sqrt(3) * (cell.axialQ + cell.axialR / 2),
    y: pan.y + scale * HIVE_HEX_RADIUS * 1.5 * cell.axialR,
  };
}

function axialAt(x: number, y: number, scale: number, pan: HivePan) {
  const r = (y - pan.y) / (HIVE_HEX_RADIUS * 1.5 * scale);
  return {
    q: (x - pan.x) / (HIVE_HEX_RADIUS * Math.sqrt(3) * scale) - r / 2,
    r,
  };
}

/** Axis-aligned screen footprint of the pointy-top hex used by HiveCanvas. */
export function hiveHexScreenExtents(scale: number): HivePan {
  return {
    x: HIVE_HEX_RADIUS * HIVE_HEX_HORIZONTAL_RADIUS_RATIO * scale,
    y: HIVE_HEX_RADIUS * scale,
  };
}

/** Visible center bounds expanded by the real hex footprint; batching enforces the API cap. */
export function visibleHiveTileWindow(viewport: HiveViewport, scale: number, pan: HivePan): HiveTileWindow {
  const margin = hiveHexScreenExtents(scale);
  const corners = [
    axialAt(-margin.x, -margin.y, scale, pan),
    axialAt(viewport.width + margin.x, -margin.y, scale, pan),
    axialAt(-margin.x, viewport.height + margin.y, scale, pan),
    axialAt(viewport.width + margin.x, viewport.height + margin.y, scale, pan),
  ];
  const q = corners.map((corner) => corner.q);
  const r = corners.map((corner) => corner.r);
  return {
    minTileQ: Math.floor(Math.min(...q) / HIVE_TILE_SIZE),
    maxTileQ: Math.floor(Math.max(...q) / HIVE_TILE_SIZE),
    minTileR: Math.floor(Math.min(...r) / HIVE_TILE_SIZE),
    maxTileR: Math.floor(Math.max(...r) / HIVE_TILE_SIZE),
  };
}

/** Horizontal canvas distance occupied by one axial tile at the current scale. */
export function hiveTilePanDistance(scale: number): number {
  return HIVE_TILE_SIZE * HIVE_HEX_RADIUS * Math.sqrt(3) * scale;
}

export function fitHiveView(cells: readonly HiveCell[], viewport: HiveViewport): { scale: number; pan: HivePan } {
  if (cells.length === 0) return { scale: 1, pan: { x: viewport.width / 2, y: viewport.height / 2 } };
  const world = cells.map((cell) => hivePosition(cell, 1, { x: 0, y: 0 }));
  const minX = Math.min(...world.map((point) => point.x)) - HIVE_HEX_RADIUS;
  const maxX = Math.max(...world.map((point) => point.x)) + HIVE_HEX_RADIUS;
  const minY = Math.min(...world.map((point) => point.y)) - HIVE_HEX_RADIUS;
  const maxY = Math.max(...world.map((point) => point.y)) + HIVE_HEX_RADIUS;
  const scale = Math.max(0.8, Math.min(2.4, Math.min((viewport.width * 0.82) / (maxX - minX), (viewport.height * 0.82) / (maxY - minY))));
  return {
    scale,
    pan: {
      x: viewport.width / 2 - (scale * (minX + maxX)) / 2,
      y: viewport.height / 2 - (scale * (minY + maxY)) / 2,
    },
  };
}

export function centerHiveCell(cell: HiveCell, viewport: HiveViewport, scale: number): HivePan {
  const position = hivePosition(cell, scale, { x: 0, y: 0 });
  return { x: viewport.width / 2 - position.x, y: viewport.height / 2 - position.y };
}
