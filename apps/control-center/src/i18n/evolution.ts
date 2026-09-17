import type { Locale } from '@sapilume/core/user-control-contract';
import type { EvolutionEvaluationDetailResponse } from '@sapilume/core/control-center/evolution-contract';

const messages = {
  dataUseTitle: { zh: '改进分析', en: 'Improvement analysis' },
  dataUseDescription: {
    zh: '只允许在明确选择的改进计划、来源和 Agent 范围内本机分析已有事实；不授权远程模型调用。',
    en: 'Allows local analysis of existing facts only for the chosen improvement programme, Sources, and Agents. It does not authorize remote model calls.',
  },
  dataUseHint: {
    zh: '在改进页选择计划及来源、Agent 范围；此处只显示授权状态和撤销入口。',
    en: 'Choose the programme and Source and Agent ranges in Improvements. This panel shows grants and lets you revoke them.',
  },
  description: { zh: '只有完成独立评价并经你批准的策略才会进入新的 Run。', en: 'Only an independently evaluated policy that you approve can enter new Runs.' },
  views: { zh: '改进页视图', en: 'Improvement views' },
  viewDiscovery: { zh: '发现', en: 'Findings' },
  viewEvaluations: { zh: '候选与评价', en: 'Candidates and evaluations' },
  viewActive: { zh: '正在使用', en: 'In use' },
  viewHistory: { zh: '历史', en: 'History' },
  programme: { zh: '改进计划', en: 'Improvement programme' },
  disabled: { zh: '已关闭', en: 'Off' },
  enabled: { zh: '已启用', en: 'On' },
  enable: { zh: '启用本机分析', en: 'Enable local analysis' },
  stop: { zh: '停止改进计划', en: 'Stop improvements' },
  remoteBudget: { zh: '每日远程尝试上限', en: 'Daily remote attempt limit' },
  saveBudget: { zh: '保存上限', en: 'Save limit' },
  nudgeLimit: { zh: '主动改进提示上限', en: 'Improvement prompt limit' },
  nudgeOff: { zh: '关闭主动提示', en: 'No proactive prompts' },
  nudgeNormal: { zh: '最多每 7 天一次', en: 'At most once every 7 days' },
  nudgeQuiet: { zh: '最多每 14 天一次', en: 'At most once every 14 days' },
  saveNudgeLimit: { zh: '保存提示上限', en: 'Save prompt limit' },
  loading: { zh: '正在读取改进状态…', en: 'Loading improvement status…' },
  localOnly: {
    zh: '改进分析先使用本机事实；完整 Context 对照仅在单独授权和预算内调用远程模型。',
    en: 'Local facts come first. Full Context comparison uses remote models only with separate permission and budget.',
  },
  analysisPaused: { zh: '改进分析已暂停，请检查失败原因：', en: 'Improvement analysis paused. Check the failure reason:' },
  capacityReached: {
    zh: '改进记录已达容量上限，暂时无法创建新的评价或批准。',
    en: 'Improvement records reached capacity. New evaluations or approvals are paused.',
  },
  grantTitle: { zh: '授权事实范围', en: 'Authorize fact scope' },
  grantAgent: { zh: 'Agent', en: 'Agent' },
  grantSource: { zh: '仅一个来源', en: 'One Source' },
  grantAllSources: { zh: '本计划中该 Agent 可用的所有来源', en: 'All eligible Sources for this Agent in this programme' },
  grantSourceId: { zh: '来源 ID', en: 'Source ID' },
  grantAction: { zh: '授予本机改进分析权限', en: 'Grant local improvement analysis' },
  grantExplanation: {
    zh: '这项授权只用于本机分析；远程模型仍需单独授权。',
    en: 'This grant covers local analysis only. Remote models require separate permission.',
  },
  evaluations: { zh: '发现与评价', en: 'Findings and evaluations' },
  createEvaluation: { zh: '用已有反馈开始新评价', en: 'Evaluate existing feedback' },
  createGuidanceEvaluation: { zh: '用明确纠正评价认知指导', en: 'Evaluate cognition guidance from corrections' },
  correctionUseForEvolution: {
    zh: '将这条更正用于本次改进分析，并仅对这条更正授予改进分析用途',
    en: 'Use this correction for improvement analysis and grant that use only for this correction',
  },
  modelProposalGrantRequired: {
    zh: '改进建议生成单独使用远程 LLM，需明确授权。',
    en: 'Generating improvement proposals with a remote LLM requires a separate grant.',
  },
  modelProposalGrantAction: { zh: '授权建议生成', en: 'Grant proposal generation' },
  createRetryEvaluation: { zh: '用真实失败记录评价重试上限', en: 'Evaluate retry budget from actual failures' },
  routeBackup: { zh: '已验证的备用 LLM', en: 'Verified backup LLM' },
  createRouteEvaluation: { zh: '比较并评价模型路线', en: 'Compare and evaluate model route' },
  reverifyApprovedRoute: { zh: '合成测试原批准模型', en: 'Synthetic test for the previously approved model' },
  requalifyRoute: { zh: '用新事实重新评价原模型路线', en: 'Reevaluate the previous model route with new evidence' },
  routeProfile: { zh: '候选模型', en: 'Candidate model' },
  consumerInterpretation: { zh: '认知解释', en: 'Cognition interpretation' },
  consumerConsolidation: { zh: '认知整合', en: 'Cognition consolidation' },
  consumerQa: { zh: '证据问答', en: 'Evidence answer' },
  createRenewal: { zh: '用新反馈续评当前策略', en: 'Renew active policy with new feedback' },
  controlledSource: { zh: '选择已有对话来源', en: 'Choose an existing conversation Source' },
  controlledInputExplanation: {
    zh: '选择一条用户消息，用该消息和其已保存的工作目录建立新对照。它不会继承旧 Context 的判断；需要该来源的改进分析授权。',
    en:
      'Choose a user message to compare with its saved working directory. This creates a new comparison without old Context judgments ' +
      'and requires improvement analysis permission for the Source.',
  },
  controlledInputAction: { zh: '用这条消息建立新对照', en: 'Compare using this message' },
  controlledNoSources: { zh: '尚无已有对话来源。', en: 'No conversation Sources are available.' },
  controlledNoUserSpans: { zh: '这个来源暂无可选择的用户消息。', en: 'This Source has no selectable user messages.' },
  noEvaluations: { zh: '尚无可评价的真实反馈。', en: 'No eligible real feedback has been evaluated yet.' },
  candidateNudge: { zh: '有一项基于已授权事实的改进待你查看。', en: 'An improvement based on authorized facts is ready to review.' },
  useNudgeFeedback: { zh: '并用于本次改进分析', en: 'Use for this improvement programme' },
  nudgeUseful: { zh: '这个提示有用', en: 'Helpful' },
  nudgeTooFrequent: { zh: '提示太频繁', en: 'Too frequent' },
  nudgeMissedNeeded: { zh: '我错过了需要的提示', en: 'I missed a prompt I needed' },
  nudgeQuietBetter: { zh: '我明确认为每 14 天的频率更合适', en: 'I explicitly prefer at most every 14 days' },
  nudgeNormalBetter: { zh: '我明确认为每 7 天的频率更合适', en: 'I explicitly prefer at most every 7 days' },
  nudgeBothBad: { zh: '两种频率都不合适', en: 'Neither frequency suits me' },
  nudgeUnknown: { zh: '目前无法判断', en: 'I cannot judge yet' },
  createNudgeEvaluation: { zh: '用真实提示反馈评价展示频率', en: 'Evaluate prompt frequency from actual feedback' },
  nudgeEvaluation: { zh: '提示频率评价', en: 'Prompt frequency evaluation' },
  nudgeSmallSample: {
    zh: '仅 3 次不同日期的真实提示：2 次训练、1 次独立验证。频率差异风险较低，但样本很小；需你明确批准。',
    en:
      'Only 3 real prompts on different dates: 2 training and 1 independent validation. ' +
      'The frequency change is low risk, but this is a small sample and needs your approval.',
  },
  calibrationCounts: { zh: '独立验证胜/平/负/两者皆差/未知', en: 'Independent win/tie/loss/both bad/unknown' },
  sampleDenominator: {
    zh: '训练 {training} 条；独立验证 {verification} 条，其中 {unknown} 条输出不可用。',
    en: '{training} training units; {verification} independent verification units, with {unknown} unavailable outputs.',
  },
  validUntil: { zh: '评价有效期至', en: 'Evaluation valid until' },
  costBasis: {
    zh: '评价自身远程尝试 {attempts} 次；已知输入/输出 token {input}/{output}，用量未知 {unknown} 次。实际费用由服务商决定。',
    en:
      '{attempts} evaluation-owned remote attempts; known input/output tokens {input}/{output}, ' +
      'unknown usage for {unknown} attempts. Actual charges depend on the provider.',
  },
  previousEvaluation: { zh: '比较基线候选', en: 'Comparison baseline candidate' },
  policyDiff: { zh: '完整策略差异（原 → 候选）', en: 'Full policy difference (baseline → candidate)' },
  diffContext: { zh: 'Context 路线 / 权重 / 可选预算', en: 'Context route / weight / optional budget' },
  diffGuidance: { zh: '认知指导全文', en: 'Full cognition guidance' },
  diffRetry: { zh: '失败重试上限', en: 'Failure retry limit' },
  diffLlm: { zh: 'Sapilume LLM 路线', en: 'Sapilume LLM route' },
  diffNudge: { zh: '改进提示频率', en: 'Improvement prompt frequency' },
  calibrationUnavailable: { zh: '未冻结数值预测，无法计算预测误差', en: 'No frozen numeric prediction; prediction error unavailable' },
  brier: { zh: 'Brier', en: 'Brier' },
  calibrationBias: { zh: '预测胜率减实际胜率', en: 'Predicted minus observed win rate' },
  reliabilityInsufficient: {
    zh: '跨评价不重复的独立判断不足 20 条，暂不展示校准图',
    en: 'Fewer than 20 unique independent judgments across evaluations; no reliability chart yet',
  },
  reliabilityPredicted: { zh: '预测', en: 'Predicted' },
  reliabilityObserved: { zh: '实际', en: 'Observed' },
  more: { zh: '查看更多', en: 'Load more' },
  previous: { zh: '上一页', en: 'Previous page' },
  summaryCounts: {
    zh: '共 {total} 次评价；{pending} 次进行中，{judgment} 次等待判断，{passed} 次通过。',
    en: '{total} evaluations; {pending} in progress, {judgment} awaiting judgment, {passed} passed.',
  },
  nextJudge: { zh: '下一步：打开候选与评价，完成你的独立判断。', en: 'Next: open Candidates and evaluations to make your independent judgment.' },
  nextWait: { zh: '下一步：等待当前评价完成，或稍后刷新。', en: 'Next: wait for the current evaluation, or refresh later.' },
  nextReview: { zh: '下一步：复核已通过的候选，再决定是否批准。', en: 'Next: review a passed candidate before deciding whether to approve it.' },
  nextDiscover: { zh: '下一步：选择已授权的真实反馈开始评价。', en: 'Next: evaluate eligible real feedback.' },
  details: { zh: '查看评价', en: 'View evaluation' },
  blindTitle: { zh: '独立盲评', en: 'Independent blind judgment' },
  renewalTitle: { zh: '续评可接受性', en: 'Continuation acceptability' },
  retryTitle: { zh: '失败重试事实对照', en: 'Failure retry evidence comparison' },
  retryExplanation: {
    zh: '只比较已经发生的完整轮次；未发生的后续轮次计为未知。',
    en: 'Only completed actual rounds are compared. Unobserved later rounds remain unknown.',
  },
  retryClassification: { zh: '结果分类', en: 'Outcome class' },
  retryBaselineAttempts: { zh: '原策略尝试数', en: 'Original attempts' },
  retryCandidateAttempts: { zh: '候选尝试数', en: 'Candidate attempts' },
  retryCap: { zh: '失败后的解释重试上限（含首次）', en: 'Interpretation retry limit after failure (including first)' },
  guidanceAsset: { zh: '认知指导全文', en: 'Full cognition guidance' },
  blindExplanation: {
    zh: '左右结果固定排列；全部判断提交后才显示候选身份。可以选择“不知道”。',
    en: 'Left and right stay fixed. The candidate is revealed after all judgments are submitted. You may choose “Unsure”.',
  },
  renewalExplanation: {
    zh: '续评只检查当前策略在新事实上的输出是否仍可接受，不制造两份相同策略的胜出结果。',
    en: 'Renewal checks whether the current policy remains acceptable on new evidence.',
  },
  currentOutput: { zh: '当前策略的输出', en: 'Current policy output' },
  consumerContext: { zh: 'Context 实际交付', en: 'Context delivery' },
  consumerGuidance: { zh: '认知解释', en: 'Cognition interpretation' },
  consumerRetry: { zh: '失败重试事实', en: 'Retry outcome facts' },
  chooseAcceptable: { zh: '可接受', en: 'Acceptable' },
  chooseUnacceptable: { zh: '不可接受', en: 'Unacceptable' },
  chooseHarmful: { zh: '有害', en: 'Harmful' },
  renewalApproval: { zh: '批准以新证据续评当前策略', en: 'Approve renewal with new evidence' },
  shadowTitle: { zh: '本机影子观察', en: 'Local shadow observation' },
  shadowExplanation: {
    zh: '后续最多 50 个真实输入进入影子观察；Context 按授权与预算做只读预览，重试上限只比较真实 CG 终态。实际交付继续使用当前策略；7 天或 50 个输入后结束，不自动批准。',
    en:
      'Observe up to 50 later real inputs. Context may use authorized read-only previews; retry caps use actual CG terminal facts. ' +
      'Production keeps the current policy. Observation ends after seven days or 50 inputs and never approves a candidate.',
  },
  shadowStart: { zh: '开始影子观察', en: 'Start shadow observation' },
  shadowCancel: { zh: '停止影子观察', en: 'Cancel shadow observation' },
  shadowProgress: { zh: '已观察输入', en: 'Observed inputs' },
  shadowResult: { zh: '影子观察结果（不作自动批准依据）', en: 'Shadow observation (never automatic approval)' },
  shadowEvaluable: { zh: '可评价', en: 'Evaluable' },
  shadowTechnicalViolations: { zh: '技术违规', en: 'Technical violations' },
  shadowUnknown: { zh: '输出未知', en: 'Unknown outputs' },
  shadowUnjudged: { zh: '未获独立判断', en: 'Without independent judgment' },
  shadowFailed: { zh: '影子观察无法完成', en: 'Shadow observation could not finish' },
  requalify: { zh: '用新事实重新评价已暂停策略', en: 'Reevaluate the suspended policy with new evidence' },
  qaRequalify: { zh: '重新取得候选 QA 资格', en: 'Requalify candidate QA' },
  qaResume: { zh: '批准恢复这项策略', en: 'Approve policy resumption' },
  qaResumeExplanation: {
    zh: '模型别名 QA 资格已到期。用合成基准重验相同模型和策略，再批准恢复；模型或证据变化须重新评价。',
    en: 'Alias QA expired. Recheck this model and policy with synthetic cases, then approve resumption. Model or evidence changes require a new evaluation.',
  },
  requalifyExplanation: {
    zh: '只对支持到期或失效的原策略开放；需要新的独立输入与原训练资产仍有效。',
    en: 'Available when evidence support expired or became invalid. It requires fresh independent inputs and valid original training assets.',
  },
  left: { zh: '方案 A', en: 'Option A' },
  right: { zh: '方案 B', en: 'Option B' },
  choose: { zh: '你的判断', en: 'Your judgment' },
  choosePrompt: { zh: '请选择', en: 'Choose' },
  chooseA: { zh: 'A 更好', en: 'A is better' },
  chooseB: { zh: 'B 更好', en: 'B is better' },
  chooseTie: { zh: '一样好', en: 'About the same' },
  chooseBothBad: { zh: '都不行', en: 'Neither is acceptable' },
  chooseUnknown: { zh: '不知道', en: 'Unsure' },
  note: { zh: '备注（可选）', en: 'Note (optional)' },
  submitJudgment: { zh: '保存判断', en: 'Save judgment' },
  cancelEvaluation: { zh: '取消这次评价', en: 'Cancel this evaluation' },
  candidate: { zh: '候选策略', en: 'Candidate policy' },
  baseBudget: { zh: '原普通 Context 预算', en: 'Original optional Context budget' },
  newBudget: { zh: '候选普通 Context 预算', en: 'Candidate optional Context budget' },
  approve: { zh: '批准用于后续 Run', en: 'Approve for future Runs' },
  activePolicy: { zh: '当前生效来源', en: 'Current policy source' },
  baselinePolicy: { zh: '用户基础设置', en: 'User baseline settings' },
  learnedPolicy: { zh: '经批准的评价', en: 'Approved evaluation' },
  observation: { zh: '观察状态', en: 'Observation' },
  rollback: { zh: '回到前一有效策略', en: 'Return to the previous valid policy' },
  pending: { zh: '等待判断', en: 'Awaiting judgment' },
  history: { zh: '历史记录', en: 'History' },
  loadError: { zh: '读取改进状态失败，请重试。', en: 'Could not load improvement status. Try again.' },
  retry: { zh: '重试', en: 'Retry' },
  refresh: { zh: '刷新改进状态', en: 'Refresh improvements' },
  saved: { zh: '已保存', en: 'Saved' },
  training: { zh: '训练组', en: 'Training group' },
  verification: { zh: '独立验证组', en: 'Independent verification group' },
  candidateLeft: { zh: '候选为 A', en: 'Candidate was A' },
  candidateRight: { zh: '候选为 B', en: 'Candidate was B' },
  unavailable: { zh: '不可用', en: 'Unavailable' },
  stateProposing: { zh: '正在提出候选', en: 'Proposing' },
  stateNoCandidate: { zh: '没有合格候选', en: 'No eligible candidate' },
  stateQueued: { zh: '等待本机评价', en: 'Queued for local evaluation' },
  statePass: { zh: '通过准入门', en: 'Passed evaluation' },
  stateFail: { zh: '未通过', en: 'Failed evaluation' },
  stateInsufficient: { zh: '证据不足', en: 'Insufficient evidence' },
  stateInvalidated: { zh: '事实已失效', en: 'Invalidated' },
  stateCancelled: { zh: '已取消', en: 'Cancelled' },
  stateSuspended: { zh: '已暂停', en: 'Suspended' },
} as const;

export function evolutionText(key: keyof typeof messages, locale: Locale): string {
  return messages[key][locale];
}

const reasonText: Record<string, Record<Locale, string>> = {
  DEPENDENCY_DELETED: { zh: '这次评价依赖的来源或任务已删除。', en: 'A Source or Run used by this evaluation was deleted.' },
  EVALUATION_EXPIRED: { zh: '这次评价已超过有效期。', en: 'This evaluation has expired.' },
  RESTORED_EPOCH_CHANGED: { zh: '恢复数据后，旧评价不再适用于当前数据。', en: 'The restored data no longer supports this earlier evaluation.' },
  CONTEXT_CONFIGURATION_CHANGED: { zh: 'Context 基础设置已变化，需要重新评价。', en: 'The baseline Context settings changed; reevaluation is needed.' },
  QA_POLICY_CHANGED: { zh: '证据问答策略已变化，需要重新评价。', en: 'The evidence answer policy changed; reevaluation is needed.' },
  QA_QUALIFICATION_EXPIRED: { zh: '证据问答资格已到期。', en: 'Evidence answer qualification has expired.' },
  QA_BINDING_CHANGED: { zh: '证据问答绑定已变化。', en: 'The evidence answer binding changed.' },
  COGNITION_BINDING_CHANGED: { zh: '认知策略依赖的模型或配置已变化。', en: 'A model or setting used by the cognition policy changed.' },
  MANUAL_MODEL_CHANGE: { zh: '你已手动切换模型，旧评价不再适用。', en: 'You changed the model manually, so the earlier evaluation no longer applies.' },
  EVOLUTION_EVALUATION_CAPACITY: { zh: '评价历史已达上限，请清理未引用历史后重试。', en: 'Evaluation history is full. Clean unused history, then retry.' },
  EVOLUTION_CANDIDATE_CAPACITY: { zh: '候选历史已达上限，请清理未引用历史后重试。', en: 'Candidate history is full. Clean unused history, then retry.' },
  BEHAVIOR_APPROVAL_CAPACITY: { zh: '批准记录已达上限，当前无法批准新策略。', en: 'Approval records are full; a new policy cannot be approved yet.' },
  HARMFUL_FEEDBACK: { zh: '观察期收到有害结果反馈，改进策略已停用。', en: 'Harmful feedback during observation stopped the improvement policy.' },
  NEGATIVE_FEEDBACK_THRESHOLD: { zh: '观察期负面反馈达到停止条件。', en: 'Negative feedback during observation reached the stop threshold.' },
  RETRY_RECOVERY_LOSS: { zh: '新重试上限导致恢复能力下降，策略已停用。', en: 'The new retry limit reduced recovery, so the policy was stopped.' },
  NUDGE_MISSED_NEEDED_PROMPT: {
    zh: '较低提示频率错过了需要的提示，策略已停用。',
    en: 'The lower prompt frequency missed a needed prompt, so the policy was stopped.',
  },
};

export function evolutionReasonText(reasonCode: string, locale: Locale): string {
  return (
    reasonText[reasonCode]?.[locale] ??
    (locale === 'zh'
      ? '改进依据或运行状态已变化，请查看评价与相关设置。'
      : 'Improvement evidence or runtime state changed. Review the evaluation and related settings.')
  );
}

const observationText: Record<string, Record<Locale, string>> = {
  OBSERVING: { zh: '观察中', en: 'Observing' },
  HELPFUL: { zh: '已观察到帮助', en: 'Helpful' },
  REGRESSED: { zh: '已观察到退化', en: 'Regressed' },
  INCONCLUSIVE: { zh: '观察结果不确定', en: 'Inconclusive' },
  INVALIDATED: { zh: '观察依据已失效', en: 'Observation invalidated' },
};

export function evolutionObservationText(state: string, locale: Locale): string {
  return observationText[state]?.[locale] ?? state;
}

const policyValueText: Record<string, Record<Locale, string>> = {
  CURRENT: { zh: '当前路线', en: 'Current route' },
  LEXICAL_ONLY: { zh: '仅关键词', en: 'Lexical only' },
  HYBRID_NO_RERANK: { zh: '混合检索，不重排', en: 'Hybrid without reranking' },
  EQUAL: { zh: '均衡', en: 'Balanced' },
  LEXICAL_HEAVY: { zh: '关键词优先', en: 'Lexical priority' },
  VECTOR_HEAVY: { zh: '向量优先', en: 'Vector priority' },
  NORMAL: { zh: '最多每 7 天一次', en: 'At most every 7 days' },
  QUIET: { zh: '最多每 14 天一次', en: 'At most every 14 days' },
};

export function evolutionPolicyValueText(value: string, locale: Locale): string {
  return policyValueText[value]?.[locale] ?? value;
}

export function nudgeRatingKey(rating: NonNullable<EvolutionEvaluationDetailResponse['units'][number]['nudgeRating']>): keyof typeof messages {
  switch (rating) {
    case 'USEFUL':
      return 'nudgeUseful';
    case 'TOO_FREQUENT':
      return 'nudgeTooFrequent';
    case 'MISSED_NEEDED_PROMPT':
      return 'nudgeMissedNeeded';
    case 'QUIET_BETTER':
      return 'nudgeQuietBetter';
    case 'NORMAL_BETTER':
      return 'nudgeNormalBetter';
    case 'BOTH_BAD':
      return 'nudgeBothBad';
    case 'UNKNOWN':
      return 'nudgeUnknown';
  }
}
