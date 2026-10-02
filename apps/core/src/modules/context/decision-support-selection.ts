import { createHash } from 'node:crypto';
import type { JudgmentStandardView } from '../cognition/judgment-standard-view.js';
import type { DecisionSituation } from './decision-situation.js';
import { DECISION_SUPPORT_SELECTOR_VERSION } from './decision-support-versions.js';

interface DecisionEvidenceBase {
  readonly kind: 'SUPPORT' | 'CHALLENGE';
  readonly targetRevisionId: string;
  readonly evidenceSpanId: string;
  readonly sourceId: string;
  readonly sourceRevisionId: string;
  readonly requirementOrdinal: number | null;
}

export type DecisionEvidenceRef = DecisionEvidenceBase &
  (
    | { readonly relationId: string; readonly evidenceCognitionId: string; readonly evidenceRevisionId: string; readonly signalId?: never }
    | { readonly signalId: string; readonly relationId?: never; readonly evidenceCognitionId?: never; readonly evidenceRevisionId?: never }
  );

function evidenceRefId(item: DecisionEvidenceRef): string {
  return item.signalId ?? item.relationId;
}

export interface DecisionSupportBlock {
  readonly blockId: string;
  readonly situationKind: 'DECISION' | 'REVIEW';
  readonly standards: readonly {
    readonly cognitionId: string;
    readonly revisionId: string;
    readonly situationEvidenceKey: string;
    readonly eligibility: 'ELIGIBLE';
    readonly baseMaturity: 'ESTABLISHED' | 'TENTATIVE';
    readonly contested: boolean;
    readonly reviewDue: boolean;
    readonly triggerSummary: string;
    readonly judgmentMoves: readonly string[];
    readonly whyMatched: string;
    readonly normativeText: string;
  }[];
  readonly supportItems: readonly DecisionEvidenceRef[];
  readonly challengeItems: readonly DecisionEvidenceRef[];
  readonly challengeTruncation?: { readonly reason: 'CHALLENGE_TRUNCATED'; readonly remainingCount: number } | null;
  readonly missingConditions: readonly {
    readonly targetRevisionId: string;
    readonly evidenceGapId: string;
    readonly requirementOrdinal: number;
    readonly generation: number;
  }[];
  readonly caveat: string;
  readonly generatedAtMs: number;
}

export interface DecisionSupportSelection {
  readonly block: DecisionSupportBlock | null;
  readonly text: string;
  readonly shortlistRevisionIds: readonly string[];
  readonly reason:
    | 'INELIGIBLE_SITUATION'
    | 'NO_STRUCTURED_MATCH'
    | 'MATERIAL_CHALLENGE_UNAVAILABLE'
    | 'QUIET_NO_MATERIAL_NEED'
    | 'DECISION_SUPPORT_OUTPUT_BUDGET'
    | 'INCLUDED';
}

function scopeCues(view: JudgmentStandardView): readonly string[] {
  const applicability = view.payload.applicability;
  return [
    view.payload.trigger.decisionDomain,
    applicability.summary,
    ...applicability.activities,
    ...applicability.objects,
    ...applicability.toolsTechnologies,
    ...applicability.environments,
    ...applicability.audiences,
  ];
}

/** Content-free key for a material decision situation, independent of request lineage. */
export function decisionSituationEvidenceKey(view: JudgmentStandardView, situation: DecisionSituation): string {
  if (situation.subject === null || situation.gateResult !== 'ELIGIBLE_EXPLICIT') throw new Error('DECISION_SITUATION_INELIGIBLE');
  const subject = situation.subject.normalize('NFKC').toLowerCase().replace(/还是/gu, ' or ').replace(/\s+/gu, ' ').trim();
  return createHash('sha256')
    .update(
      JSON.stringify({
        revisionId: view.revisionId,
        kind: situation.kind,
        subject,
        decisionDomain: view.payload.trigger.decisionDomain,
        requiredCues: view.payload.trigger.requiredCues,
        applicability: view.payload.applicability,
      }),
    )
    .digest('hex');
}

function scopeMatch(view: JudgmentStandardView, taskText: string): string | undefined {
  const query = taskText.toLocaleLowerCase();
  return scopeCues(view).find((cue) => query.includes(cue.toLocaleLowerCase()));
}

function matches(view: JudgmentStandardView, taskText: string, nowMs: number): boolean {
  if (view.projection.eligibility !== 'ELIGIBLE') return false;
  const validity = view.temporalValidity;
  if ((validity.kind === 'EFFECTIVE_FROM' || validity.kind === 'EFFECTIVE_DURING') && nowMs < validity.effectiveFromMs) return false;
  if ((validity.kind === 'EXPIRES_AT' || validity.kind === 'EFFECTIVE_DURING') && nowMs >= validity.expiresAtMs) return false;
  const query = taskText.toLocaleLowerCase();
  const includes = (cue: string) => query.includes(cue.toLocaleLowerCase());
  const trigger = view.payload.trigger;
  if (!trigger.requiredCues.every(includes) || trigger.excludedCues.some(includes)) return false;
  return scopeMatch(view, taskText) !== undefined;
}

function render(block: DecisionSupportBlock, expressionDepth: 'COMPACT' | 'EXPANDED'): string {
  const lines = ['Sapilume decision support:\n'];
  for (const standard of block.standards) {
    lines.push(`- [${standard.baseMaturity === 'TENTATIVE' ? '暂定' : '已建立'}; ${standard.revisionId}] ${standard.normativeText}\n`);
    if (expressionDepth === 'EXPANDED') {
      lines.push(`  匹配依据：${standard.whyMatched}\n`);
      for (const move of standard.judgmentMoves) lines.push(`  判断动作：${move}\n`);
    }
  }
  for (const item of block.challengeItems) lines.push(`- 反例 [${evidenceRefId(item)}; evidence:${item.evidenceSpanId}]\n`);
  if (block.challengeTruncation) lines.push(`- 还有 ${block.challengeTruncation.remainingCount} 条反例未在此展示，请查看标准详情。\n`);
  for (const item of block.missingConditions) lines.push(`- 待补条件 [gap:${item.evidenceGapId}; generation:${item.generation}]\n`);
  if (expressionDepth === 'EXPANDED') for (const item of block.supportItems) lines.push(`- 支持 [${evidenceRefId(item)}; evidence:${item.evidenceSpanId}]\n`);
  lines.push(`${block.caveat}\n`);
  return lines.join('');
}

/** Same request-local Context candidate pool: structured matching is required,
 * and challenge/missing evidence wins the shared three-ref budget. */
export function selectDecisionSupport(input: {
  readonly taskText: string;
  readonly situation: DecisionSituation;
  readonly standards: readonly JudgmentStandardView[];
  readonly relations: readonly DecisionEvidenceRef[];
  readonly additionalChallengeCounts?: ReadonlyMap<string, number>;
  readonly maxChars: number;
  readonly maxStandards?: number;
  readonly generatedAtMs: number;
  readonly cadence: 'QUIET' | 'NORMAL';
  readonly expressionDepth: 'COMPACT' | 'EXPANDED';
}): DecisionSupportSelection {
  const omitted = (
    reason: Exclude<DecisionSupportSelection['reason'], 'INCLUDED'>,
    shortlistRevisionIds: readonly string[] = [],
  ): DecisionSupportSelection => ({
    block: null,
    text: '',
    shortlistRevisionIds,
    reason,
  });
  if (input.situation.gateResult !== 'ELIGIBLE_EXPLICIT' || input.situation.kind === 'NONE') return omitted('INELIGIBLE_SITUATION');
  if (input.maxStandards !== undefined && input.maxStandards < 1) return omitted('DECISION_SUPPORT_OUTPUT_BUDGET');
  const situationKind = input.situation.kind;
  const ranked = input.standards
    .slice(0, 40)
    .filter((view) => matches(view, input.taskText, input.generatedAtMs))
    .sort(
      (a, b) =>
        Number(b.projection.baseMaturity === 'ESTABLISHED') - Number(a.projection.baseMaturity === 'ESTABLISHED') ||
        Number(b.projection.contested) - Number(a.projection.contested) ||
        a.revisionId.localeCompare(b.revisionId),
    );
  const shortlist = ranked.slice(0, 5);
  const tentative = ranked.find(({ projection }) => projection.baseMaturity === 'TENTATIVE');
  if (tentative !== undefined && !shortlist.includes(tentative) && shortlist.length === 5) shortlist[4] = tentative;
  const shortlistRevisionIds = shortlist.map(({ revisionId }) => revisionId);
  if (shortlist.length === 0) return omitted('NO_STRUCTURED_MATCH');
  const firstEstablished = shortlist.find(({ projection }) => projection.baseMaturity === 'ESTABLISHED');
  const firstTentative = shortlist.find(({ projection }) => projection.baseMaturity === 'TENTATIVE');
  const hasMaterialNeed = (view: JudgmentStandardView) =>
    input.relations.some((item) => item.kind === 'CHALLENGE' && item.targetRevisionId === view.revisionId) ||
    view.gaps.some(({ state }) => state === 'OPEN' || state === 'PARTIALLY_ADDRESSED');
  const first = (input.cadence === 'QUIET' ? shortlist.find(hasMaterialNeed) : undefined) ?? firstEstablished ?? firstTentative!;
  const companion = first.projection.baseMaturity === 'ESTABLISHED' ? firstTentative : firstEstablished;
  const candidates = input.expressionDepth === 'EXPANDED' && companion !== undefined && companion !== first ? [first, companion] : [first];
  if (input.maxStandards === 1) candidates.length = 1;

  const compose = (views: readonly JudgmentStandardView[]): { block: DecisionSupportBlock; text: string } | null => {
    const revisionIds = new Set(views.map(({ revisionId }) => revisionId));
    const chosen = input.relations.filter((item) => revisionIds.has(item.targetRevisionId));
    const challenges: DecisionEvidenceRef[] = [];
    const supports: DecisionEvidenceRef[] = [];
    const seenSpans = new Set<string>();
    const challengeCandidates = chosen.filter(({ kind }) => kind === 'CHALLENGE');
    const requiredChallenges = views.flatMap(({ revisionId }) => challengeCandidates.find((item) => item.targetRevisionId === revisionId) ?? []);
    for (const item of [...requiredChallenges, ...challengeCandidates, ...chosen.filter(({ kind }) => kind === 'SUPPORT')]) {
      if (seenSpans.has(item.evidenceSpanId) || seenSpans.size >= 3) continue;
      seenSpans.add(item.evidenceSpanId);
      (item.kind === 'CHALLENGE' ? challenges : supports).push(item);
    }
    if (views.some((view) => view.projection.contested && !challenges.some((item) => item.targetRevisionId === view.revisionId))) return null;
    const gaps = views.map((view) =>
      view.gaps
        .filter(({ state }) => state === 'OPEN' || state === 'PARTIALLY_ADDRESSED')
        .map((gap) => ({
          targetRevisionId: view.revisionId,
          evidenceGapId: gap.gapId,
          requirementOrdinal: gap.target.requirementOrdinal,
          generation: gap.generation,
        })),
    );
    const allMissingConditions = [...gaps.flatMap((group) => group.slice(0, 1)), ...gaps.flatMap((group) => group.slice(1))].slice(0, 3);
    const materialChallenges = input.expressionDepth === 'COMPACT' ? challenges.slice(0, 1) : challenges;
    const hiddenChallengeCount =
      new Set(challengeCandidates.map(({ evidenceSpanId }) => evidenceSpanId)).size -
      new Set(materialChallenges.map(({ evidenceSpanId }) => evidenceSpanId)).size +
      views.reduce((count, { revisionId }) => count + (input.additionalChallengeCounts?.get(revisionId) ?? 0), 0);
    const missingConditions = allMissingConditions.slice(0, input.expressionDepth === 'COMPACT' ? 1 : 3);
    if (input.cadence === 'QUIET' && materialChallenges.length === 0 && missingConditions.length === 0) return null;
    for (let supportCount = input.expressionDepth === 'COMPACT' ? 0 : supports.length; supportCount >= 0; supportCount -= 1) {
      const supportItems = input.expressionDepth === 'COMPACT' ? [] : supports.slice(0, supportCount);
      const block: DecisionSupportBlock = {
        blockId: createHash('sha256')
          .update(
            JSON.stringify({
              inputDigest: input.situation.inputDigest,
              revisionIds: views.map(({ revisionId }) => revisionId),
              relationIds: [...materialChallenges, ...supportItems].map(evidenceRefId),
              hiddenChallengeCount,
              gapIds: missingConditions.map(({ evidenceGapId, generation }) => [evidenceGapId, generation]),
              selectorVersion: DECISION_SUPPORT_SELECTOR_VERSION,
              expressionDepth: input.expressionDepth,
            }),
          )
          .digest('hex'),
        situationKind,
        standards: views.map((view) => ({
          cognitionId: view.cognitionId,
          revisionId: view.revisionId,
          situationEvidenceKey: decisionSituationEvidenceKey(view, input.situation),
          eligibility: 'ELIGIBLE',
          baseMaturity: view.projection.baseMaturity,
          contested: view.projection.contested,
          reviewDue: view.projection.reviewDue,
          triggerSummary: view.payload.trigger.situationSummary,
          judgmentMoves: view.payload.judgmentMoves.map(({ prompt }) => prompt),
          whyMatched: [
            `触发词 ${view.payload.trigger.requiredCues.join('、') || view.payload.trigger.decisionDomain}`,
            `适用范围 ${scopeMatch(view, input.taskText) ?? view.payload.trigger.decisionDomain}`,
          ].join('；'),
          normativeText: view.normativeText,
        })),
        supportItems,
        challengeItems: materialChallenges,
        challengeTruncation: hiddenChallengeCount > 0 ? { reason: 'CHALLENGE_TRUNCATED', remainingCount: hiddenChallengeCount } : null,
        missingConditions,
        caveat: materialChallenges.length === 0 ? '当前合资格资料中未找到独立反证。' : '反例不自动推翻或确认标准。',
        generatedAtMs: input.generatedAtMs,
      };
      const text = render(block, input.expressionDepth);
      if (Buffer.byteLength(text, 'utf8') <= input.maxChars) return { block, text };
    }
    return null;
  };
  if (first.projection.contested && !input.relations.some((item) => item.kind === 'CHALLENGE' && item.targetRevisionId === first.revisionId)) {
    return omitted('MATERIAL_CHALLENGE_UNAVAILABLE', shortlistRevisionIds);
  }
  if (input.cadence === 'QUIET' && !hasMaterialNeed(first)) return omitted('QUIET_NO_MATERIAL_NEED', shortlistRevisionIds);
  for (const count of candidates.length === 1 ? [1] : [2, 1]) {
    const composed = compose(candidates.slice(0, count));
    if (composed !== null) {
      return { ...composed, shortlistRevisionIds, reason: 'INCLUDED' };
    }
  }
  return omitted(
    input.cadence === 'QUIET' && candidates.every((view) => view.gaps.length === 0) ? 'QUIET_NO_MATERIAL_NEED' : 'DECISION_SUPPORT_OUTPUT_BUDGET',
    shortlistRevisionIds,
  );
}
