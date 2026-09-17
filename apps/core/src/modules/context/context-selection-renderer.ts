import type { CurrentCognitionRevision } from '../cognition/cognition-contract.js';
import type { ContextPackItem, ContextReasonCode, PackagedContextCandidate } from './context-contract.js';
import type { EvidenceAnswer } from './evidence-answer-contract.js';
import { CONTEXT_LIST_HEADER, isProtectedContextCandidate, selectContextLines } from './context-policy-selection.js';

type EligibilityCandidate = Pick<CurrentCognitionRevision, 'allowedInfluence' | 'type' | 'temporalValidity'>;

export function renderContextContent(
  answer: EvidenceAnswer,
  evidenceList: string,
  protectedList: string,
  budget: number,
): { readonly answer: EvidenceAnswer; readonly content: string; readonly truncated: boolean; readonly protectedOnly: boolean } {
  if (answer.kind === 'EVIDENCE_LIST_ONLY') return { answer, content: evidenceList, truncated: false, protectedOnly: false };
  const answerContent =
    answer.kind === 'ABSTAIN'
      ? 'Sapilume evidence answer: insufficient evidence.\n'
      : `Sapilume evidence answer:\n${answer.claims
          .map((claim) => `- ${claim.text} [${claim.evidenceSpanIds.map((id) => `evidence:${id}`).join(', ')}]\n`)
          .join('')}`;
  if (answerContent.length + evidenceList.length <= budget) {
    return { answer, content: answerContent + evidenceList, truncated: false, protectedOnly: false };
  }
  if (protectedList.length > 0 && answerContent.length + protectedList.length <= budget) {
    return { answer, content: answerContent + protectedList, truncated: true, protectedOnly: true };
  }
  return {
    answer: { kind: 'EVIDENCE_LIST_ONLY', reasonCode: 'OUTPUT_BUDGET' },
    content: evidenceList,
    truncated: true,
    protectedOnly: false,
  };
}

function isContinuousContextType(type: string): boolean {
  return type === 'UserDirective' || type === 'UserPreference' || type === 'UserDecision';
}

export function contextExclusionReason(candidate: EligibilityCandidate, hasTaskTerms: boolean, asOfMs: number): ContextReasonCode | null {
  const temporal = candidate.temporalValidity;
  if ((temporal.kind === 'EFFECTIVE_FROM' || temporal.kind === 'EFFECTIVE_DURING') && asOfMs < temporal.effectiveFromMs) {
    return 'EXCLUDED_NOT_YET_EFFECTIVE';
  }
  if ((temporal.kind === 'EXPIRES_AT' || temporal.kind === 'EFFECTIVE_DURING') && asOfMs >= temporal.expiresAtMs) {
    return 'EXCLUDED_TEMPORALLY_EXPIRED';
  }
  if (!candidate.allowedInfluence.includes('RETRIEVAL')) return 'EXCLUDED_INFLUENCE_NOT_APPLICABLE';
  if (!hasTaskTerms && !isContinuousContextType(candidate.type)) return 'EXCLUDED_LOW_RELEVANCE';
  return null;
}

export function renderContextLine(candidate: CurrentCognitionRevision): string {
  return `- [${candidate.type}; ${candidate.applicability.summary}] ${candidate.statement}\n`;
}

export function renderContextSelection(input: {
  readonly packaged: readonly PackagedContextCandidate[];
  readonly hasTaskTerms: boolean;
  readonly asOfMs: number;
  readonly maxItems: number;
  readonly maxChars: number;
  readonly optionalBudgetPercent: 100 | 75 | 50;
  readonly checkDeadline: () => void;
}) {
  const items: ContextPackItem[] = [];
  const decisions: Array<{
    cognitionId: string | null;
    revisionId: string | null;
    outcome: 'INCLUDED' | 'EXCLUDED';
    reasonCodes: readonly ContextReasonCode[];
  }> = [];
  const candidates: PackagedContextCandidate[] = [];
  for (const packagedCandidate of input.packaged) {
    input.checkDeadline();
    const candidate = packagedCandidate.revision;
    const exclusion = contextExclusionReason(candidate, input.hasTaskTerms, input.asOfMs);
    if (exclusion === null) {
      candidates.push(packagedCandidate);
      continue;
    }
    decisions.push({ cognitionId: candidate.cognitionId, revisionId: candidate.revisionId, outcome: 'EXCLUDED', reasonCodes: [exclusion] });
  }
  input.checkDeadline();
  const lineSelection = selectContextLines({
    candidates: candidates.map(({ revision }) => ({
      revisionId: revision.revisionId,
      lineChars: renderContextLine(revision).length,
      protected: isProtectedContextCandidate(revision),
    })),
    maxItems: input.maxItems,
    maxChars: input.maxChars,
    optionalBudgetPercent: input.optionalBudgetPercent,
  });
  const selectedIds = new Set(lineSelection.selectedRevisionIds);
  const orderedCandidates = [
    ...candidates.filter(({ revision }) => isProtectedContextCandidate(revision)),
    ...candidates.filter(({ revision }) => !isProtectedContextCandidate(revision)),
  ];
  let evidenceList = CONTEXT_LIST_HEADER;
  const truncated = lineSelection.excludedProtectedRevisionIds.length + lineSelection.excludedOrdinaryRevisionIds.length > 0;
  const includedCandidates: PackagedContextCandidate[] = [];
  for (const packagedCandidate of orderedCandidates) {
    input.checkDeadline();
    const candidate = packagedCandidate.revision;
    const inclusionCodes: ContextReasonCode[] = [
      'INCLUDED_APPLICABILITY_MATCH',
      'INCLUDED_TEMPORAL_MATCH',
      ...(input.hasTaskTerms ? (['INCLUDED_TASK_RELEVANT'] as const) : []),
      ...(candidate.type === 'UserDirective' ? (['INCLUDED_USER_DIRECTIVE_PRIORITY'] as const) : []),
    ];
    if (!selectedIds.has(candidate.revisionId)) {
      decisions.push({
        cognitionId: candidate.cognitionId,
        revisionId: candidate.revisionId,
        outcome: 'EXCLUDED',
        reasonCodes: [isProtectedContextCandidate(candidate) ? 'EXCLUDED_PROTECTED_BUDGET' : 'EXCLUDED_TRUNCATED_BY_BUDGET'],
      });
      continue;
    }
    items.push({
      cognitionId: candidate.cognitionId,
      revisionId: candidate.revisionId,
      type: candidate.type,
      applicabilitySummary: candidate.applicability.summary,
      statement: candidate.statement,
      allowedInfluence: candidate.allowedInfluence,
      temporalSummary: JSON.stringify(candidate.temporalValidity),
      uncertainty: candidate.uncertainty,
      conflictNotice: candidate.conflictNotice,
      provenanceHealth: candidate.provenanceHealth,
      evidenceState: 'PACKAGED',
      evidenceSpans: packagedCandidate.evidenceSpans,
      inclusionCodes,
    });
    includedCandidates.push(packagedCandidate);
    decisions.push({ cognitionId: candidate.cognitionId, revisionId: candidate.revisionId, outcome: 'INCLUDED', reasonCodes: inclusionCodes });
    evidenceList += renderContextLine(candidate);
  }
  return {
    items,
    decisions,
    candidates,
    includedCandidates,
    evidenceList: items.length === 0 ? '' : evidenceList,
    ordinaryChars: lineSelection.selectedOrdinaryChars,
    truncated,
  };
}
