import type { GlobalSearchResponse } from '@sapilume/core/control-center/discovery-contract';
import type { Locale } from '@sapilume/core/user-control-contract';
import { translate as t, type StringKey } from '../i18n';
import styles from './app-shell.module.css';

interface EvidenceTarget {
  readonly sourceId: string;
  readonly evidenceSpanId: string;
}

type EvidenceListReason = Extract<GlobalSearchResponse['evidenceAnswer'], { kind: 'EVIDENCE_LIST_ONLY' }>['reasonCode'];

const EVIDENCE_LIST_REASON_KEYS = {
  NO_EVIDENCE: 'searchEvidenceAnswerNoEvidence',
  QUESTION_UNAVAILABLE: 'searchEvidenceAnswerQuestionUnavailable',
  SYNTHESIS_NOT_REQUESTED: 'searchEvidenceAnswerSynthesisNotRequested',
  PROFILE_UNAVAILABLE: 'searchEvidenceAnswerProfileUnavailable',
  PERMISSION_REQUIRED: 'searchEvidenceAnswerPermissionRequired',
  QUALIFICATION_REQUIRED: 'searchEvidenceAnswerQualificationRequired',
  QUALIFICATION_EXPIRED: 'searchEvidenceAnswerQualificationExpired',
  OWNER_STALE: 'searchEvidenceAnswerOwnerStale',
  OUTPUT_BUDGET: 'searchEvidenceAnswerOutputBudget',
  MODEL_FAILURE: 'searchEvidenceAnswerModelFailure',
} as const satisfies Record<EvidenceListReason, StringKey>;

export function EvidenceAnswerResults({
  response,
  locale,
  onOpenEvidence,
}: {
  readonly response: GlobalSearchResponse;
  readonly locale: Locale;
  readonly onOpenEvidence: (target: EvidenceTarget) => void;
}) {
  const answer = response.evidenceAnswer;
  const targets = new Map(
    response.groups.cognitions.flatMap((result) =>
      result.evidenceSpans.map(
        (span) =>
          [
            span.evidenceSpanId,
            {
              sourceId: span.sourceId,
              evidenceSpanId: span.evidenceSpanId,
            },
          ] as const,
      ),
    ),
  );

  return (
    <section className={styles.evidenceAnswer} aria-label={t('searchEvidenceAnswerTitle', locale)}>
      <p>{t('searchEvidenceAnswerTitle', locale)}</p>
      {answer.kind === 'ANSWER' ? (
        answer.claims.map((claim, claimIndex) => (
          <article key={`${claimIndex}:${claim.text}`}>
            <strong>{claim.text}</strong>
            <span>
              {claim.evidenceSpanIds.map((evidenceSpanId, citationIndex) => {
                const target = targets.get(evidenceSpanId)!;
                return (
                  <button type="button" key={evidenceSpanId} onClick={() => onOpenEvidence(target)}>
                    {t('searchEvidenceAnswerCitation', locale).replace('{index}', String(citationIndex + 1))}
                  </button>
                );
              })}
            </span>
          </article>
        ))
      ) : answer.kind === 'ABSTAIN' ? (
        <p role="status">{t('searchEvidenceAnswerAbstained', locale)}</p>
      ) : (
        <p role="status">
          {t('searchEvidenceAnswerListOnly', locale)} {t(EVIDENCE_LIST_REASON_KEYS[answer.reasonCode], locale)}
        </p>
      )}
    </section>
  );
}
