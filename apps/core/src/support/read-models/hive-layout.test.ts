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

  it('preserves the canonical spiral across odd, even and remote ring boundaries', () => {
    expect([0, 1, 2, 3, 4, 5, 6, 7, 18, 19, 36, 37, 60, 61, 1_260, 1_261, 199_999]
      .map((position) => [position, hiveCoordinateForPosition(position)]))
      .toEqual([
        [0, { q: 0, r: 0 }],
        [1, { q: -1, r: 1 }],
        [2, { q: 0, r: 1 }],
        [3, { q: 1, r: 0 }],
        [4, { q: 1, r: -1 }],
        [5, { q: 0, r: -1 }],
        [6, { q: -1, r: 0 }],
        [7, { q: -2, r: 1 }],
        [18, { q: -2, r: 2 }],
        [19, { q: -3, r: 3 }],
        [36, { q: -3, r: 2 }],
        [37, { q: -4, r: 3 }],
        [60, { q: -4, r: 4 }],
        [61, { q: -5, r: 5 }],
        [1_260, { q: -20, r: 20 }],
        [1_261, { q: -21, r: 21 }],
        [199_999, { q: 209, r: 49 }],
      ]);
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
