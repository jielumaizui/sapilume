import { describe, expect, it } from 'vitest';
import { layoutHive, shortestHivePath, type HiveLayoutInput } from './hive-layout.js';

const inputs: HiveLayoutInput[] = [
  { cognitionId: 'c1', cognitiveRevisionId: 'r1', projectId: 'p1', title: 'One', cognitionType: 'ProjectDecision', effectiveScope: 'PROJECT' },
  { cognitionId: 'c2', cognitiveRevisionId: 'r2', projectId: 'p1', title: 'Two', cognitionType: 'ProjectDecision', effectiveScope: 'PROJECT' },
  { cognitionId: 'c3', cognitiveRevisionId: 'r3', projectId: 'p1', title: 'Three', cognitionType: 'ProjectDecision', effectiveScope: 'PROJECT' },
  { cognitionId: 'c4', cognitiveRevisionId: 'r4', projectId: 'p1', title: 'Four', cognitionType: 'ProjectDecision', effectiveScope: 'PROJECT' },
];

const edges = [
  { cognitionId: 'c1', relatedCognitionId: 'c2', relation: 'NARROWS' as const },
  { cognitionId: 'c2', relatedCognitionId: 'c3', relation: 'CONTRADICTS' as const },
];

describe('deterministic Hive axial layout', () => {
  it('uses a deterministic shortest axial path for a remote relation display', () => {
    expect(shortestHivePath({ q: 0, r: 0 }, { q: 2, r: -1 })).toEqual([
      { q: 0, r: 0 },
      { q: 1, r: 0 },
      { q: 2, r: -1 },
    ]);
  });

  it('is independent of owner-query order and gives every cognition one axial cell', () => {
    const first = layoutHive(inputs, edges, 1);
    const reordered = layoutHive([...inputs].reverse(), [...edges].reverse(), 1);

    expect(reordered).toEqual(first);
    expect(new Set(first.cells.map((cell) => `${cell.axialQ},${cell.axialR}`)).size).toBe(inputs.length);
  });

  it('places connected neighbours adjacent while packing disconnected components separately', () => {
    const layout = layoutHive(inputs, edges, 1);
    const byId = new Map(layout.cells.map((cell) => [cell.cognitionId, cell]));
    const distance = (left: string, right: string) => {
      const a = byId.get(left)!;
      const b = byId.get(right)!;
      const dq = a.axialQ - b.axialQ;
      const dr = a.axialR - b.axialR;
      return Math.max(Math.abs(dq), Math.abs(dr), Math.abs(dq + dr));
    };

    expect(distance('c1', 'c2')).toBe(1);
    expect(distance('c2', 'c3')).toBe(1);
    expect(byId.get('c4')).toBeDefined();
  });
});
