import { describe, expect, it } from 'vitest';
import {
  hiveCoordinateForPosition,
  shortestHivePath,
} from './hive-layout.js';

function axialDistance(left: { q: number; r: number }, right: { q: number; r: number }): number {
  return Math.max(
    Math.abs(left.q - right.q),
    Math.abs(left.r - right.r),
    Math.abs(left.q + left.r - right.q - right.r),
  );
}

describe('bounded deterministic Hive geometry', () => {
  it('assigns every stable position one deterministic axial coordinate', () => {
    const first = Array.from({ length: 20_000 }, (_, position) => hiveCoordinateForPosition(position));
    const repeated = Array.from({ length: 20_000 }, (_, position) => hiveCoordinateForPosition(position));
    expect(repeated).toEqual(first);
    expect(new Set(first.map(({ q, r }) => `${q},${r}`)).size).toBe(first.length);
    expect(first[0]).toEqual({ q: 0, r: 0 });
    for (let position = 1; position < first.length; position += 1) {
      expect(axialDistance(first[position - 1]!, first[position]!)).toBe(1);
    }
  });

  it('interpolates a shortest local axial path without BFS state', () => {
    const path = shortestHivePath({ q: 0, r: 0 }, { q: 2, r: -1 });
    expect(path).toHaveLength(3);
    expect(path[0]).toEqual({ q: 0, r: 0 });
    expect(path.at(-1)).toEqual({ q: 2, r: -1 });
  });

  it('samples remote paths within the published 256-point budget', () => {
    const path = shortestHivePath({ q: -100_000, r: 50_000 }, { q: 100_000, r: -50_000 });
    expect(path).toHaveLength(256);
    expect(path[0]).toEqual({ q: -100_000, r: 50_000 });
    expect(path.at(-1)).toEqual({ q: 100_000, r: -50_000 });
  });
});
