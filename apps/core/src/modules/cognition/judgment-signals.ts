import type { SqliteCognitionJudgmentSignalStore, StoredJudgmentFeedback } from '../../adapters/sqlite/cognition-judgment-signal-store.js';
import type { SourceEvidence } from '../source-evidence/source-evidence.js';
import type { TemporalValidity } from './cognition-domain-contract.js';
import type { JudgmentFeedbackTarget } from './judgment-signal.js';
import { interpretJudgmentFeedback } from './judgment-signal.js';
import type { JudgmentStandards } from './judgment-standards.js';

export interface JudgmentFeedbackFacts extends StoredJudgmentFeedback {
  readonly targetCognitionId: string;
  readonly targetNormativeText: string;
  readonly supersedesReferenceId?: string;
}

/** Cognition owns attribution; SourceEvidence owns every byte of USER speech. */
export class JudgmentSignals {
  constructor(
    private readonly sourceEvidence: SourceEvidence,
    private readonly standards: JudgmentStandards,
    private readonly store: SqliteCognitionJudgmentSignalStore,
  ) {}

  record(input: {
    readonly sourceRevisionId: string;
    readonly userEvidenceSpanId: string;
    readonly presentationTargets: readonly Pick<JudgmentFeedbackTarget, 'revisionId' | 'packId' | 'renderConfirmed'>[];
    readonly replay?: boolean;
  }): JudgmentFeedbackFacts | null {
    const span = this.sourceEvidence.read({ mode: 'EXACT_SPANS', purpose: 'USER_INSPECTION', evidenceSpanIds: [input.userEvidenceSpanId] }).spans[0];
    if (span?.role !== 'USER' || !span.eligibleForCognition || span.sourceRevisionId !== input.sourceRevisionId) return null;
    const prior = this.store.referencesForEvidenceSpan(input.userEvidenceSpanId);
    if (prior.length > 0) {
      if (prior.length !== 1) return null;
      const reference = prior[0]!;
      const standard = this.standards.feedbackTarget(reference.targetRevisionId);
      if (standard === null) return null;
      if (reference.explicitness !== 'DIRECT' || reference.interpretationVersion !== 'p5-exact-cue-v1') {
        return {
          reference,
          signals: this.store.signalsForEvidenceSpan(input.userEvidenceSpanId).filter((signal) => signal.referenceId === reference.referenceId),
          targetCognitionId: standard.cognitionId,
          targetNormativeText: standard.normativeText,
        };
      }
      // Re-entry corrects only this original, proven target; newer standards cannot retarget history.
      const interpretation = interpretJudgmentFeedback(span.quote, [
        {
          revisionId: reference.targetRevisionId,
          statement: standard.normativeText,
          packId: reference.presentationPackId,
          renderConfirmed: false,
        },
      ]) ?? { revisionId: reference.targetRevisionId, packId: null, explicitness: 'DIRECT' as const, kinds: [] };
      return {
        ...this.store.record(input.userEvidenceSpanId, interpretation, Date.now()),
        targetCognitionId: standard.cognitionId,
        targetNormativeText: standard.normativeText,
        supersedesReferenceId: reference.referenceId,
      };
    }
    if (input.replay === true) return null;
    const quoted = this.standards.quotedFeedbackTargets(span.quote).map((target) => ({
      revisionId: target.revisionId,
      statement: target.normativeText,
      packId: null,
      renderConfirmed: false,
    }));
    const presentations = input.presentationTargets.flatMap((candidate) => {
      const standard = this.standards.feedbackTarget(candidate.revisionId);
      return standard === null ? [] : [{ ...candidate, statement: standard.normativeText }];
    });
    const quotedIds = new Set(presentations.map((target) => target.revisionId));
    const interpretation = interpretJudgmentFeedback(span.quote, [...presentations, ...quoted.filter((target) => !quotedIds.has(target.revisionId))]);
    if (interpretation === null) return null;
    const standard = this.standards.feedbackTarget(interpretation.revisionId);
    return standard === null
      ? null
      : {
          ...this.store.record(input.userEvidenceSpanId, interpretation, Date.now()),
          targetCognitionId: standard.cognitionId,
          targetNormativeText: standard.normativeText,
        };
  }

  forEvidenceSpan(userEvidenceSpanId: string): JudgmentFeedbackFacts | null {
    const span = this.sourceEvidence.read({ mode: 'EXACT_SPANS', purpose: 'USER_INSPECTION', evidenceSpanIds: [userEvidenceSpanId] }).spans[0];
    if (span?.role !== 'USER' || !span.eligibleForCognition) return null;
    const references = this.store
      .referencesForEvidenceSpan(userEvidenceSpanId)
      .filter((reference) => this.standards.feedbackTarget(reference.targetRevisionId) !== null);
    if (references.length !== 1) return null;
    const standard = this.standards.feedbackTarget(references[0]!.targetRevisionId);
    if (standard === null) return null;
    return {
      reference: references[0]!,
      signals: this.store.signalsForEvidenceSpan(userEvidenceSpanId).filter((signal) => signal.referenceId === references[0]!.referenceId),
      targetCognitionId: standard.cognitionId,
      targetNormativeText: standard.normativeText,
    };
  }

  /** A later readable affirmation releases the hold; no mutable pause flag exists. */
  presentationHold(targetRevisionId: string): boolean {
    if (!this.standards.isFeedbackTargetReadable(targetRevisionId)) return false;
    for (const signal of this.store.presentationSignals(targetRevisionId)) {
      const span = this.sourceEvidence.read({ mode: 'EXACT_SPANS', purpose: 'USER_INSPECTION', evidenceSpanIds: [signal.evidenceSpanId] }).spans[0];
      if (span?.role === 'USER' && span.eligibleForCognition) return signal.kind === 'REJECTS_STANDARD';
    }
    return false;
  }

  /** Only exact, readable USER affirmation or proven explicit use cited by a proposal enters its review gate. */
  canonicalDirectSignalCount(input: {
    readonly evidenceSpanIds: readonly string[];
    readonly normativeText: string;
    readonly payloadDigest: string;
    readonly temporalValidity: TemporalValidity;
  }): number {
    const affirmedSpanIds: string[] = [];
    for (const evidenceSpanId of new Set(input.evidenceSpanIds)) {
      const span = this.sourceEvidence.read({ mode: 'EXACT_SPANS', purpose: 'USER_INSPECTION', evidenceSpanIds: [evidenceSpanId] }).spans[0];
      if (span?.role !== 'USER' || !span.eligibleForCognition) continue;
      const affirmed = this.store.signalsForEvidenceSpan(evidenceSpanId).some((signal) => {
        if (signal.kind !== 'AFFIRMS_STANDARD' && signal.kind !== 'REPORTS_USEFUL') return false;
        if (signal.explicitness === 'REFERENTIAL' && signal.presentationPackId === null) return false;
        const target = this.standards.feedbackTarget(signal.targetRevisionId);
        if (
          target?.normativeText !== input.normativeText ||
          target.payloadDigest !== input.payloadDigest ||
          JSON.stringify(target.temporalValidity) !== JSON.stringify(input.temporalValidity)
        )
          return false;
        return !this.store.laterChallenges(signal.signalId).some((challenge) => {
          const challengeSpan = this.sourceEvidence.read({ mode: 'EXACT_SPANS', purpose: 'USER_INSPECTION', evidenceSpanIds: [challenge.evidenceSpanId] })
            .spans[0];
          const challengeTarget = this.standards.feedbackTarget(challenge.targetRevisionId);
          return (
            challengeSpan?.role === 'USER' &&
            challengeSpan.eligibleForCognition &&
            challengeTarget !== null &&
            JSON.stringify(challengeTarget.payload.applicability) === JSON.stringify(target.payload.applicability) &&
            JSON.stringify(challengeTarget.temporalValidity) === JSON.stringify(target.temporalValidity)
          );
        });
      });
      if (affirmed) affirmedSpanIds.push(evidenceSpanId);
    }
    if (affirmedSpanIds.length === 0) return 0;
    const provenance = this.sourceEvidence.evidenceProvenance(affirmedSpanIds);
    return new Set(provenance.items.map((item) => item.decisionEpisodeKey)).size;
  }
}
