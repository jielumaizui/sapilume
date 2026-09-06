import type { HiveCell } from '@sapilume/core/control-center/hive-contract';
import { HIVE_HEX_RADIUS, type HivePan, hivePosition } from './hive-viewport';

export interface HivePoint {
  readonly x: number;
  readonly y: number;
}

/** The pointy-top hexagon used by both canvas drawing and pointer selection. */
export function hiveHexVertices(center: HivePoint, radius: number): readonly HivePoint[] {
  return Array.from({ length: 6 }, (_, index) => {
    const angle = (Math.PI / 180) * (60 * index - 30);
    return {
      x: center.x + radius * Math.cos(angle),
      y: center.y + radius * Math.sin(angle),
    };
  });
}

/** Includes the boundary so a shared edge can use the stable cognition-id tie-break. */
export function hiveHexContainsPoint(center: HivePoint, radius: number, point: HivePoint): boolean {
  if (!Number.isFinite(radius) || radius <= 0) return false;
  const vertices = hiveHexVertices(center, radius);
  const tolerance = Number.EPSILON * Math.max(1, radius * radius) * 32;
  let sign = 0;
  for (let index = 0; index < vertices.length; index += 1) {
    const from = vertices[index]!;
    const to = vertices[(index + 1) % vertices.length]!;
    const cross = (to.x - from.x) * (point.y - from.y) - (to.y - from.y) * (point.x - from.x);
    if (Math.abs(cross) <= tolerance) continue;
    const nextSign = Math.sign(cross);
    if (sign !== 0 && nextSign !== sign) return false;
    sign = nextSign;
  }
  return true;
}

export function hiveCellAt(cells: readonly HiveCell[], point: HivePoint, scale: number, pan: HivePan): HiveCell | undefined {
  const radius = HIVE_HEX_RADIUS * scale;
  return cells
    .map((cell) => ({ cell, center: hivePosition(cell, scale, pan) }))
    .filter(({ center }) => hiveHexContainsPoint(center, radius, point))
    .sort((left, right) => left.cell.cognitionId.localeCompare(right.cell.cognitionId))[0]?.cell;
}
