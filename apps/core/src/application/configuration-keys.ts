/**
 * The browser-visible F1 ConfigurationCatalog vocabulary. Metadata and owner
 * commands live in ConfigurationCatalog, while this dependency-light tuple
 * lets the HTTP contract and Settings presentation prove 1:1 completeness.
 */
export const F1_CONFIGURATION_KEYS = [
  'file.max_size_mib',
  'cognition.interpretation.max_rounds',
  'cognition.model.total_attempts',
  'cognition.model.structured_repair',
  'cognition.model.concurrency',
  'cognition.semantic_rebase.max',
  'distillation.target_input_tokens',
  'distillation.system_reserve_tokens',
  'distillation.output_reserve_tokens',
  'distillation.overlap_tokens',
  'distillation.max_parallel_chunks',
  'context.hard_timeout_ms',
  'context.output_budget_chars',
  'context.max_items',
  'context.pack_receipt_retention_days',
  'agentRuntime.contextRefreshLimit',
  'storage.warning_budget_gib',
] as const;

export type F1ConfigurationKey = (typeof F1_CONFIGURATION_KEYS)[number];
