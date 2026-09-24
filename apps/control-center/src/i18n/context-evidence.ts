export const CONTEXT_EVIDENCE_STRINGS = {
  contextEvidenceHistoricalUnavailable: {
    zh: '此历史 Context 包创建时尚未记录精确证据。',
    en: 'Exact evidence was not recorded for this historical Context pack.',
  },
  contextEvidenceOpenExact: { zh: '打开精确证据 {index}', en: 'Open exact evidence {index}' },
  searchExactEvidenceCount: { zh: '{count} 条精确证据', en: '{count} exact spans' },
} as const;

export const CONTEXT_REASON_LABELS = {
  INCLUDED_APPLICABILITY_MATCH: 'contextReasonIncludedScopeMatch',
  INCLUDED_TEMPORAL_MATCH: 'contextReasonIncludedTemporalMatch',
  INCLUDED_TASK_RELEVANT: 'contextReasonIncludedTaskRelevant',
  INCLUDED_USER_DIRECTIVE_PRIORITY: 'contextReasonIncludedDirectivePriority',
  INCLUDED_JUDGMENT_SUPPORT: 'contextReasonIncludedJudgmentSupport',
  EXCLUDED_APPLICABILITY_MISMATCH: 'contextReasonExcludedScopeMismatch',
  EXCLUDED_NOT_YET_EFFECTIVE: 'contextReasonExcludedNotYetEffective',
  EXCLUDED_TEMPORALLY_EXPIRED: 'contextReasonExcludedTemporallyExpired',
  EXCLUDED_RETRACTED: 'contextReasonExcludedRetracted',
  EXCLUDED_DATA_INELIGIBLE: 'contextReasonExcludedDataIneligible',
  EXCLUDED_SOURCE_DELETED: 'contextReasonExcludedSourceDeleted',
  EXCLUDED_INFLUENCE_NOT_APPLICABLE: 'contextReasonExcludedInfluence',
  EXCLUDED_LOW_RELEVANCE: 'contextReasonExcludedLowRelevance',
  EXCLUDED_TRUNCATED_BY_BUDGET: 'contextReasonExcludedBudget',
  EXCLUDED_PROTECTED_BUDGET: 'contextReasonExcludedBudget',
  EXCLUDED_JUDGMENT_LANE: 'contextReasonExcludedJudgmentLane',
  TYPE_CAP_APPLIED: 'contextReasonTypeCap',
  DUPLICATE_REINFORCED: 'contextReasonDuplicateReinforced',
  SOURCE_ROLE_LIMIT_APPLIED: 'contextReasonSourceRoleLimit',
  QUERY_TRUNCATED: 'contextReasonQueryTruncated',
} as const;
