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

export interface HiveLayoutOptions {
  /** Coordinates already held by unaffected persisted components. */
  readonly isExternallyOccupied?: (coordinate: AxialCoordinate) => boolean;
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
  const ring = Math.ceil((Math.sqrt(1 + (4 * index) / 3) - 1) / 2);
  const before = 1 + 3 * (ring - 1) * ring;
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
  options: HiveLayoutOptions = {},
): { readonly cells: readonly HiveCell[]; readonly edges: readonly HiveEdge[] } {
  // Only graph participants need adjacency/component state. A Project may
  // contain hundreds of thousands of isolated cells; retaining every one in
  // five Maps/Sets merely to assign its deterministic spiral coordinate is a
  // memory amplification bug, not a layout requirement.
  const connectedIds = new Set(edges.flatMap((edge) => [edge.cognitionId, edge.relatedCognitionId]));
  const inputById = new Map(
    inputs
      .filter((input) => connectedIds.has(input.cognitionId))
      .map((input) => [input.cognitionId, input]),
  );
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
  const components: Array<{ ids: string[]; minId: string; maxDegree: number }> = [];
  const orderedIds = [...inputById.keys()].sort();
  for (const seed of orderedIds) {
    if (!remaining.delete(seed)) continue;
    const component: string[] = [];
    const pending = [seed];
    let maxDegree = 0;
    for (let index = 0; index < pending.length; index += 1) {
      const current = pending[index]!;
      component.push(current);
      const neighbours = adjacency.get(current) ?? [];
      maxDegree = Math.max(maxDegree, neighbours.length);
      for (const edge of neighbours) {
        if (remaining.delete(edge.relatedCognitionId)) pending.push(edge.relatedCognitionId);
      }
    }
    components.push({ ids: component, minId: seed, maxDegree });
  }
  components.sort((left, right) => right.maxDegree - left.maxDegree || left.minId.localeCompare(right.minId));

  const positioned = new Map<string, AxialCoordinate>();
  const occupied = new Set<string>();
  const shiftedIsolated = new Set<string>();
  const isVacant = (coordinate: AxialCoordinate): boolean => {
    const key = coordinateKey(coordinate);
    return !occupied.has(key) && !shiftedIsolated.has(key) && !(options.isExternallyOccupied?.(coordinate) ?? false);
  };
  let componentIndex = 0;
  const placeComponent = (component: readonly string[]): void => {
    const sorted = component.slice().sort((left, right) => {
      const degreeDifference = (adjacency.get(right)?.length ?? 0) - (adjacency.get(left)?.length ?? 0);
      return degreeDifference || left.localeCompare(right);
    });
    const componentSeed = sorted[0]!;
    let anchorIndex = componentIndex * 9;
    componentIndex += 1;
    let anchor = spiral(anchorIndex);
    while (!isVacant(anchor)) anchor = spiral(++anchorIndex);
    positioned.set(componentSeed, anchor);
    occupied.add(coordinateKey(anchor));
    const queue = [componentSeed];
    for (let queueIndex = 0; queueIndex < queue.length; queueIndex += 1) {
      const current = queue[queueIndex]!;
      const origin = positioned.get(current)!;
      for (const edge of adjacency.get(current) ?? []) {
        const neighbour = edge.relatedCognitionId;
        if (positioned.has(neighbour)) continue;
        const coordinate = DIRECTIONS
          .map((direction) => at(origin, direction))
          .find(isVacant);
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
      while (!isVacant(coordinate)) coordinate = at(anchor, spiral(++offset), 1);
      positioned.set(id, coordinate);
      occupied.add(coordinateKey(coordinate));
    }
  };
  for (const { ids } of components) placeComponent(ids);
  let isolatedComponentIndex = componentIndex;
  const cells = inputs
    .slice()
    .sort((left, right) => left.cognitionId.localeCompare(right.cognitionId))
    .map((input): HiveCell => {
      let coordinate = positioned.get(input.cognitionId);
      if (coordinate === undefined) {
        const initialAnchorIndex = isolatedComponentIndex * 9;
        let anchorIndex = initialAnchorIndex;
        coordinate = spiral(anchorIndex);
        while (!isVacant(coordinate)) coordinate = spiral(++anchorIndex);
        // Fixed spiral anchors are unique. Store only exceptional shifts so
        // a dense connected component or external retained cell cannot cause
        // a later isolated anchor to collide, without a 200k occupancy set.
        if (anchorIndex !== initialAnchorIndex) shiftedIsolated.add(coordinateKey(coordinate));
        isolatedComponentIndex += 1;
      }
      return {
        ...input,
        axialQ: coordinate.q,
        axialR: coordinate.r,
        tileQ: Math.floor(coordinate.q / TILE_SIZE),
        tileR: Math.floor(coordinate.r / TILE_SIZE),
        layoutVersion,
      };
    });
  return { cells, edges: canonicalEdges(edges) };
}
