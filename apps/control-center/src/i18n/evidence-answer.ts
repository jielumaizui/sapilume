export const EVIDENCE_ANSWER_STRINGS = {
  settingsInterpretationGrantRequired: {
    zh: '远程认知解释尚未授权：',
    en: 'Remote cognition interpretation is not authorized:',
  },
  settingsInterpretationGrantAction: {
    zh: '授权认知解释',
    en: 'Grant interpretation',
  },
  settingsEvidenceAnswerGrantRequired: {
    zh: '带精确证据的远程回答尚未授权；未授权时只显示本地证据列表：',
    en: 'Remote evidence-grounded answers are not authorized; the local evidence list remains available:',
  },
  settingsEvidenceAnswerGrantAction: {
    zh: '授权证据回答',
    en: 'Grant evidence answers',
  },
  settingsConsolidationGrantRequired: {
    zh: '远程认知合并尚未授权：',
    en: 'Remote cognition consolidation is not authorized:',
  },
  settingsConsolidationGrantAction: {
    zh: '授权认知合并',
    en: 'Grant consolidation',
  },
  settingsJudgmentExtractionGrantRequired: {
    zh: '远程判断标准提取尚未授权：',
    en: 'Remote judgment-standard extraction is not authorized:',
  },
  settingsJudgmentExtractionGrantAction: {
    zh: '授权判断标准提取',
    en: 'Grant judgment-standard extraction',
  },
  settingsJudgmentReviewGrantRequired: {
    zh: '远程判断复盘尚未授权：',
    en: 'Remote judgment review is not authorized:',
  },
  settingsJudgmentReviewGrantAction: {
    zh: '授权判断复盘',
    en: 'Grant judgment review',
  },
  settingsExternalEvidenceRelevanceGrantRequired: {
    zh: '远程网页证据关联判断尚未授权：',
    en: 'Remote Web evidence relevance assessment is not authorized:',
  },
  settingsExternalEvidenceRelevanceGrantAction: {
    zh: '授权网页证据关联判断',
    en: 'Grant Web evidence relevance assessment',
  },
  settingsEvidenceAnswerQualificationTitle: {
    zh: '证据回答资格',
    en: 'Evidence answer qualification',
  },
  settingsEvidenceAnswerQualificationUnqualified: {
    zh: '未通过当前检索组合的合成证据基准；回答保持为证据列表。',
    en: 'The current retrieval combinations have not passed the synthetic evidence benchmark; answers remain evidence lists.',
  },
  settingsEvidenceAnswerQualificationExpired: {
    zh: '可变模型别名的资格已过期；回答已自动退回证据列表。',
    en: 'The mutable model alias qualification expired; answers have fallen back to evidence lists.',
  },
  settingsEvidenceAnswerQualificationPassed: {
    zh: '已通过 {qualified}/{total} 个当前检索组合。',
    en: 'Qualified for {qualified}/{total} current retrieval combinations.',
  },
  settingsEvidenceAnswerQualificationExpires: {
    zh: '有效至 {time}。',
    en: 'Valid until {time}.',
  },
  settingsEvidenceAnswerQualificationImmutable: {
    zh: '验证不可变模型修订',
    en: 'Qualify immutable revision',
  },
  settingsEvidenceAnswerQualificationMutable: {
    zh: '验证可变别名（24 小时）',
    en: 'Qualify mutable alias (24h)',
  },
  settingsEvidenceAnswerQualificationSaved: {
    zh: '当前证据回答组合已通过资格验证。',
    en: 'Current evidence-answer combinations are qualified.',
  },
  searchEvidenceAnswerTitle: { zh: '证据回答', en: 'Evidence answer' },
  searchResultsLabel: { zh: '全局搜索结果', en: 'Global search results' },
  searchEvidenceAnswerAbstained: {
    zh: '现有证据不足以形成回答；以下保留精确证据结果。',
    en: 'The available evidence is insufficient for an answer; exact evidence results remain below.',
  },
  searchEvidenceAnswerListOnly: {
    zh: '当前仅显示本地证据结果。',
    en: 'Showing local evidence results only.',
  },
  searchEvidenceAnswerNoEvidence: { zh: '没有可用的精确证据。', en: 'No exact evidence is available.' },
  searchEvidenceAnswerQuestionUnavailable: { zh: '查询为空或不可用。', en: 'The query is empty or unavailable.' },
  searchEvidenceAnswerSynthesisNotRequested: { zh: '当前查询只需检索材料。', en: 'This query only requests matching material.' },
  searchEvidenceAnswerProfileUnavailable: { zh: '当前回答模型不可用。', en: 'The answer model is unavailable.' },
  searchEvidenceAnswerPermissionRequired: {
    zh: '远程证据回答尚未授权。',
    en: 'Remote evidence answers are not authorized.',
  },
  searchEvidenceAnswerQualificationRequired: {
    zh: '当前检索组合尚未通过资格验证。',
    en: 'The current retrieval mode is not qualified.',
  },
  searchEvidenceAnswerQualificationExpired: {
    zh: '可变模型别名的资格已过期。',
    en: 'The mutable model qualification expired.',
  },
  searchEvidenceAnswerOwnerStale: {
    zh: '证据或授权在最终校验前发生变化。',
    en: 'Evidence or authorization changed before final validation.',
  },
  searchEvidenceAnswerOutputBudget: {
    zh: '输出预算不足以安全呈现回答。',
    en: 'The output budget cannot safely render the answer.',
  },
  searchEvidenceAnswerModelFailure: { zh: '远程回答阶段失败。', en: 'The remote answer stage failed.' },
  searchEvidenceAnswerCitation: {
    zh: '打开证据 {index}',
    en: 'Open evidence {index}',
  },
} as const;
