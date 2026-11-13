import { expect, it, vi } from 'vitest';
import type { ContextSelectionPolicy } from '../context/context-contract.js';
import { BASELINE_BEHAVIOR_BUNDLE, changesOnlyTarget, nextBehaviorPolicyBundle, type BehaviorPolicyBundle } from './behavior-policy.js';
import { EvolutionDiscovery } from './evolution-discovery.js';
import type { FrozenContextEvaluationUnit } from './evolution-evidence-contract.js';

type Proposal = { readonly context: ContextSelectionPolicy; readonly reasonCode: string } | null;
const training: FrozenContextEvaluationUnit[] = Array.from({ length: 8 }, (_, index) => ({
  unitId: `unit-${index}`,
  groupId: `group-${index % 2}`,
  split: 'TRAINING',
  feedbackRefs: [],
  runIds: [`run-${index}`],
  packId: `pack-${index}`,
}));

function producer(signal: 'vector-failure' | 'needed' | 'rerank' | 'needed-irrelevant' | 'needed-long') {
  return Object.assign(Object.create(EvolutionDiscovery.prototype), {
    context: {
      evaluationRouteFacts: () => ({
        vectorState: signal === 'vector-failure' ? 'DISABLED_FAILURE' : 'USED',
        rerankState: signal === 'rerank' ? 'DISABLED_FAILURE' : 'NOT_REQUESTED',
      }),
    },
    contextUnitInput: (unit: FrozenContextEvaluationUnit) => ({
      state: 'READY',
      inputRef: { kind: 'EXACT_SOURCE', packId: unit.packId },
      neededRevisionIds: signal.startsWith('needed') ? ['needed'] : [],
      irrelevantRevisionIds: signal === 'needed-irrelevant' ? ['irrelevant'] : [],
      reasonCodes: signal === 'needed-long' ? ['TOO_LONG'] : [],
    }),
  }) as { remoteCandidate(units: readonly FrozenContextEvaluationUnit[], programmeId: string, baseline: ContextSelectionPolicy): Proposal };
}

const matrix = (['CURRENT', 'LEXICAL_ONLY', 'HYBRID_NO_RERANK'] as const).flatMap((route) =>
  (['EQUAL', 'LEXICAL_HEAVY', 'VECTOR_HEAVY'] as const).flatMap((weightMode) =>
    (['vector-failure', 'needed'] as const).map((signal) => ({ route, weightMode, signal })),
  ),
);

it.each(matrix)('keeps one changed leaf for $route/$weightMode/$signal', ({ route, weightMode, signal }) => {
  const baseline: ContextSelectionPolicy = { route, weightMode, optionalBudgetPercent: 75 };
  const result = producer(signal).remoteCandidate(training, 'programme', baseline);
  const expected =
    signal === 'vector-failure'
      ? route === 'LEXICAL_ONLY'
        ? null
        : { ...baseline, route: 'LEXICAL_ONLY' }
      : route !== 'CURRENT'
        ? { ...baseline, route: 'CURRENT' }
        : weightMode !== 'VECTOR_HEAVY'
          ? { ...baseline, weightMode: 'VECTOR_HEAVY' }
          : null;
  expect(result?.context ?? null).toEqual(expected);
  expect(baseline).toEqual({ route, weightMode, optionalBudgetPercent: 75 });
  if (result !== null) {
    const original = { ...BASELINE_BEHAVIOR_BUNDLE, context: baseline };
    expect(changesOnlyTarget(original, { ...nextBehaviorPolicyBundle(original), context: result.context }, 'CONTEXT_SELECTION_V1')).toBe(true);
  }
});

it('preserves rerank priority, proceeds past an already satisfied needed signal, and keeps support bounds', () => {
  const baseline: ContextSelectionPolicy = { route: 'CURRENT', weightMode: 'VECTOR_HEAVY', optionalBudgetPercent: 100 };
  expect(producer('rerank').remoteCandidate(training, 'programme', baseline)).toEqual({
    context: { ...baseline, route: 'HYBRID_NO_RERANK' },
    reasonCode: 'CONTEXT_RERANK_FAILURE',
  });
  expect(producer('needed-irrelevant').remoteCandidate(training, 'programme', baseline)).toEqual({
    context: { ...baseline, weightMode: 'LEXICAL_HEAVY' },
    reasonCode: 'CONTEXT_IRRELEVANT',
  });
  expect(producer('needed-long').remoteCandidate(training, 'programme', baseline)).toEqual({
    context: { ...baseline, optionalBudgetPercent: 75 },
    reasonCode: 'CONTEXT_TOO_LONG',
  });
  expect(producer('vector-failure').remoteCandidate(training.slice(0, 7), 'programme', baseline)).toBeNull();
  expect(
    producer('vector-failure').remoteCandidate(
      training.map((unit) => ({ ...unit, groupId: 'same-group' })),
      'programme',
      baseline,
    ),
  ).toBeNull();
});

it.each(['unchanged', 'two-leaves', 'legal', 'absent'] as const)('settles %s output through the original admission owner', (kind) => {
  const baseline: BehaviorPolicyBundle = {
    ...nextBehaviorPolicyBundle(BASELINE_BEHAVIOR_BUNDLE),
    cognition: { guidanceText: 'Keep the original guidance.', maxRetryRounds: 2 },
    llm: { profileRef: 'existing-profile' },
    nudge: { mode: 'QUIET' },
    decisionSupportDelivery: { state: 'ENABLED', cadence: 'QUIET', expressionDepth: 'EXPANDED' },
  };
  const settle = vi.fn();
  const proposed =
    kind === 'absent'
      ? null
      : {
          context: {
            ...baseline.context,
            ...(kind === 'unchanged' ? {} : { route: 'LEXICAL_ONLY' as const }),
            ...(kind === 'two-leaves' ? { weightMode: 'VECTOR_HEAVY' as const } : {}),
          },
          reasonCode: 'FIXTURE_PROPOSAL',
        };
  const owner = Object.assign(Object.create(EvolutionDiscovery.prototype), {
    repository: {
      contextBaseline: () => ({ bundle: baseline, contextPolicy: baseline.context, candidateId: 'parent' }),
      trainingContextUnits: () => training,
      settleContextProposal: settle,
    },
    context: { listOnlyByUserChoice: () => false },
    remoteCandidate: vi.fn(() => proposed),
  }) as { proposeContextCandidate(evaluationId: string, programmeId: string, validUntilMs: number, nowMs: number): void };
  owner.proposeContextCandidate('evaluation', 'programme', 1000, 1);
  expect(settle).toHaveBeenCalledOnce();
  if (kind === 'legal') {
    const input = settle.mock.calls[0]![0] as { bundleJson: string };
    expect(JSON.parse(input.bundleJson)).toEqual({ ...baseline, context: proposed!.context });
    expect(settle).toHaveBeenCalledWith(
      expect.objectContaining({
        candidateId: expect.any(String),
        payloadDigest: expect.any(String),
        reasonCode: 'FIXTURE_PROPOSAL',
        parentCandidateId: 'parent',
        nextStep: 'SELECT',
      }),
    );
  } else {
    expect(settle).toHaveBeenCalledWith(
      expect.objectContaining({
        candidateId: null,
        bundleJson: null,
        payloadDigest: null,
        reasonCode: kind === 'absent' ? 'INSUFFICIENT_TRAINING_SIGNAL' : 'CONTEXT_PROPOSAL_NOT_SINGLE_LEAF',
      }),
    );
  }
});
