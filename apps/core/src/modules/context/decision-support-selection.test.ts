import { describe, expect, it } from 'vitest';
import type { JudgmentStandardView } from '../cognition/judgment-standard-view.js';
import { interpretDecisionSituation } from './decision-situation.js';
import { decisionSituationEvidenceKey, selectDecisionSupport, type DecisionEvidenceRef } from './decision-support-selection.js';

const task = '我应该选择生产依赖A还是生产依赖B？请检查维护历史和退出成本。';
const situation = interpretDecisionSituation(task);
const expanded = { cadence: 'NORMAL', expressionDepth: 'EXPANDED' } as const;

function standard(id: string, maturity: 'ESTABLISHED' | 'TENTATIVE' = 'ESTABLISHED', contested = false): JudgmentStandardView {
  return {
    semanticForm: 'JUDGMENT_STANDARD_V1',
    cognitionId: `cognition-${id}`,
    revisionId: id,
    revisionNo: 1,
    normativeText: `选择生产依赖时应检查维护历史和退出成本 (${id})`,
    payload: {
      trigger: {
        decisionDomain: '生产依赖',
        situationSummary: '选择生产依赖',
        requiredCues: ['维护历史', '退出成本'],
        excludedCues: ['仅看热度'],
      },
      judgmentMoves: [{ kind: 'CHECK', prompt: '检查维护历史', materiality: 'REQUIRED' }],
      evidenceRequirements: [
        {
          role: 'CHALLENGE',
          description: '寻找独立反例',
          acceptableSourceKindIds: ['FILE'],
          minIndependentGroups: 1,
          requiresObjectiveObservation: false,
        },
      ],
      applicability: { summary: '生产依赖', activities: ['选择'], objects: ['生产依赖'], toolsTechnologies: [], environments: [], audiences: [] },
      recommendedObservation: null,
    },
    payloadDigest: 'a'.repeat(64),
    temporalValidity: { kind: 'STANDING' },
    sourceRevisionId: `source-${id}`,
    evidenceSpanId: `norm-${id}`,
    materialApplicabilityCovered: true,
    projection: { eligibility: 'ELIGIBLE', baseMaturity: maturity, contested, reviewDue: false, reason: 'DIRECT_USER_NORM' },
    gaps: [
      {
        gapId: `gap-${id}`,
        target: { kind: 'STANDARD_REQUIREMENT', judgmentRevisionId: id, requirementOrdinal: 0 },
        requirement: {
          role: 'CHALLENGE',
          description: '寻找独立反例',
          acceptableSourceKindIds: ['FILE'],
          minIndependentGroups: 1,
          requiresObjectiveObservation: false,
        },
        applicability: { summary: '生产依赖', activities: ['选择'], objects: ['生产依赖'], toolsTechnologies: [], environments: [], audiences: [] },
        state: 'OPEN',
        sourceCutDigest: 'b'.repeat(64),
        causalRootRef: `standard:${id}`,
        autoSearchDepth: 0,
        generation: 1,
        createdAtMs: 1,
        updatedAtMs: 1,
      },
    ],
    createdAtMs: 1,
  };
}

const challenge: DecisionEvidenceRef = {
  kind: 'CHALLENGE',
  targetRevisionId: 'a',
  relationId: 'relation-1',
  evidenceCognitionId: 'challenge-cognition',
  evidenceRevisionId: 'challenge-revision',
  evidenceSpanId: 'challenge-span',
  sourceId: 'source-challenge',
  sourceRevisionId: 'challenge-source',
  requirementOrdinal: null,
};

describe('bounded judgment lane in the Context selector', () => {
  it('keys material subject and revision independently of request lineage or cue language', () => {
    const view = standard('a');
    const first = decisionSituationEvidenceKey(view, interpretDecisionSituation('选择生产依赖A还是生产依赖B？'));
    expect(first).toBe(decisionSituationEvidenceKey(view, interpretDecisionSituation('choose 生产依赖A or 生产依赖B? 请检查维护历史。')));
    expect(first).not.toBe(decisionSituationEvidenceKey(view, interpretDecisionSituation('选择生产依赖A还是生产依赖C？')));
    expect(first).not.toBe(decisionSituationEvidenceKey(standard('b'), interpretDecisionSituation('选择生产依赖A还是生产依赖B？')));
  });
  it('selects at most one established and one tentative from a five-item shortlist, with challenge and missing first', () => {
    const selected = selectDecisionSupport({
      taskText: task,
      situation,
      standards: [standard('e', 'TENTATIVE'), standard('d'), standard('c'), standard('b'), standard('a', 'ESTABLISHED', true), standard('f')],
      relations: [
        challenge,
        ...Array.from(
          { length: 8 },
          (_, index): DecisionEvidenceRef => ({
            kind: 'SUPPORT',
            targetRevisionId: 'a',
            relationId: `support-${index}`,
            evidenceSpanId: `support-span-${index}`,
            evidenceCognitionId: `support-cognition-${index}`,
            evidenceRevisionId: `support-revision-${index}`,
            sourceId: `source-${index}`,
            sourceRevisionId: `support-source-${index}`,
            requirementOrdinal: null,
          }),
        ),
      ],
      maxChars: 1_000,
      generatedAtMs: 1,
      ...expanded,
    });
    expect(selected.shortlistRevisionIds).toHaveLength(5);
    expect(selected.block?.standards.map((item) => item.revisionId)).toEqual(['a', 'e']);
    expect(selected.block?.challengeItems.map((item) => item.evidenceSpanId)).toEqual(['challenge-span']);
    expect(selected.block?.missingConditions[0]).toMatchObject({ targetRevisionId: 'a', evidenceGapId: 'gap-a', generation: 1 });
    expect((selected.block?.supportItems.length ?? 0) + (selected.block?.challengeItems.length ?? 0)).toBeLessThanOrEqual(3);
    expect(selected.text).toContain('暂定');
    expect(selected.text).toContain('匹配依据：触发词 维护历史、退出成本；适用范围 生产依赖');
  });

  it('omits an established rule if its material challenge cannot fit or lacks exact evidence', () => {
    const withoutEvidence = selectDecisionSupport({
      taskText: task,
      situation,
      standards: [standard('a', 'ESTABLISHED', true)],
      relations: [],
      maxChars: 550,
      generatedAtMs: 1,
      ...expanded,
    });
    expect(withoutEvidence.block).toBeNull();
    expect(withoutEvidence.reason).toBe('MATERIAL_CHALLENGE_UNAVAILABLE');
    const tooSmall = selectDecisionSupport({
      taskText: task,
      situation,
      standards: [standard('a', 'ESTABLISHED', true)],
      relations: [challenge],
      maxChars: 24,
      generatedAtMs: 1,
      ...expanded,
    });
    expect(tooSmall.block).toBeNull();
    expect(tooSmall.reason).toBe('DECISION_SUPPORT_OUTPUT_BUDGET');
  });

  it('keeps a challenge visible and reports every bounded-out challenge in the same block', () => {
    const selected = selectDecisionSupport({
      taskText: task,
      situation,
      standards: [standard('a', 'ESTABLISHED', true)],
      relations: [challenge, { ...challenge, relationId: 'relation-2', evidenceSpanId: 'challenge-span-2' }],
      additionalChallengeCounts: new Map([['a', 4]]),
      maxChars: 1_000,
      generatedAtMs: 1,
      cadence: 'QUIET',
      expressionDepth: 'COMPACT',
    });
    expect(selected.block?.challengeItems).toHaveLength(1);
    expect(selected.block?.challengeTruncation).toEqual({ reason: 'CHALLENGE_TRUNCATED', remainingCount: 5 });
    expect(selected.text).toContain('还有 5 条反例未在此展示');
  });

  it('does not let an unchallenged contested second rule ride beside an eligible first rule', () => {
    const selected = selectDecisionSupport({
      taskText: task,
      situation,
      standards: [standard('a'), standard('b', 'TENTATIVE', true)],
      relations: [],
      maxChars: 1_000,
      generatedAtMs: 1,
      ...expanded,
    });
    expect(selected.block?.standards.map(({ revisionId }) => revisionId)).toEqual(['a']);
  });

  it('drops optional support before a material challenge or missing condition when space tightens', () => {
    const support: DecisionEvidenceRef = {
      ...challenge,
      kind: 'SUPPORT',
      relationId: 'support-1',
      evidenceSpanId: 'support-span',
    };
    const input = {
      taskText: task,
      situation,
      standards: [standard('a', 'ESTABLISHED', true)],
      relations: [challenge, support],
      generatedAtMs: 1,
      ...expanded,
    };
    const full = selectDecisionSupport({ ...input, maxChars: 1_000 });
    expect(full.block?.supportItems).toHaveLength(1);
    const tightBudget = Buffer.byteLength(full.text, 'utf8') - 1;
    const tight = selectDecisionSupport({ ...input, maxChars: tightBudget });
    expect(tight.block?.supportItems).toHaveLength(0);
    expect(tight.block?.challengeItems).toHaveLength(1);
    expect(tight.block?.missingConditions).toHaveLength(1);
    expect(Buffer.byteLength(tight.text, 'utf8')).toBeLessThanOrEqual(tightBudget);
  });

  it('counts the block against the existing item cap', () => {
    const selected = selectDecisionSupport({
      taskText: task,
      situation,
      standards: [standard('a'), standard('b', 'TENTATIVE')],
      relations: [],
      maxChars: 550,
      maxStandards: 1,
      generatedAtMs: 1,
      ...expanded,
    });
    expect(selected.block?.standards.map(({ revisionId }) => revisionId)).toEqual(['a']);
  });

  it('requires exact trigger and applicability cues and never upgrades an ineligible standard', () => {
    const wrongCue = standard('wrong');
    const ineligible = { ...standard('ineligible'), projection: { ...standard('ineligible').projection, eligibility: 'INELIGIBLE' as const } };
    const selected = selectDecisionSupport({
      taskText: '我应该选择生产依赖A还是生产依赖B？仅看热度即可。',
      situation: interpretDecisionSituation('我应该选择生产依赖A还是生产依赖B？仅看热度即可。'),
      standards: [wrongCue, ineligible],
      relations: [],
      maxChars: 550,
      generatedAtMs: 1,
      ...expanded,
    });
    expect(selected.block).toBeNull();
    expect(selected.reason).toBe('NO_STRUCTURED_MATCH');
  });

  it('uses a single standard and material challenge or gap in COMPACT mode, and stays quiet without either', () => {
    const compact = selectDecisionSupport({
      taskText: task,
      situation,
      standards: [standard('a'), standard('b', 'TENTATIVE')],
      relations: [challenge],
      maxChars: 550,
      generatedAtMs: 1,
      cadence: 'QUIET',
      expressionDepth: 'COMPACT',
    });
    expect(compact.block?.standards).toHaveLength(1);
    expect(compact.block?.challengeItems).toHaveLength(1);
    expect(compact.block?.supportItems).toEqual([]);
    expect(compact.block?.missingConditions).toMatchObject([{ targetRevisionId: 'a', evidenceGapId: 'gap-a' }]);
    expect(compact.text).not.toContain('判断动作：');
    expect(
      selectDecisionSupport({
        taskText: task,
        situation,
        standards: [standard('a')],
        relations: [challenge],
        maxChars: Buffer.byteLength(compact.text, 'utf8') - 1,
        generatedAtMs: 1,
        cadence: 'QUIET',
        expressionDepth: 'COMPACT',
      }).reason,
    ).toBe('DECISION_SUPPORT_OUTPUT_BUDGET');
    const noMaterial = selectDecisionSupport({
      taskText: task,
      situation,
      standards: [{ ...standard('a'), gaps: [] }],
      relations: [],
      maxChars: 550,
      generatedAtMs: 1,
      cadence: 'QUIET',
      expressionDepth: 'COMPACT',
    });
    expect(noMaterial).toMatchObject({ block: null, reason: 'QUIET_NO_MATERIAL_NEED' });
  });

  it('selects the material standard in QUIET mode when the top-ranked standard has no material need', () => {
    const selected = selectDecisionSupport({
      taskText: task,
      situation,
      standards: [{ ...standard('a'), gaps: [] }, standard('b', 'TENTATIVE')],
      relations: [],
      maxChars: 550,
      generatedAtMs: 1,
      cadence: 'QUIET',
      expressionDepth: 'COMPACT',
    });
    expect(selected.reason).toBe('INCLUDED');
    expect(selected.block?.standards.map(({ revisionId }) => revisionId)).toEqual(['b']);
    expect(selected.block?.missingConditions).toMatchObject([{ targetRevisionId: 'b', evidenceGapId: 'gap-b' }]);
    const challenged = selectDecisionSupport({
      taskText: task,
      situation,
      standards: [
        { ...standard('a'), gaps: [] },
        { ...standard('b', 'TENTATIVE'), gaps: [] },
      ],
      relations: [{ ...challenge, targetRevisionId: 'b' }],
      maxChars: 550,
      generatedAtMs: 1,
      cadence: 'QUIET',
      expressionDepth: 'COMPACT',
    });
    expect(challenged.block?.standards.map(({ revisionId }) => revisionId)).toEqual(['b']);
    expect(challenged.block?.challengeItems).toMatchObject([{ targetRevisionId: 'b', evidenceSpanId: 'challenge-span' }]);
  });
});
