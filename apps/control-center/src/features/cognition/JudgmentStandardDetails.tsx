import type { JudgmentStandardViewResponse } from '@sapilume/core/control-center/judgment-contract';
import inspector from '../../components/inspector-content.module.css';
import type { Locale } from '../../i18n';
import { ExternalEvidenceRequestPanel } from './ExternalEvidenceRequestPanel';
import {
  JUDGMENT_EVIDENCE_ROLE_LABEL_KEYS,
  JUDGMENT_MOVE_LABEL_KEYS,
  JUDGMENT_PROJECTION_REASON_LABEL_KEYS,
  JUDGMENT_SOURCE_KIND_LABEL_KEYS,
  translateJudgmentStandard as t,
} from '../../i18n/judgment-standard';
const APPLICABILITY_LABELS = {
  activities: 'judgmentActivities',
  objects: 'judgmentObjects',
  toolsTechnologies: 'judgmentTools',
  environments: 'judgmentEnvironments',
  audiences: 'judgmentAudiences',
} as const;
const GAP_STATE_LABELS = {
  OPEN: 'judgmentGapOpen',
  PARTIALLY_ADDRESSED: 'judgmentGapPartiallyAddressed',
  ADDRESSED: 'judgmentGapAddressed',
  CLOSED_UNRESOLVED: 'judgmentGapClosedUnresolved',
  INVALIDATED: 'judgmentGapInvalidated',
} as const;
export function JudgmentStandardDetails({ standard, locale }: { readonly standard: JudgmentStandardViewResponse; readonly locale: Locale }) {
  const maturity = standard.projection.baseMaturity === 'ESTABLISHED' ? 'judgmentEstablished' : 'judgmentTentative';
  return (
    <section className={inspector.stack} aria-labelledby="judgment-standard-structure">
      <h3 id="judgment-standard-structure">{t('judgmentStructure', locale)}</h3>
      <dl className={inspector.factList}>
        <div>
          <dt>{t('judgmentMaturity', locale)}</dt>
          <dd>{t(maturity, locale)}</dd>
        </div>
        <div>
          <dt>{t('judgmentEligibility', locale)}</dt>
          <dd>{t(standard.projection.eligibility === 'ELIGIBLE' ? 'judgmentEligible' : 'judgmentIneligible', locale)}</dd>
        </div>
        <div>
          <dt>{t('judgmentMaturityBasis', locale)}</dt>
          <dd>{t(JUDGMENT_PROJECTION_REASON_LABEL_KEYS[standard.projection.reason], locale)}</dd>
        </div>
        {standard.projection.contested ? (
          <div>
            <dt>{t('judgmentContested', locale)}</dt>
            <dd>{t('judgmentContested', locale)}</dd>
          </div>
        ) : null}
        {standard.projection.reviewDue ? (
          <div>
            <dt>{t('judgmentReviewDue', locale)}</dt>
            <dd>{t('judgmentReviewDue', locale)}</dd>
          </div>
        ) : null}
        <div>
          <dt>{t('judgmentExactBasis', locale)}</dt>
          <dd>{standard.normativeText}</dd>
        </div>
        <div>
          <dt>{t('judgmentDomain', locale)}</dt>
          <dd>{standard.payload.trigger.decisionDomain}</dd>
        </div>
        <div>
          <dt>{t('judgmentSituation', locale)}</dt>
          <dd>{standard.payload.trigger.situationSummary}</dd>
        </div>
      </dl>
      <div>
        <strong>{t('judgmentRequiredCues', locale)}</strong>
        <ul>
          {standard.payload.trigger.requiredCues.map((cue) => (
            <li key={cue}>{cue}</li>
          ))}
        </ul>
      </div>
      <div>
        <strong>{t('judgmentEvidenceGaps', locale)}</strong>
        {standard.gaps.length === 0 ? (
          <p>{t('judgmentNoEvidenceGaps', locale)}</p>
        ) : (
          <ol>
            {standard.gaps.map((gap) => (
              <li key={gap.gapId}>
                {t(GAP_STATE_LABELS[gap.state], locale)} · {gap.requirement.description} · {t('judgmentIndependentGroups', locale)}:{' '}
                {gap.requirement.minIndependentGroups}
              </li>
            ))}
          </ol>
        )}
      </div>
      <div>
        <strong>{t('judgmentExcludedCues', locale)}</strong>
        {standard.payload.trigger.excludedCues.length === 0 ? (
          <p>{t('judgmentNoExcludedCues', locale)}</p>
        ) : (
          <ul>
            {standard.payload.trigger.excludedCues.map((cue) => (
              <li key={cue}>{cue}</li>
            ))}
          </ul>
        )}
      </div>
      <div>
        <strong>{t('judgmentMoves', locale)}</strong>
        <ol>
          {standard.payload.judgmentMoves.map((move, index) => (
            <li key={`${move.kind}:${index}`}>
              {t(JUDGMENT_MOVE_LABEL_KEYS[move.kind], locale)} · {t(move.materiality === 'REQUIRED' ? 'judgmentRequired' : 'judgmentOptional', locale)} —{' '}
              {move.prompt}
            </li>
          ))}
        </ol>
      </div>
      <div>
        <strong>{t('judgmentEvidenceRequirements', locale)}</strong>
        <ol>
          {standard.payload.evidenceRequirements.map((requirement, index) => (
            <li key={`${requirement.role}:${index}`}>
              <p>
                {t(JUDGMENT_EVIDENCE_ROLE_LABEL_KEYS[requirement.role], locale)} — {requirement.description}
              </p>
              <p>
                {t('judgmentRequiredSources', locale)}:{' '}
                {requirement.acceptableSourceKindIds.map((kind) => t(JUDGMENT_SOURCE_KIND_LABEL_KEYS[kind], locale)).join(', ')} ·{' '}
                {t('judgmentIndependentGroups', locale)}: {requirement.minIndependentGroups}
                {requirement.requiresObjectiveObservation ? ` · ${t('judgmentObjectiveObservation', locale)}` : ''}
              </p>
            </li>
          ))}
        </ol>
        <p>{t('judgmentEvidenceUnsettled', locale)}</p>
      </div>
      <div>
        <strong>{t('judgmentApplicabilityDetails', locale)}</strong>
        <p>{standard.payload.applicability.summary}</p>
        <dl className={inspector.factList}>
          {(Object.keys(APPLICABILITY_LABELS) as Array<keyof typeof APPLICABILITY_LABELS>).map((dimension) => (
            <div key={dimension}>
              <dt>{t(APPLICABILITY_LABELS[dimension], locale)}</dt>
              <dd>{standard.payload.applicability[dimension].join(', ') || '—'}</dd>
            </div>
          ))}
          <div>
            <dt>{t('judgmentObservation', locale)}</dt>
            <dd>{standard.payload.recommendedObservation ?? t('judgmentNoObservation', locale)}</dd>
          </div>
        </dl>
      </div>
      <dl className={inspector.factList}>
        <div>
          <dt>{t('judgmentSourceRevision', locale)}</dt>
          <dd>
            <code>{standard.sourceRevisionId}</code>
          </dd>
        </div>
        <div>
          <dt>{t('judgmentEvidenceSpan', locale)}</dt>
          <dd>
            <code>{standard.evidenceSpanId}</code>
          </dd>
        </div>
      </dl>
      {standard.projection.eligibility === 'ELIGIBLE' ? <ExternalEvidenceRequestPanel key={standard.revisionId} standard={standard} locale={locale} /> : null}
    </section>
  );
}
