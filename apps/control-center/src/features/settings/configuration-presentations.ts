import { F1_CONFIGURATION_KEYS, type F1ConfigurationKey, type ConfigurationEntryView } from '@sapilume/core/control-center/user-control-contract';
import type { Locale } from '@sapilume/core/user-control-contract';

export type ConfigurationGroup = 'source' | 'cognition' | 'distillation' | 'context' | 'storage';

interface ConfigurationPresentation {
  readonly group: ConfigurationGroup;
  readonly label: Record<Locale, string>;
  readonly description: Record<Locale, string>;
}

export const CONFIGURATION_PRESENTATIONS = {
  'file.max_size_mib': {
    group: 'source',
    label: { zh: '单文件导入上限', en: 'File import limit' },
    description: { zh: '本机文件单次允许导入的最大体积。', en: 'Maximum size accepted for one local file import.' },
  },
  'cognition.interpretation.max_rounds': {
    group: 'cognition',
    label: { zh: '失败后的解释重试上限（含首次）', en: 'Interpretation retry limit after failure (including first)' },
    description: {
      zh: '首次成功就结束；仅临时失败才进入下一轮。经批准的策略可以进一步降低这个上限。',
      en: 'Stops after the first success. Only a transient failure can start another round. An approved policy may lower this limit.',
    },
  },
  'cognition.model.total_attempts': {
    group: 'cognition',
    label: { zh: '模型总尝试数', en: 'Total model attempts' },
    description: {
      zh: '包含初次请求与受限重试的总调用预算。',
      en: 'Total call budget including the first request and bounded retries.',
    },
  },
  'cognition.model.structured_repair': {
    group: 'cognition',
    label: { zh: '结构化修复次数', en: 'Structured repair attempts' },
    description: {
      zh: '模型输出不符合结构时允许的修复次数。',
      en: 'Repairs allowed when model output fails its structured contract.',
    },
  },
  'cognition.model.concurrency': {
    group: 'cognition',
    label: { zh: '模型并发数', en: 'Model concurrency' },
    description: { zh: 'MODEL owner lane 同时执行的工作数。', en: 'Concurrent work admitted by the MODEL owner lane.' },
  },
  'cognition.semantic_rebase.max': {
    group: 'cognition',
    label: { zh: '语义重基上限', en: 'Semantic rebase limit' },
    description: {
      zh: '认知 head CAS 冲突后允许的语义重基次数。',
      en: 'Semantic rebases allowed after a cognition head CAS conflict.',
    },
  },
  'distillation.target_input_tokens': {
    group: 'distillation',
    label: { zh: '目标输入预算', en: 'Target input budget' },
    description: { zh: '每个提炼窗口的目标输入 token 数。', en: 'Target input tokens for each distillation window.' },
  },
  'distillation.system_reserve_tokens': {
    group: 'distillation',
    label: { zh: '系统预留', en: 'System reserve' },
    description: { zh: '为系统指令保留的 token。', en: 'Tokens reserved for system instructions.' },
  },
  'distillation.output_reserve_tokens': {
    group: 'distillation',
    label: { zh: '输出预留', en: 'Output reserve' },
    description: { zh: '为结构化模型输出保留的 token。', en: 'Tokens reserved for structured model output.' },
  },
  'distillation.overlap_tokens': {
    group: 'distillation',
    label: { zh: '窗口重叠', en: 'Window overlap' },
    description: {
      zh: '相邻提炼窗口保留的上下文重叠。',
      en: 'Context overlap retained between adjacent distillation windows.',
    },
  },
  'distillation.max_parallel_chunks': {
    group: 'distillation',
    label: { zh: '并行分块数', en: 'Parallel chunks' },
    description: {
      zh: '一次操作并行处理的最大分块数。',
      en: 'Maximum chunks processed concurrently by one operation.',
    },
  },
  'context.hard_timeout_ms': {
    group: 'context',
    label: { zh: 'Context 截止时间', en: 'Context deadline' },
    description: {
      zh: 'Context 构建与提交共同遵守的绝对截止预算。',
      en: 'Absolute build-and-commit budget enforced by Context.',
    },
  },
  'context.output_budget_chars': {
    group: 'context',
    label: { zh: 'Context 输出字符', en: 'Context output characters' },
    description: {
      zh: '投递给 Agent 的 Context 文本字符预算。',
      en: 'Character budget for Context delivered to an Agent.',
    },
  },
  'context.max_items': {
    group: 'context',
    label: { zh: 'Context 最大条数', en: 'Maximum Context items' },
    description: { zh: '一个冻结 Pack 最多包含的认知条目数。', en: 'Maximum cognition items in one frozen Pack.' },
  },
  'context.pack_receipt_retention_days': {
    group: 'context',
    label: { zh: 'Pack 留存天数', en: 'Pack retention days' },
    description: {
      zh: '冻结 Context Pack 与回执的本机留存时间。',
      en: 'Local retention period for frozen Context Packs and receipts.',
    },
  },
  'agentRuntime.contextRefreshLimit': {
    group: 'context',
    label: { zh: '任务 Context 补充次数', en: 'Run Context refreshes' },
    description: {
      zh: '每个新任务允许由 Codex 显式请求补充 Context 的次数。',
      en: 'Explicit Context refreshes that Codex may request for each new Run.',
    },
  },
  'storage.warning_budget_gib': {
    group: 'storage',
    label: { zh: '存储软提醒阈值', en: 'Storage warning threshold' },
    description: {
      zh: '0 表示关闭；1–1024 GiB 只提示，不阻止采集或自动删除内容。',
      en: '0 disables the warning. 1–1024 GiB only warns; it never blocks capture or deletes content.',
    },
  },
} satisfies Record<F1ConfigurationKey, ConfigurationPresentation>;

export function assertConfigurationCatalogComplete(
  entries: readonly ConfigurationEntryView[],
): asserts entries is readonly (ConfigurationEntryView & { key: F1ConfigurationKey })[] {
  const actual = entries.map((entry) => entry.key);
  const unique = new Set(actual);
  const expected = new Set<string>(F1_CONFIGURATION_KEYS);
  if (unique.size !== entries.length || actual.some((key) => !expected.has(key)) || F1_CONFIGURATION_KEYS.some((key) => !unique.has(key))) {
    throw new Error(`Settings configuration registry mismatch: expected ${F1_CONFIGURATION_KEYS.length} unique keys, received ${unique.size}`);
  }
}
