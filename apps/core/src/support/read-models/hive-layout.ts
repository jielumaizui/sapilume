interface AxialCoordinate {
  readonly q: number;
  readonly r: number;
}

interface CubeCoordinate {
  readonly x: number;
  readonly y: number;
  readonly z: number;
}

const RING_SIDE_ORIGINS = [
  [-1, 1], [0, 1], [1, 0], [1, -1], [0, -1], [-1, 0],
] as const;
const RING_SIDE_DIRECTIONS = [
  [1, 0], [1, -1], [0, -1], [-1, 0], [-1, 1], [0, 1],
] as const;

/** Stable clockwise axial spiral. Position zero is the origin. */
export function hiveCoordinateForPosition(position: number): AxialCoordinate {
  if (!Number.isSafeInteger(position) || position < 0) throw new Error('invalid Hive position');
  if (position === 0) return { q: 0, r: 0 };
  const ring = Math.ceil((Math.sqrt(1 + (4 * position) / 3) - 1) / 2);
  const before = 1 + 3 * (ring - 1) * ring;
  const offset = position - before;
  const clockwiseOffset = ring % 2 === 1 ? offset : 6 * ring - 1 - offset;
  const side = Math.floor(clockwiseOffset / ring);
  const steps = clockwiseOffset % ring;
  const origin = RING_SIDE_ORIGINS[side]!;
  const direction = RING_SIDE_DIRECTIONS[side]!;
  return {
    q: origin[0] * ring + direction[0] * steps,
    r: origin[1] * ring + direction[1] * steps,
  };
}

function axialToCube({ q, r }: AxialCoordinate): CubeCoordinate {
  return { x: q, z: r, y: -q - r };
}

function cubeRound(cube: CubeCoordinate): AxialCoordinate {
  let x = Math.round(cube.x);
  let y = Math.round(cube.y);
  let z = Math.round(cube.z);
  const dx = Math.abs(x - cube.x);
  const dy = Math.abs(y - cube.y);
  const dz = Math.abs(z - cube.z);
  if (dx > dy && dx > dz) x = -y - z;
  else if (dy > dz) y = -x - z;
  else z = -x - y;
  return { q: x, r: z };
}

function coordinateKey(coordinate: AxialCoordinate): string {
  return `${coordinate.q},${coordinate.r}`;
}

/**
 * Direct cube interpolation: O(min(distance, maxPoints)), including both
 * endpoints. Long display paths are evenly sampled instead of exploring a
 * rectangle or allocating BFS parent state.
 */
export function shortestHivePath(
  from: AxialCoordinate,
  to: AxialCoordinate,
  maxPoints = 256,
): readonly AxialCoordinate[] {
  if (!Number.isSafeInteger(maxPoints) || maxPoints < 2) throw new Error('invalid Hive path budget');
  const start = axialToCube(from);
  const end = axialToCube(to);
  const distance = Math.max(
    Math.abs(start.x - end.x),
    Math.abs(start.y - end.y),
    Math.abs(start.z - end.z),
  );
  if (distance === 0) return [from];
  const segments = Math.min(distance, maxPoints - 1);
  const path: AxialCoordinate[] = [];
  let previous = '';
  for (let index = 0; index <= segments; index += 1) {
    const ratio = index / segments;
    const coordinate = cubeRound({
      x: start.x + (end.x - start.x) * ratio,
      y: start.y + (end.y - start.y) * ratio,
      z: start.z + (end.z - start.z) * ratio,
    });
    const key = coordinateKey(coordinate);
    if (key !== previous) path.push(coordinate);
    previous = key;
  }
  return path;
}
