/** Needs-attention copy kept together so the main bilingual registry stays bounded. */
export const NEEDS_ATTENTION_STRINGS = {
  needsAttentionTitle: { zh: '需要处理', en: 'Needs attention' },
  needsAttentionDismiss: { zh: '忽略', en: 'Dismiss' },
  needsAttentionEmpty: { zh: '没有待处理事项。', en: 'Nothing needs your attention.' },
  needsAttentionShowing: { zh: '已显示 {shown} / {total} 项。', en: 'Showing {shown} of {total}.' },
  needsAttentionLoadMore: { zh: '加载更多待处理事项', en: 'Load more issues' },
  needsAttentionLoadFailed: { zh: '无法加载更多待处理事项。', en: 'More issues could not be loaded.' },
  needsAttentionDetailsTitle: { zh: '待处理事项详情', en: 'Needs attention details' },
  needsAttentionDismissHint: {
    zh: '忽略只关闭当前提示；如果底层问题发生变化或再次出现，Core 会重新打开它。',
    en: 'Dismiss hides this notice only. Core reopens it if the underlying problem changes or recurs.',
  },
  issueImpactTitle: { zh: '影响', en: 'Impact' },
  issueReasonTitle: { zh: '当前原因', en: 'Current reason' },
  issuePreferredActionTitle: { zh: '首选动作', en: 'Preferred action' },
  issueImpactUnknown: {
    zh: '当前没有已登记的影响说明。',
    en: 'No registered impact description is available.',
  },
  issueActionUnknown: {
    zh: '运行 sapilume doctor 查看本机诊断。',
    en: 'Run sapilume doctor for local diagnostics.',
  },
  issueCodeLabel: { zh: '问题代码', en: 'Issue code' },
  issueObjectLabel: { zh: '对象', en: 'Object' },
  issueUpdatedLabel: { zh: '更新时间', en: 'Updated' },
  qualityFindingVersionLabel: { zh: '发现版本', en: 'Finding version' },
  qualityOpenCognition: { zh: '打开相关认知', en: 'Open related cognition' },
  qualityOpenWorkshop: { zh: '在认知工坊中查看', en: 'Open in Workshop' },
} as const;
