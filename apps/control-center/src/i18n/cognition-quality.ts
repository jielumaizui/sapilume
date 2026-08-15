export const COGNITION_QUALITY_STRINGS = {
  qualityFindingsTitle: { zh: '质量发现', en: 'Quality findings' },
  qualityFindingsLabel: { zh: '质量发现时间线', en: 'Quality finding timeline' },
  qualityStatusOpen: { zh: '待处理', en: 'Open' },
  qualityStatusResolved: { zh: '已解决', en: 'Resolved' },
  qualityPreviousPage: { zh: '上一页', en: 'Previous page' },
  qualityNextPage: { zh: '下一页', en: 'Next page' },
} as const;

export const QUALITY_FINDING_LABELS = {
  COVERAGE_GAP: { zh: '覆盖缺口', en: 'Coverage gap' },
  STALE_OPEN_TAIL: { zh: '长期未闭合的对话尾部', en: 'Stale open conversation tail' },
  UNRESOLVED_CONFLICT: { zh: '尚未解决的认知冲突', en: 'Unresolved cognition conflict' },
  SOURCE_REVISION_DRIFT: { zh: '来源版本已经变化', en: 'Source revision changed' },
  EVIDENCE_DEGRADATION: { zh: '证据可读性下降', en: 'Evidence readability degraded' },
  TEMPORAL_REVIEW: { zh: '认知已到复核时间', en: 'Cognition is due for review' },
  CONSOLIDATION_FAILURE: { zh: '认知整合未完成', en: 'Cognition consolidation did not complete' },
} as const;

export const QUALITY_OBJECT_LABELS = {
  COVERAGE_SEGMENT: { zh: '覆盖片段', en: 'Coverage segment' },
  RELATION: { zh: '认知关系', en: 'Cognition relation' },
  COGNITION_REVISION: { zh: '认知修订', en: 'Cognition revision' },
  COGNITION_OPERATION: { zh: '认知操作', en: 'Cognition operation' },
} as const;

export const COGNITION_FRESHNESS_LABELS = {
  FRESH: { zh: '当前', en: 'Fresh' },
  REVIEW_SCHEDULED: { zh: '已安排复核', en: 'Review scheduled' },
  NEEDS_ATTENTION: { zh: '需要处理', en: 'Needs attention' },
  EXPIRED: { zh: '已到复核时间', en: 'Review due' },
} as const;
