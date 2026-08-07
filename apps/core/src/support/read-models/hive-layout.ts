import type { HiveCell, HiveEdge } from './read-model-contract.js';

export interface HiveLayoutInput {
  readonly cognitionId: string;
  readonly cognitiveRevisionId: string;
  readonly projectId: string;
  readonly title: string;
  readonly cognitionType: string;
  readonly effectiveScope: string;
}

interface AxialCoordinate {
  readonly q: number;
  readonly r: number;
}

const DIRECTIONS: readonly AxialCoordinate[] = [
  { q: 1, r: 0 },
  { q: 1, r: -1 },
  { q: 0, r: -1 },
  { q: -1, r: 0 },
  { q: -1, r: 1 },
  { q: 0, r: 1 },
];
const TILE_SIZE = 8;

function coordinateKey({ q, r }: AxialCoordinate): string {
  return `${q},${r}`;
}

function at(origin: AxialCoordinate, direction: AxialCoordinate, distance = 1): AxialCoordinate {
  return { q: origin.q + direction.q * distance, r: origin.r + direction.r * distance };
}

/**
 * Stable bounded BFS over the hex grid. The returned chain includes both
 * endpoints and is display affinity only; it never writes a relation.
 */
export function shortestHivePath(from: AxialCoordinate, to: AxialCoordinate): readonly AxialCoordinate[] {
  const start = coordinateKey(from);
  const target = coordinateKey(to);
  if (start === target) return [from];
  const minimumQ = Math.min(from.q, to.q) - 1;
  const maximumQ = Math.max(from.q, to.q) + 1;
  const minimumR = Math.min(from.r, to.r) - 1;
  const maximumR = Math.max(from.r, to.r) + 1;
  const parent = new Map<string, string | null>([[start, null]]);
  const coordinates = new Map<string, AxialCoordinate>([[start, from]]);
  const queue = [from];
  for (let index = 0; index < queue.length; index += 1) {
    const current = queue[index]!;
    for (const direction of DIRECTIONS) {
      const next = at(current, direction);
      if (next.q < minimumQ || next.q > maximumQ || next.r < minimumR || next.r > maximumR) continue;
      const key = coordinateKey(next);
      if (parent.has(key)) continue;
      parent.set(key, coordinateKey(current));
      coordinates.set(key, next);
      if (key === target) {
        const path: AxialCoordinate[] = [];
        let cursor: string | null = key;
        while (cursor !== null) {
          path.push(coordinates.get(cursor)!);
          cursor = parent.get(cursor)!;
        }
        return path.reverse();
      }
      queue.push(next);
    }
  }
  throw new Error('the bounded hex grid must connect both endpoints');
}

/** Stable clockwise axial spiral, with the seed at the origin. */
function spiral(index: number): AxialCoordinate {
  if (index === 0) return { q: 0, r: 0 };
  let ring = 1;
  let before = 1;
  while (before + ring * 6 <= index) {
    before += ring * 6;
    ring += 1;
  }
  let offset = index - before;
  let point = at({ q: 0, r: 0 }, DIRECTIONS[4]!, ring);
  for (const direction of DIRECTIONS) {
    const steps = Math.min(ring, offset);
    point = at(point, direction, steps);
    offset -= steps;
    if (offset === 0) return point;
  }
  return point;
}

function canonicalEdges(edges: readonly HiveEdge[]): HiveEdge[] {
  return edges
    .filter((edge) => edge.cognitionId !== edge.relatedCognitionId)
    .sort((left, right) =>
      left.cognitionId.localeCompare(right.cognitionId) ||
      left.relatedCognitionId.localeCompare(right.relatedCognitionId) ||
      left.relation.localeCompare(right.relation),
    );
}

/**
 * Deterministic single-layer axial layout. Connected components begin at the
 * highest-degree (then id) seed, visit relation neighbours in a stable order,
 * and take the first free clockwise adjacent cell. Components occupy stable
 * spiral anchors, so equivalent owner truth always produces the same layout.
 */
export function layoutHive(
  inputs: readonly HiveLayoutInput[],
  edges: readonly HiveEdge[],
  layoutVersion: number,
): { readonly cells: readonly HiveCell[]; readonly edges: readonly HiveEdge[] } {
  const inputById = new Map(inputs.map((input) => [input.cognitionId, input]));
  const adjacency = new Map<string, HiveEdge[]>();
  for (const edge of canonicalEdges(edges)) {
    if (!inputById.has(edge.cognitionId) || !inputById.has(edge.relatedCognitionId)) continue;
    const direct = adjacency.get(edge.cognitionId) ?? [];
    direct.push(edge);
    adjacency.set(edge.cognitionId, direct);
    const reverse = adjacency.get(edge.relatedCognitionId) ?? [];
    reverse.push({ ...edge, cognitionId: edge.relatedCognitionId, relatedCognitionId: edge.cognitionId });
    adjacency.set(edge.relatedCognitionId, reverse);
  }
  for (const list of adjacency.values()) {
    list.sort((left, right) =>
      left.relation.localeCompare(right.relation) || left.relatedCognitionId.localeCompare(right.relatedCognitionId),
    );
  }

  const remaining = new Set(inputById.keys());
  const components: string[][] = [];
  while (remaining.size > 0) {
    const seed = [...remaining].sort()[0]!;
    const component: string[] = [];
    const pending = [seed];
    remaining.delete(seed);
    while (pending.length > 0) {
      const current = pending.shift()!;
      component.push(current);
      for (const edge of adjacency.get(current) ?? []) {
        if (remaining.delete(edge.relatedCognitionId)) pending.push(edge.relatedCognitionId);
      }
    }
    components.push(component);
  }
  components.sort((left, right) => {
    const degree = (ids: readonly string[]) => Math.max(...ids.map((id) => adjacency.get(id)?.length ?? 0));
    return degree(right) - degree(left) || left.slice().sort()[0]!.localeCompare(right.slice().sort()[0]!);
  });

  const positioned = new Map<string, AxialCoordinate>();
  const occupied = new Set<string>();
  components.forEach((component, componentIndex) => {
    const sorted = [...component].sort((left, right) => {
      const degreeDifference = (adjacency.get(right)?.length ?? 0) - (adjacency.get(left)?.length ?? 0);
      return degreeDifference || left.localeCompare(right);
    });
    const componentSeed = sorted[0]!;
    let anchorIndex = componentIndex * 9;
    let anchor = spiral(anchorIndex);
    while (occupied.has(coordinateKey(anchor))) anchor = spiral(++anchorIndex);
    positioned.set(componentSeed, anchor);
    occupied.add(coordinateKey(anchor));
    const queue = [componentSeed];
    while (queue.length > 0) {
      const current = queue.shift()!;
      const origin = positioned.get(current)!;
      for (const edge of adjacency.get(current) ?? []) {
        const neighbour = edge.relatedCognitionId;
        if (positioned.has(neighbour)) continue;
        const coordinate = DIRECTIONS
          .map((direction) => at(origin, direction))
          .find((candidate) => !occupied.has(coordinateKey(candidate)));
        if (coordinate === undefined) continue;
        positioned.set(neighbour, coordinate);
        occupied.add(coordinateKey(coordinate));
        queue.push(neighbour);
      }
    }
    // A compact component can exhaust its local first-neighbour choices;
    // remaining nodes still get a deterministic nearby spiral position.
    for (const id of sorted) {
      if (positioned.has(id)) continue;
      let offset = 1;
      let coordinate = at(anchor, spiral(offset), 1);
      while (occupied.has(coordinateKey(coordinate))) coordinate = at(anchor, spiral(++offset), 1);
      positioned.set(id, coordinate);
      occupied.add(coordinateKey(coordinate));
    }
  });

  const cells = inputs
    .map((input): HiveCell => {
      const coordinate = positioned.get(input.cognitionId)!;
      return {
        ...input,
        axialQ: coordinate.q,
        axialR: coordinate.r,
        tileQ: Math.floor(coordinate.q / TILE_SIZE),
        tileR: Math.floor(coordinate.r / TILE_SIZE),
        layoutVersion,
      };
    })
    .sort((left, right) => left.cognitionId.localeCompare(right.cognitionId));
  return { cells, edges: canonicalEdges(edges) };
}
