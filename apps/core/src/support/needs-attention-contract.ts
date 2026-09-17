export interface NeedsAttentionReasonText {
  readonly title: string;
  readonly impact: string;
  readonly action: string;
}

export interface NeedsAttentionReasonEntry {
  readonly zh: NeedsAttentionReasonText;
  readonly en: NeedsAttentionReasonText;
}

export const NEEDS_ATTENTION_CODES = [
  'CONNECTOR_GAP',
  'AGENT_REPROBE_FAILED',
  'CONNECTOR_EVENT_FAILED',
  'SOURCE_DELETION_FAILED',
  'BACKGROUND_WORK_FAILED',
  'ACTIVITY_LOG_WRITE_FAILED',
  'LEXICAL_PROJECTION_STALE',
  'COGNITION_QUALITY_FINDING',
  'EVOLUTION_POLICY_SUSPENDED',
  'EVOLUTION_INPUT_UNAVAILABLE',
] as const;
export type NeedsAttentionCode = (typeof NEEDS_ATTENTION_CODES)[number];

/** Bilingual user impact and one preferred next action for every Support issue. */
export const NEEDS_ATTENTION_REGISTRY: Record<NeedsAttentionCode, NeedsAttentionReasonEntry> = {
  CONNECTOR_GAP: {
    zh: {
      title: '部分对话事件未能处理',
      impact: 'core 不可用期间到达的 Hook 事件未被接收；已记录的对话不受影响。',
      action: '确认 core 正在运行；若反复出现，运行 sapilume doctor 查看本机诊断。',
    },
    en: {
      title: 'Some conversation events could not be processed',
      impact: 'Hook events that arrived while core was down were not accepted; recorded conversations are unaffected.',
      action: 'Make sure core is running; if this repeats, run sapilume doctor for local diagnostics.',
    },
  },
  AGENT_REPROBE_FAILED: {
    zh: {
      title: '恢复后重新检测 Agent 失败',
      impact: '备份恢复已完成，但恢复后的 Agent 状态可能不是最新的。',
      action: '在 Agents 区点“重新检测”；若仍失败，运行 sapilume doctor 查看本机诊断。',
    },
    en: {
      title: 'Agent re-detection failed after a restore',
      impact: 'The restore completed, but agent state may be stale afterwards.',
      action: 'Use "Re-detect" in the Agents section; if it keeps failing, run sapilume doctor for local diagnostics.',
    },
  },
  CONNECTOR_EVENT_FAILED: {
    zh: {
      title: '已接受的对话事件处理失败',
      impact: '至少一个已耐久接受的事件在有界重试后仍未提交；其临时正文已按 Inbox 规则清理，不会继续无限重试。',
      action: '运行 sapilume doctor 查看最后错误；修复原因后由新的 Hook observation 重新提交。',
    },
    en: {
      title: 'An accepted conversation event failed',
      impact:
        'At least one durably accepted event did not commit after bounded retries; its temporary Inbox content was cleared and it will not retry forever.',
      action: 'Run sapilume doctor for the latest error, then let a new Hook observation submit again after fixing the cause.',
    },
  },
  SOURCE_DELETION_FAILED: {
    zh: {
      title: '来源删除未完全传播',
      impact: '删除屏障仍然有效，旧内容不会复活，但至少一个 Sapilume 存储 owner 在有界重试后仍未完成清理。',
      action: '运行 sapilume doctor 排查失败 owner；修复原因后重新发起该来源删除。',
    },
    en: {
      title: 'Source deletion did not fully propagate',
      impact: [
        'The deletion barrier remains effective and prevents old content from returning,',
        'but at least one Sapilume storage owner did not finish cleanup after bounded retries.',
      ].join(' '),
      action: 'Run sapilume doctor to inspect the failed owner, then request deletion again after fixing the cause.',
    },
  },
  BACKGROUND_WORK_FAILED: {
    zh: {
      title: '后台持久任务执行失败',
      impact: '待处理工作仍保留在各自的权威状态中，但当前执行循环发生了结构性异常。',
      action: '运行 sapilume doctor 查看诊断；重启后若仍出现，请保留日志排查。',
    },
    en: {
      title: 'Background durable work failed',
      impact: 'Pending work remains in its authoritative owner state, but the worker loop hit an unexpected structural failure.',
      action: 'Run sapilume doctor; if the issue returns after restart, retain the logs for diagnosis.',
    },
  },
  ACTIVITY_LOG_WRITE_FAILED: {
    zh: {
      title: '操作日志写入失败',
      impact: '主操作已按界面上的结果完成，但对应的支持诊断记录未能保存。',
      action: '运行 sapilume doctor 查看诊断；若重启后仍出现，请保留日志排查。',
    },
    en: {
      title: 'Activity log write failed',
      impact: 'The primary operation completed as reported in the UI, but its supporting diagnostic record could not be saved.',
      action: 'Run sapilume doctor; if the issue returns after restart, retain the logs for diagnosis.',
    },
  },
  LEXICAL_PROJECTION_STALE: {
    zh: {
      title: '认知检索索引暂时落后',
      impact: '已保存的认知内容安全无恙，但去重候选暂时不可用；相关工作会有界重试，索引将在后台自动重建。',
      action: '通常无需操作，稍候即可恢复；若持续出现，请运行 sapilume doctor 查看诊断。',
    },
    en: {
      title: 'The cognition retrieval index is temporarily behind',
      impact: [
        'Saved cognition is intact, but dedupe candidates are temporarily unavailable;',
        'affected work retries with a bound and the index rebuilds in the background.',
      ].join(' '),
      action: 'Usually no action is needed; if it persists, run sapilume doctor for diagnostics.',
    },
  },
  COGNITION_QUALITY_FINDING: {
    zh: {
      title: '有认知需要复核',
      impact: 'Cognition 发现覆盖缺口、证据变化、冲突或时效问题；Needs Attention 只是入口，原始认知事实未被它修改。',
      action: '打开 Workshop 查看对应类型、对象和版本，再从认知详情处理根因。',
    },
    en: {
      title: 'A cognition needs review',
      impact:
        'Cognition found a coverage, evidence, conflict, or freshness issue; Needs Attention is only a navigation view and does not modify the owner fact.',
      action: 'Open Workshop to inspect the typed finding, object, and version, then address its cause from cognition detail.',
    },
  },
  EVOLUTION_POLICY_SUSPENDED: {
    zh: {
      title: '改进策略已暂停',
      impact: '当前批准的改进暂不用于新任务；用户基础设置仍可用。',
      action: '打开改进页查看暂停原因，并选择重新评价、恢复或回退。',
    },
    en: {
      title: 'Improvement policy suspended',
      impact: 'The approved improvement is not used for new Runs. Your baseline settings remain available.',
      action: 'Open Improvements to review the reason, reevaluate, resume, or roll back.',
    },
  },
  EVOLUTION_INPUT_UNAVAILABLE: {
    zh: {
      title: '改进评价输入已失效',
      impact: '最近的候选评价不能凭旧输入继续批准；既有来源和认知不会被通知删除。',
      action: '打开改进页查看评价与事实范围；修复授权或输入后重新评价。',
    },
    en: {
      title: 'Improvement input unavailable',
      impact: 'The latest candidate cannot be approved from invalid input. This notice does not delete existing Sources or cognitions.',
      action: 'Open Improvements to inspect the evaluation and fact scope; then fix permission or input and reevaluate.',
    },
  },
};
