import { describe, expect, it } from 'vitest';
import type { HiveCell } from '@sapilume/core/control-center/hive-contract';
import { centerHiveCell, fitHiveView, hiveTilePanDistance, visibleHiveTileWindow } from './hive-viewport';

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

describe('Hive viewport', () => {
  it('requests the bounded tile window that covers the actual viewport', () => {
    expect(visibleHiveTileWindow({ width: 760, height: 520 }, 1, { x: 380, y: 260 })).toEqual({
      minTileQ: -2,
      maxTileQ: 1,
      minTileR: -1,
      maxTileR: 0,
    });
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
