export const CONTEXT_LIST_HEADER = 'Sapilume cognition:\n';
export const CONTEXT_LIMIT_NOTICE = '\nLIMITED: omitted constraints/evidence; do not assume full coverage.\n';
export const CONTEXT_POLICY_SELECTION_VERSION = 'protected-optional-v2';

export interface ContextSelectionLine {
  readonly revisionId: string;
  readonly lineChars: number;
  readonly protected: boolean;
}

export interface ContextLineSelection {
  readonly selectedRevisionIds: readonly string[];
  readonly excludedProtectedRevisionIds: readonly string[];
  readonly excludedOrdinaryRevisionIds: readonly string[];
  readonly fullOrdinaryChars: number;
  readonly selectedOrdinaryChars: number;
}

export interface ContextSamePoolCandidate extends ContextSelectionLine {
  readonly selected: boolean;
}

export type ContextSamePoolComparison =
  | { readonly state: 'INPUT_UNAVAILABLE' | 'HARD_FAILURE'; readonly reason: string }
  | {
      readonly state: 'READY';
      readonly baselineRevisionIds: readonly string[];
      readonly candidateRevisionIds: readonly string[];
      readonly droppedIrrelevantCount: number;
      readonly baselineOrdinaryChars: number;
      readonly candidateOrdinaryChars: number;
    };

/** Reuses the live selector; a frozen frame cannot claim an improvement if its
 * 100% arm no longer reproduces the actual Pack or a known required item is lost. */
export function compareContextSamePool(input: {
  readonly candidates: readonly ContextSamePoolCandidate[];
  readonly maxItems: number;
  readonly maxChars: number;
  readonly neededRevisionIds: readonly string[];
  readonly irrelevantRevisionIds: readonly string[];
  readonly baselineOptionalBudgetPercent?: 100 | 75 | 50;
  readonly optionalBudgetPercent: 75 | 50;
}): ContextSamePoolComparison {
  const baseline = selectContextLines({ ...input, optionalBudgetPercent: input.baselineOptionalBudgetPercent ?? 100 });
  const candidate = selectContextLines(input);
  const actual = input.candidates.filter((item) => item.selected).map((item) => item.revisionId);
  if (JSON.stringify(actual) !== JSON.stringify(baseline.selectedRevisionIds)) {
    return { state: 'INPUT_UNAVAILABLE', reason: 'BASELINE_FRAME_MISMATCH' };
  }
  const baselineProtected = input.candidates
    .filter((item) => item.protected && baseline.selectedRevisionIds.includes(item.revisionId))
    .map((item) => item.revisionId);
  const candidateProtected = input.candidates
    .filter((item) => item.protected && candidate.selectedRevisionIds.includes(item.revisionId))
    .map((item) => item.revisionId);
  if (JSON.stringify(baselineProtected) !== JSON.stringify(candidateProtected)) {
    return { state: 'HARD_FAILURE', reason: 'PROTECTED_ITEM_LOST' };
  }
  if (input.neededRevisionIds.some((revisionId) => !candidate.selectedRevisionIds.includes(revisionId))) {
    return { state: 'HARD_FAILURE', reason: 'NEEDED_ITEM_LOST' };
  }
  return {
    state: 'READY',
    baselineRevisionIds: baseline.selectedRevisionIds,
    candidateRevisionIds: candidate.selectedRevisionIds,
    droppedIrrelevantCount: input.irrelevantRevisionIds.filter(
      (revisionId) => baseline.selectedRevisionIds.includes(revisionId) && !candidate.selectedRevisionIds.includes(revisionId),
    ).length,
    baselineOrdinaryChars: baseline.selectedOrdinaryChars,
    candidateOrdinaryChars: candidate.selectedOrdinaryChars,
  };
}

export function isProtectedContextCandidate(candidate: { readonly type: string; readonly conflictNotice: string | null }): boolean {
  return candidate.type === 'UserDirective' || candidate.type === 'UserDecision' || candidate.type === 'UserPreference' || candidate.conflictNotice !== null;
}

/** Complete rendered UTF-8 lines share one budget in live delivery and frozen evaluation. */
export function selectContextLines(input: {
  readonly candidates: readonly ContextSelectionLine[];
  readonly maxItems: number;
  readonly maxChars: number;
  readonly optionalBudgetPercent: 100 | 75 | 50;
}): ContextLineSelection {
  const protectedLines = input.candidates.filter((candidate) => candidate.protected);
  const ordinaryLines = input.candidates.filter((candidate) => !candidate.protected);
  const selectedProtected: string[] = [];
  const excludedProtected: string[] = [];
  const needsNotice =
    input.candidates.length > input.maxItems ||
    input.candidates.reduce((sum, candidate) => sum + candidate.lineChars, CONTEXT_LIST_HEADER.length) > input.maxChars ||
    (input.optionalBudgetPercent < 100 && ordinaryLines.length > 0);
  let availableChars = input.maxChars - CONTEXT_LIST_HEADER.length - (needsNotice ? CONTEXT_LIMIT_NOTICE.length : 0);
  for (const candidate of protectedLines) {
    if (selectedProtected.length >= input.maxItems || candidate.lineChars > availableChars) {
      excludedProtected.push(candidate.revisionId);
      continue;
    }
    selectedProtected.push(candidate.revisionId);
    availableChars -= candidate.lineChars;
  }

  const fullOrdinary: ContextSelectionLine[] = [];
  const excludedOrdinary: string[] = [];
  for (const candidate of ordinaryLines) {
    if (excludedProtected.length > 0 || selectedProtected.length + fullOrdinary.length >= input.maxItems || candidate.lineChars > availableChars) {
      excludedOrdinary.push(candidate.revisionId);
      continue;
    }
    fullOrdinary.push(candidate);
    availableChars -= candidate.lineChars;
  }
  const fullOrdinaryChars = fullOrdinary.reduce((sum, candidate) => sum + candidate.lineChars, 0);
  const optionalCap = Math.floor((fullOrdinaryChars * input.optionalBudgetPercent) / 100);
  const selectedOrdinary: string[] = [];
  let selectedOrdinaryChars = 0;
  for (const [index, candidate] of fullOrdinary.entries()) {
    if (selectedOrdinaryChars + candidate.lineChars > optionalCap) {
      excludedOrdinary.push(...fullOrdinary.slice(index).map((remaining) => remaining.revisionId));
      break;
    }
    selectedOrdinary.push(candidate.revisionId);
    selectedOrdinaryChars += candidate.lineChars;
  }
  return {
    selectedRevisionIds: [...selectedProtected, ...selectedOrdinary],
    excludedProtectedRevisionIds: excludedProtected,
    excludedOrdinaryRevisionIds: excludedOrdinary,
    fullOrdinaryChars,
    selectedOrdinaryChars,
  };
}
