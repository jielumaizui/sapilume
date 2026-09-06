import type { HiveCell } from '@sapilume/core/control-center/hive-contract';
import { describe, expect, it } from 'vitest';
import { type HivePoint, hiveHexContainsPoint, hiveHexVertices } from './hive-geometry';
import { HIVE_TILE_RESPONSE_CELL_LIMIT, hiveTileBatches } from './hive-tile-batches';
import { centerHiveCell, fitHiveView, HIVE_HEX_RADIUS, HIVE_TILE_SIZE, hivePosition, hiveTilePanDistance, visibleHiveTileWindow } from './hive-viewport';

const cell = (axialQ: number, axialR: number): HiveCell => ({
  cognitionId: `${axialQ}:${axialR}`,
  cognitiveRevisionId: 'revision',
  title: 'Title',
  cognitionType: 'WorldClaim',
  axialQ,
  axialR,
  tileQ: Math.floor(axialQ / 8),
  tileR: Math.floor(axialR / 8),
  layoutVersion: 1,
  freshnessStatus: 'FRESH',
  qualityFindingCount: 0,
});

function polygonsIntersect(left: readonly HivePoint[], right: readonly HivePoint[]): boolean {
  const axes = [left, right].flatMap((polygon) =>
    polygon.map((from, index) => {
      const to = polygon[(index + 1) % polygon.length]!;
      return { x: -(to.y - from.y), y: to.x - from.x };
    }),
  );
  return axes.every((axis) => {
    const project = (polygon: readonly HivePoint[]) => polygon.map((point) => point.x * axis.x + point.y * axis.y);
    const leftProjection = project(left);
    const rightProjection = project(right);
    return Math.max(...leftProjection) >= Math.min(...rightProjection) && Math.max(...rightProjection) >= Math.min(...leftProjection);
  });
}

function hexIntersectsViewport(candidate: HiveCell, viewport: { width: number; height: number }, scale: number, pan: { x: number; y: number }): boolean {
  const center = hivePosition(candidate, scale, pan);
  const hex = hiveHexVertices(center, HIVE_HEX_RADIUS * scale);
  const rectangle = [
    { x: 0, y: 0 },
    { x: viewport.width, y: 0 },
    { x: viewport.width, y: viewport.height },
    { x: 0, y: viewport.height },
  ];
  return polygonsIntersect(hex, rectangle) || rectangle.some((point) => hiveHexContainsPoint(center, HIVE_HEX_RADIUS * scale, point));
}

describe('Hive viewport', () => {
  it('requests the bounded tile window that covers the actual viewport', () => {
    expect(visibleHiveTileWindow({ width: 760, height: 520 }, 1, { x: 380, y: 260 })).toEqual({
      minTileQ: -2,
      maxTileQ: 1,
      minTileR: -1,
      maxTileR: 0,
    });
  });

  it('includes every intersecting hex across edges, corners, negative coordinates, tile seams and scales', () => {
    const scenarios = [
      { viewport: { width: 760, height: 520 }, scale: 1, pan: { x: 380, y: 170 } },
      { viewport: { width: 760, height: 520 }, scale: 0.65, pan: { x: 17, y: -23 } },
      { viewport: { width: 311, height: 197 }, scale: 2.4, pan: { x: 302, y: 188 } },
      { viewport: { width: 96, height: 88 }, scale: 1.25, pan: { x: -41, y: 107 } },
    ];

    for (const scenario of scenarios) {
      const window = visibleHiveTileWindow(scenario.viewport, scenario.scale, scenario.pan);
      const intersecting = Array.from({ length: 81 * 81 }, (_, index) => cell((index % 81) - 40, Math.floor(index / 81) - 40)).filter((candidate) =>
        hexIntersectsViewport(candidate, scenario.viewport, scenario.scale, scenario.pan),
      );
      expect(intersecting.length).toBeGreaterThan(0);
      for (const candidate of intersecting) {
        expect(candidate.tileQ).toBeGreaterThanOrEqual(window.minTileQ);
        expect(candidate.tileQ).toBeLessThanOrEqual(window.maxTileQ);
        expect(candidate.tileR).toBeGreaterThanOrEqual(window.minTileR);
        expect(candidate.tileR).toBeLessThanOrEqual(window.maxTileR);
      }
      for (const batch of hiveTileBatches(window)) {
        const cellCapacity = (batch.maxTileQ - batch.minTileQ + 1) * (batch.maxTileR - batch.minTileR + 1) * HIVE_TILE_SIZE * HIVE_TILE_SIZE;
        expect(cellCapacity).toBeLessThanOrEqual(HIVE_TILE_RESPONSE_CELL_LIMIT);
      }
    }

    const reportedEdgeCell = cell(-4, 8);
    const reportedWindow = visibleHiveTileWindow({ width: 760, height: 520 }, 1, { x: 380, y: 170 });
    expect(hexIntersectsViewport(reportedEdgeCell, { width: 760, height: 520 }, 1, { x: 380, y: 170 })).toBe(true);
    expect(reportedWindow.maxTileR).toBeGreaterThanOrEqual(reportedEdgeCell.tileR);
  });

  it('fits and recenters the displayed cells without depending on hard-coded canvas coordinates', () => {
    const viewport = { width: 760, height: 520 };
    const view = fitHiveView([cell(-8, 0), cell(8, 0)], viewport);
    expect(view.scale).toBeGreaterThanOrEqual(0.8);
    expect(view.pan.x).toBeCloseTo(viewport.width / 2);
    expect(centerHiveCell(cell(8, 0), viewport, 1).x).toBeLessThan(viewport.width / 2);
  });

  it('exposes the real tile pan distance instead of a rounded test guess', () => {
    expect(hiveTilePanDistance(1)).toBeCloseTo(8 * 30 * Math.sqrt(3));
    expect(hiveTilePanDistance(1)).toBeGreaterThan(400);
  });
});
