import type { WorkshopDetailResponse } from '@sapilume/core/control-center/workshop-contract';
import {
  JUDGMENT_ADMISSION_REASON_LABEL_KEYS,
  JUDGMENT_EVIDENCE_ROLE_LABEL_KEYS,
  JUDGMENT_PROJECTION_REASON_LABEL_KEYS,
  translateJudgmentStandard as t,
} from '../../i18n/judgment-standard';

type JudgmentStandardProposal = Extract<WorkshopDetailResponse['artifacts'][number], { readonly kind: 'PROPOSAL' }>;

export function JudgmentStandardProposalAssessment({ artifact, locale }: { artifact: JudgmentStandardProposal; locale: 'en' | 'zh' }) {
  const standard = artifact.judgmentStandard;
  if (standard === null) return null;
  return (
    <section aria-label={locale === 'zh' ? '判断标准提案评估' : 'Judgment standard proposal assessment'}>
      <p>
        {locale === 'zh' ? '准入结论' : 'Admission'}: {t(JUDGMENT_ADMISSION_REASON_LABEL_KEYS[standard.admissionReasonCode], locale)} ·{' '}
        {locale === 'zh' ? '证据' : 'evidence'}{' '}
        {standard.evidenceEligible ? (locale === 'zh' ? '有效' : 'eligible') : locale === 'zh' ? '已失效' : 'invalidated'}
      </p>
      {artifact.projection === null ? null : (
        <p>
          {locale === 'zh' ? '成熟度' : 'Maturity'}:{' '}
          {t(artifact.projection.baseMaturity === 'ESTABLISHED' ? 'judgmentEstablished' : 'judgmentTentative', locale)} ·{' '}
          {t(artifact.projection.eligibility === 'ELIGIBLE' ? 'judgmentEligible' : 'judgmentIneligible', locale)} ·{' '}
          {t(JUDGMENT_PROJECTION_REASON_LABEL_KEYS[artifact.projection.reason], locale)}
          {artifact.projection.contested ? ` · ${locale === 'zh' ? '存在质疑' : 'contested'}` : ''}
          {artifact.projection.reviewDue ? ` · ${locale === 'zh' ? '需要复核' : 'review due'}` : ''}
        </p>
      )}
      <p>
        {locale === 'zh' ? '用户规范依据' : 'Exact USER norm basis'}: {standard.authorEvidenceSpanId ?? (locale === 'zh' ? '缺失' : 'missing')} ·{' '}
        {locale === 'zh' ? '独立决策片段' : 'independent episodes'} {standard.decisionEpisodeCount}/3 · {locale === 'zh' ? '来源组' : 'provenance groups'}{' '}
        {standard.provenanceGroupCount}/2
      </p>
      <p>
        {locale === 'zh' ? '适用范围' : 'Applicability'}: {standard.payload.applicability.summary}
      </p>
      <ul>
        {standard.payload.evidenceRequirements.map((requirement, index) => (
          <li key={`${requirement.role}:${index}`}>
            {t(JUDGMENT_EVIDENCE_ROLE_LABEL_KEYS[requirement.role], locale)} · {requirement.description} ·{' '}
            {locale === 'zh' ? '至少独立来源组' : 'minimum independent groups'} {requirement.minIndependentGroups}
          </li>
        ))}
      </ul>
      {standard.payload.recommendedObservation === null ? null : (
        <p>
          {locale === 'zh' ? '待补观察' : 'Missing observation'}: {standard.payload.recommendedObservation}
        </p>
      )}
    </section>
  );
}
