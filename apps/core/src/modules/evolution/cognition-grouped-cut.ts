import { createHash } from 'node:crypto';

/** Keep related sources and native sessions on the same side of the frozen cut. */
export function freezeCognitionGroupedCut<T extends { readonly groupKeys: readonly string[]; readonly observedAtMs: number; readonly stableId: string }>(
  facts: readonly T[],
  minimumVerification: number,
): readonly (T & { readonly groupId: string; readonly split: 'TRAINING' | 'VERIFICATION' })[] | null {
  const recent = [...facts].sort((a, b) => a.observedAtMs - b.observedAtMs || a.stableId.localeCompare(b.stableId)).slice(-100);
  if (recent.length < 8 + minimumVerification || recent.some((fact) => fact.groupKeys.length === 0)) return null;
  const parent = recent.map((_, index) => index);
  const root = (index: number): number => {
    while (parent[index] !== index) index = parent[index]!;
    return index;
  };
  const seen = new Map<string, number>();
  for (const [index, fact] of recent.entries()) {
    for (const key of fact.groupKeys) {
      const first = seen.get(key);
      if (first === undefined) seen.set(key, index);
      else parent[root(index)] = root(first);
    }
  }
  const roots = recent.map((_, index) => root(index));
  const groups = [...new Set(roots)];
  if (groups.length < 3) return null;
  const groupIds = new Map(
    groups.map((group) => [
      group,
      createHash('sha256')
        .update(JSON.stringify([...new Set(recent.flatMap((fact, index) => (roots[index] === group ? fact.groupKeys : [])))].sort()))
        .digest('hex'),
    ]),
  );
  let boundary = -1;
  let distance = Number.POSITIVE_INFINITY;
  let trainingCount = 0;
  for (let index = 0; index < groups.length - 1; index += 1) {
    trainingCount += roots.filter((group) => group === groups[index]).length;
    const verificationCount = recent.length - trainingCount;
    if (trainingCount < 8 || verificationCount < minimumVerification || index < 1) continue;
    const candidateDistance = Math.abs(trainingCount - (recent.length * 2) / 3);
    if (candidateDistance < distance) {
      boundary = index;
      distance = candidateDistance;
    }
  }
  if (boundary < 0) return null;
  const trainingGroups = new Set(groups.slice(0, boundary + 1));
  return recent.map((fact, index) => ({
    ...fact,
    groupId: groupIds.get(roots[index]!)!,
    split: trainingGroups.has(roots[index]!) ? 'TRAINING' : 'VERIFICATION',
  }));
}
