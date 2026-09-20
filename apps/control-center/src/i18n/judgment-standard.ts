export const JUDGMENT_MOVE_LABEL_KEYS = {
  CHECK: 'judgmentMoveCheck',
  COMPARE: 'judgmentMoveCompare',
  SEEK_COUNTEREVIDENCE: 'judgmentMoveSeekCounterevidence',
  REQUIRE_CONDITION: 'judgmentMoveRequireCondition',
  ABSTAIN: 'judgmentMoveAbstain',
  ESCALATE: 'judgmentMoveEscalate',
} as const;

export const JUDGMENT_EVIDENCE_ROLE_LABEL_KEYS = {
  SUPPORT: 'judgmentEvidenceSupport',
  CHALLENGE: 'judgmentEvidenceChallenge',
  MISSING_CONDITION: 'judgmentEvidenceMissingCondition',
} as const;

export const JUDGMENT_SOURCE_KIND_LABEL_KEYS = {
  USER_COMMAND: 'judgmentSourceUserCommand',
  FILE: 'judgmentSourceFile',
  AGENT_CONVERSATION: 'judgmentSourceAgentConversation',
  VERIFIED_OBSERVATION: 'judgmentSourceVerifiedObservation',
} as const;

export const JUDGMENT_RELATION_LABEL_KEYS = {
  REFINES: 'judgmentRelationRefines',
  NARROWS: 'judgmentRelationNarrows',
  SUPERSEDES: 'judgmentRelationSupersedes',
} as const;

export const JUDGMENT_PROJECTION_REASON_LABEL_KEYS = {
  DIRECT_USER_NORM: 'judgmentReasonDirectUserNorm',
  DIRECT_USER_NORM_TRIAL: 'judgmentReasonDirectUserNormTrial',
  MATERIAL_APPLICABILITY_UNCOVERED: 'judgmentReasonApplicabilityUncovered',
  NO_USER_NORM_BASIS: 'judgmentReasonNoUserNormBasis',
  NOT_CURRENT_REVISION: 'judgmentReasonNotCurrent',
  INVALID_PAYLOAD: 'judgmentReasonInvalidPayload',
} as const;

export const JUDGMENT_STANDARD_STRINGS = {
  judgmentEditorTitle: { zh: '判断标准', en: 'Judgment standard' },
  judgmentEditorDescription: {
    zh: '保存你希望持续采用的判断规则；原话、结构和适用范围会一起成为可追溯版本。',
    en: 'Save a decision rule you want to keep using. Its exact wording, structure, and scope become one traceable revision.',
  },
  judgmentEnable: { zh: '启用判断标准', en: 'Enable judgment standards' },
  judgmentDisabled: { zh: '判断标准目前关闭。启用后才会保存新标准。', en: 'Judgment standards are off. Enable them before saving.' },
  judgmentNormativeText: { zh: '你的规范性原话', en: 'Your exact normative wording' },
  judgmentDomain: { zh: '决策领域', en: 'Decision domain' },
  judgmentSituation: { zh: '适用情境', en: 'Situation' },
  judgmentRequiredCues: { zh: '必须出现的线索（每行一项）', en: 'Required cues (one per line)' },
  judgmentExcludedCues: { zh: '排除线索（每行一项，可空）', en: 'Excluded cues (one per line, optional)' },
  judgmentMoves: { zh: '判断动作', en: 'Judgment moves' },
  judgmentMoveKind: { zh: '动作类型', en: 'Move type' },
  judgmentMoveCheck: { zh: '核查', en: 'Check' },
  judgmentMoveCompare: { zh: '比较', en: 'Compare' },
  judgmentMoveSeekCounterevidence: { zh: '寻找反证', en: 'Seek counterevidence' },
  judgmentMoveRequireCondition: { zh: '要求条件成立', en: 'Require condition' },
  judgmentMoveAbstain: { zh: '暂不判断', en: 'Abstain' },
  judgmentMoveEscalate: { zh: '升级处理', en: 'Escalate' },
  judgmentMovePrompt: { zh: '要做什么', en: 'What to do' },
  judgmentMateriality: { zh: '重要性', en: 'Materiality' },
  judgmentRequired: { zh: '必需', en: 'Required' },
  judgmentOptional: { zh: '可选', en: 'Optional' },
  judgmentAddMove: { zh: '添加判断动作', en: 'Add judgment move' },
  judgmentRemoveMove: { zh: '移除判断动作', en: 'Remove judgment move' },
  judgmentEvidenceRequirements: { zh: '证据要求', en: 'Evidence requirements' },
  judgmentEvidenceRole: { zh: '证据角色', en: 'Evidence role' },
  judgmentEvidenceSupport: { zh: '支持', en: 'Support' },
  judgmentEvidenceChallenge: { zh: '质疑', en: 'Challenge' },
  judgmentEvidenceMissingCondition: { zh: '缺失条件', en: 'Missing condition' },
  judgmentEvidenceDescription: { zh: '证据要求说明', en: 'Evidence requirement' },
  judgmentSourceKinds: { zh: '可接受来源类型', en: 'Accepted source kinds' },
  judgmentSourceUserCommand: { zh: '用户指令', en: 'User command' },
  judgmentSourceFile: { zh: '文件', en: 'File' },
  judgmentSourceAgentConversation: { zh: 'Agent 对话', en: 'Agent conversation' },
  judgmentSourceVerifiedObservation: { zh: '已验证观察', en: 'Verified observation' },
  judgmentIndependentGroups: { zh: '最少独立来源组', en: 'Minimum independent groups' },
  judgmentObjectiveObservation: { zh: '需要客观观察', en: 'Requires objective observation' },
  judgmentAddEvidence: { zh: '添加证据要求', en: 'Add evidence requirement' },
  judgmentRemoveEvidence: { zh: '移除证据要求', en: 'Remove evidence requirement' },
  judgmentApplicability: { zh: '适用范围', en: 'Applicability' },
  judgmentApplicabilitySummary: { zh: '范围摘要', en: 'Scope summary' },
  judgmentActivities: { zh: '活动（每行一项）', en: 'Activities (one per line)' },
  judgmentObjects: { zh: '对象（每行一项）', en: 'Objects (one per line)' },
  judgmentTools: { zh: '工具与技术（每行一项）', en: 'Tools and technologies (one per line)' },
  judgmentEnvironments: { zh: '环境（每行一项）', en: 'Environments (one per line)' },
  judgmentAudiences: { zh: '受众（每行一项）', en: 'Audiences (one per line)' },
  judgmentObservation: { zh: '建议观察（可空）', en: 'Recommended observation (optional)' },
  judgmentMaterialCovered: { zh: '原话已覆盖上述关键适用范围', en: 'The exact wording covers the material applicability above' },
  judgmentRevisionRelation: { zh: '修订关系', en: 'Revision relation' },
  judgmentRelationRefines: { zh: '精炼原标准', en: 'Refines' },
  judgmentRelationNarrows: { zh: '缩小适用范围', en: 'Narrows' },
  judgmentRelationSupersedes: { zh: '取代原版本', en: 'Supersedes' },
  judgmentCreate: { zh: '保存判断标准', en: 'Save judgment standard' },
  judgmentCorrect: { zh: '保存新版本', en: 'Save new revision' },
  judgmentSaved: { zh: '判断标准已保存。', en: 'Judgment standard saved.' },
  judgmentStructure: { zh: '结构化规则', en: 'Structured rule' },
  judgmentMaturity: { zh: '成熟度', en: 'Maturity' },
  judgmentEligibility: { zh: '当前资格', en: 'Current eligibility' },
  judgmentEligible: { zh: '当前可用', en: 'Currently eligible' },
  judgmentIneligible: { zh: '当前不可用', en: 'Not currently eligible' },
  judgmentMaturityBasis: { zh: '成熟度依据', en: 'Maturity basis' },
  judgmentEstablished: { zh: '已建立', en: 'Established' },
  judgmentTentative: { zh: '暂定', en: 'Tentative' },
  judgmentEvidenceUnsettled: {
    zh: '证据要求只描述需要什么；本阶段不把它们冒充为已支持、已挑战或已缺失。',
    en: 'Evidence requirements describe what is needed; this stage does not claim they are supported, challenged, or missing.',
  },
  judgmentTrigger: { zh: '触发条件', en: 'Trigger' },
  judgmentNoExcludedCues: { zh: '无排除线索', en: 'No excluded cues' },
  judgmentExactBasis: { zh: '用户原话依据', en: 'Exact user basis' },
  judgmentRequiredSources: { zh: '来源要求', en: 'Source requirements' },
  judgmentApplicabilityDetails: { zh: '适用范围细节', en: 'Applicability details' },
  judgmentNoObservation: { zh: '未设定建议观察', en: 'No recommended observation' },
  judgmentSourceRevision: { zh: '来源修订', en: 'Source revision' },
  judgmentEvidenceSpan: { zh: '证据片段', en: 'Evidence span' },
  judgmentReasonDirectUserNorm: { zh: '当前版本由可读的用户规范性原话支持', en: 'Current revision has a readable exact user norm basis' },
  judgmentReasonDirectUserNormTrial: { zh: '用户原话表达了试用或不确定', en: 'The exact user wording expresses trial or uncertainty' },
  judgmentReasonApplicabilityUncovered: { zh: '用户原话未覆盖关键适用范围', en: 'The exact user wording does not cover material applicability' },
  judgmentReasonNoUserNormBasis: { zh: '用户规范性原话当前不可读', en: 'The exact user norm basis is not currently readable' },
  judgmentReasonNotCurrent: { zh: '这是历史修订，不是当前版本', en: 'This is a historical revision, not the current version' },
  judgmentReasonInvalidPayload: { zh: '结构化规则无效', en: 'The structured rule is invalid' },
} as const;

type JudgmentStandardStringKey = keyof typeof JUDGMENT_STANDARD_STRINGS;

export function translateJudgmentStandard(key: JudgmentStandardStringKey, locale: 'zh' | 'en'): string {
  return JUDGMENT_STANDARD_STRINGS[key][locale];
}
