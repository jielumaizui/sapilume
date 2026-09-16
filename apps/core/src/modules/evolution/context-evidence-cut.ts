import { createHash } from 'node:crypto';

export interface ContextFeedbackFact {
  readonly sourceRef: string;
  readonly sourceVersion: string;
  readonly runIds: readonly string[];
  readonly sessionKeys: readonly string[];
  readonly observedAtMs: number;
  readonly expiresAtMs: number;
}

export interface ContextEvidenceUnit {
  readonly unitId: string;
  readonly groupId: string;
  readonly feedbackRefs: readonly { readonly sourceRef: string; readonly sourceVersion: string }[];
  readonly runIds: readonly string[];
  readonly observedAtMs: number;
  readonly expiresAtMs: number;
  readonly split: 'TRAINING' | 'VERIFICATION';
}

function digest(values: readonly string[]): string {
  return createHash('sha256')
    .update(JSON.stringify([...values].sort()))
    .digest('hex');
}

function root(parents: number[], index: number): number {
  let current = index;
  while (parents[current] !== current) {
    parents[current] = parents[parents[current]!]!;
    current = parents[current]!;
  }
  return current;
}

/** A linked Run is one evidence unit even when it has repeated or revised feedback. */
export function freezeContextEvidenceCut(
  facts: readonly ContextFeedbackFact[],
):
  | { readonly state: 'READY'; readonly units: readonly ContextEvidenceUnit[] }
  | { readonly state: 'INSUFFICIENT' | 'COMPONENT_TOO_LARGE'; readonly units: readonly ContextEvidenceUnit[] } {
  type Component = {
    runs: Set<string>;
    sessions: Set<string>;
    feedback: Map<string, { sourceRef: string; sourceVersion: string }>;
    observedAtMs: number;
    expiresAtMs: number;
  };
  const validFacts = facts.filter((fact) => fact.runIds.length > 0 && fact.runIds.length <= 20 && fact.sessionKeys.length > 0);
  const factParents = validFacts.map((_, index) => index);
  const firstByRun = new Map<string, number>();
  for (const [index, fact] of validFacts.entries()) {
    for (const runId of fact.runIds) {
      const first = firstByRun.get(runId);
      if (first === undefined) firstByRun.set(runId, index);
      else factParents[root(factParents, index)] = root(factParents, first);
    }
  }
  const componentsByRoot = new Map<number, Component>();
  for (const [index, fact] of validFacts.entries()) {
    const key = root(factParents, index);
    const component = componentsByRoot.get(key) ?? {
      runs: new Set<string>(),
      sessions: new Set<string>(),
      feedback: new Map<string, { sourceRef: string; sourceVersion: string }>(),
      observedAtMs: fact.observedAtMs,
      expiresAtMs: fact.expiresAtMs,
    };
    for (const runId of fact.runIds) component.runs.add(runId);
    for (const session of fact.sessionKeys) component.sessions.add(session);
    component.feedback.set(fact.sourceRef, { sourceRef: fact.sourceRef, sourceVersion: fact.sourceVersion });
    component.observedAtMs = Math.min(component.observedAtMs, fact.observedAtMs);
    component.expiresAtMs = Math.min(component.expiresAtMs, fact.expiresAtMs);
    if (component.runs.size > 100) return { state: 'COMPONENT_TOO_LARGE', units: [] };
    componentsByRoot.set(key, component);
  }
  const components = [...componentsByRoot.values()];

  const parents = components.map((_, index) => index);
  const firstBySession = new Map<string, number>();
  for (const [index, component] of components.entries()) {
    for (const session of component.sessions) {
      const first = firstBySession.get(session);
      if (first === undefined) firstBySession.set(session, index);
      else parents[root(parents, index)] = root(parents, first);
    }
  }
  const sessionsByRoot = new Map<number, Set<string>>();
  for (const [index, component] of components.entries()) {
    const sessions = sessionsByRoot.get(root(parents, index)) ?? new Set<string>();
    for (const session of component.sessions) sessions.add(session);
    sessionsByRoot.set(root(parents, index), sessions);
  }
  const grouped = components.map((component, index) => ({ component, groupId: digest([...(sessionsByRoot.get(root(parents, index)) ?? [])]) }));
  const ordered = grouped
    .sort(
      (left, right) =>
        left.component.observedAtMs - right.component.observedAtMs || digest([...left.component.runs]).localeCompare(digest([...right.component.runs])),
    )
    .slice(-100);
  const groups = new Map<string, typeof ordered>();
  for (const entry of ordered) {
    const members = groups.get(entry.groupId) ?? [];
    members.push(entry);
    groups.set(entry.groupId, members);
  }
  const orderedGroups = [...groups.entries()].sort(
    (left, right) =>
      Math.min(...left[1].map((entry) => entry.component.observedAtMs)) - Math.min(...right[1].map((entry) => entry.component.observedAtMs)) ||
      left[0].localeCompare(right[0]),
  );
  let boundary = -1;
  let distance = Number.POSITIVE_INFINITY;
  let trainingCount = 0;
  for (let index = 0; index < orderedGroups.length - 1; index += 1) {
    trainingCount += orderedGroups[index]![1].length;
    const verificationCount = ordered.length - trainingCount;
    if (trainingCount < 8 || verificationCount < 4) continue;
    const candidateDistance = Math.abs(trainingCount - (ordered.length * 2) / 3);
    if (candidateDistance < distance) {
      boundary = index;
      distance = candidateDistance;
    }
  }
  const training = new Set(orderedGroups.slice(0, boundary + 1).map(([groupId]) => groupId));
  const units: ContextEvidenceUnit[] = ordered.map(({ component, groupId }) => {
    return {
      unitId: digest([...component.runs]),
      groupId,
      feedbackRefs: [...component.feedback.values()].sort((left, right) => left.sourceRef.localeCompare(right.sourceRef)),
      runIds: [...component.runs].sort(),
      observedAtMs: component.observedAtMs,
      expiresAtMs: component.expiresAtMs,
      split: training.has(groupId) ? 'TRAINING' : 'VERIFICATION',
    };
  });
  return { state: ordered.length >= 12 && orderedGroups.length >= 3 && boundary >= 0 ? 'READY' : 'INSUFFICIENT', units };
}
