import type { HiveCell } from '@sapilume/core/control-center/hive-contract';
import { describe, expect, it } from 'vitest';
import { hiveCellAt, hiveHexContainsPoint, hiveHexVertices } from './hive-geometry';
import { HIVE_HEX_RADIUS, hivePosition } from './hive-viewport';

function cell(cognitionId: string, axialQ: number, axialR: number): HiveCell {
  return {
    cognitionId,
    cognitiveRevisionId: `${cognitionId}-revision`,
    title: cognitionId,
    cognitionType: 'WorldClaim',
    axialQ,
    axialR,
    tileQ: 0,
    tileR: 0,
    layoutVersion: 1,
    freshnessStatus: 'FRESH',
    qualityFindingCount: 0,
  };
}

describe('Hive hex geometry', () => {
  it('uses all six drawn edges as the exact inclusive hit boundary', () => {
    const center = { x: 140, y: 90 };
    const radius = 42;
    const vertices = hiveHexVertices(center, radius);
    expect(vertices).toHaveLength(6);
    for (let index = 0; index < vertices.length; index += 1) {
      const from = vertices[index]!;
      const to = vertices[(index + 1) % vertices.length]!;
      const midpoint = { x: (from.x + to.x) / 2, y: (from.y + to.y) / 2 };
      expect(hiveHexContainsPoint(center, radius, midpoint)).toBe(true);
      expect(
        hiveHexContainsPoint(center, radius, {
          x: center.x + (midpoint.x - center.x) * 1.01,
          y: center.y + (midpoint.y - center.y) * 1.01,
        }),
      ).toBe(false);
    }
  });

  it('selects the neighboring hex for a point in its cell but in the first cell circumscribed circle', () => {
    const pan = { x: 100, y: 100 };
    const scale = 1;
    const first = cell('a-first', 0, 0);
    const neighbor = cell('z-neighbor', 1, 0);
    const firstCenter = hivePosition(first, scale, pan);
    const point = { x: firstCenter.x + HIVE_HEX_RADIUS * 0.95, y: firstCenter.y };

    expect(hiveHexContainsPoint(firstCenter, HIVE_HEX_RADIUS, point)).toBe(false);
    expect(hiveCellAt([first, neighbor], point, scale, pan)?.cognitionId).toBe('z-neighbor');
    expect(hiveCellAt([neighbor, first], point, scale, pan)?.cognitionId).toBe('z-neighbor');
  });

  it('uses a stable cognition-id tie-break only at a real three-cell vertex', () => {
    const pan = { x: 80, y: 60 };
    const scale = 1.4;
    const cells = [cell('z-cell', 0, 0), cell('m-cell', 1, 0), cell('a-cell', 0, 1)];
    const center = hivePosition(cells[0]!, scale, pan);
    const sharedVertex = hiveHexVertices(center, HIVE_HEX_RADIUS * scale)[1]!;

    expect(cells.every((candidate) => hiveHexContainsPoint(hivePosition(candidate, scale, pan), HIVE_HEX_RADIUS * scale, sharedVertex))).toBe(true);
    expect(hiveCellAt(cells, sharedVertex, scale, pan)?.cognitionId).toBe('a-cell');
    expect(hiveCellAt([...cells].reverse(), sharedVertex, scale, pan)?.cognitionId).toBe('a-cell');
  });

  it('applies the same hit geometry after scale and pan transforms', () => {
    const target = cell('target', -2, 3);
    const other = cell('other', 4, -1);
    for (const view of [
      { scale: 0.55, pan: { x: -120, y: 75 } },
      { scale: 1, pan: { x: 0, y: 0 } },
      { scale: 2.4, pan: { x: 640, y: -310 } },
    ]) {
      const center = hivePosition(target, view.scale, view.pan);
      expect(hiveCellAt([other, target], center, view.scale, view.pan)?.cognitionId).toBe('target');
    }
  });
});
