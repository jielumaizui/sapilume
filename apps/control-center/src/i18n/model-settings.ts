export const MODEL_SETTINGS_STRINGS = {
  settingsModelEyebrow: { zh: '模型与处理', en: 'Model & processing' },
  settingsModelTitle: { zh: 'LLM 候选配置', en: 'LLM candidate' },
  settingsModelDescription: {
    zh: '配置一个 OpenAI-compatible 端点作为认知模型：只接受 HTTPS 远程地址（本机 http 不被接受），目标策略在保存时冻结。保存候选后先用合成输入验证，再激活。',
    en: [
      'Configure one OpenAI-compatible endpoint as the cognition model.',
      'Only HTTPS remote addresses are accepted (loopback http is refused); the destination policy is frozen at save time.',
      'Save the candidate, verify it with synthetic input, then activate.',
    ].join(' '),
  },
  settingsEmbeddingTitle: { zh: 'Embedding 索引', en: 'Embedding index' },
  settingsEmbeddingDescription: {
    zh: '配置一个 OpenAI-compatible Embedding 端点，为本地认知索引生成向量。只接受 HTTPS 远程地址，保存后先用合成文本验证，再激活并单独授权真实内容与显式重建。',
    en: [
      'Configure an OpenAI-compatible Embedding endpoint for the local cognition index.',
      'Only HTTPS remote addresses are accepted; verify with synthetic text, then activate,',
      'grant real-content processing separately, and rebuild explicitly.',
    ].join(' '),
  },
  settingsRerankerTitle: { zh: 'Reranker 重排', en: 'Reranker ordering' },
  settingsRerankerDescription: {
    zh: '配置一个 OpenAI-compatible Reranker，只对已通过本地权限与删除校验的有界候选重排。远端只看到请求级匿名别名、查询和候选正文；失败时保留本地排序，不切换 provider。',
    en: [
      'Configure an OpenAI-compatible Reranker that reorders only a bounded candidate set already cleared by local permission and deletion checks.',
      'The endpoint sees request-local aliases, the query, and candidate text only; failures preserve local ordering and never switch provider.',
    ].join(' '),
  },
  settingsModelEndpointLabel: { zh: '端点 URL', en: 'Endpoint URL' },
  settingsModelEndpointHint: {
    zh: '完整的 /v1/chat/completions 地址；不带查询、片段或用户信息。',
    en: 'Full /v1/chat/completions URL; no query, fragment or user info.',
  },
  settingsEmbeddingEndpointHint: {
    zh: '完整的 /v1/embeddings 地址；不带查询、片段或用户信息。',
    en: 'Full /v1/embeddings URL; no query, fragment or user info.',
  },
  settingsRerankerEndpointHint: {
    zh: '完整的 /v1/rerank 地址；不带查询、片段或用户信息。',
    en: 'Full /v1/rerank URL; no query, fragment or user info.',
  },
  settingsRerankerCandidateLimitLabel: { zh: '候选上限', en: 'Candidate limit' },
  settingsRerankerGrantRequired: {
    zh: '远程候选重排尚未授权；未授权时保留本地检索顺序：',
    en: 'Remote candidate reranking is not authorized; local retrieval order remains active:',
  },
  settingsRerankerGrantAction: { zh: '授权远程重排', en: 'Grant remote reranking' },
  settingsEmbeddingDimensionLabel: { zh: '向量维度', en: 'Vector dimension' },
  settingsEmbeddingVectorLabel: { zh: '本地向量：', en: 'Local vectors: ' },
  settingsEmbeddingVectorFailure: { zh: '最近重建失败：{code}', en: 'Last rebuild failed: {code}' },
  settingsEmbeddingRebuild: { zh: '重建向量', en: 'Rebuild vectors' },
  settingsEmbeddingRebuildStarted: { zh: '向量重建已开始。', en: 'Vector rebuild started.' },
  settingsEmbeddingRebuildCompleted: { zh: '向量重建已完成。', en: 'Vector rebuild completed.' },
  settingsEmbeddingIndexGrantRequired: {
    zh: '索引语句的远程向量生成尚未授权：',
    en: 'Remote vector generation for indexed statements is not authorized:',
  },
  settingsEmbeddingIndexGrantAction: { zh: '授权索引处理', en: 'Grant index processing' },
  settingsEmbeddingQueryGrantRequired: {
    zh: '搜索词与 Context 任务的远程向量生成尚未授权；未授权时只使用本地词法检索：',
    en: 'Remote vector generation for search and Context queries is not authorized; local lexical retrieval remains active:',
  },
  settingsEmbeddingQueryGrantAction: { zh: '授权查询处理', en: 'Grant query processing' },
  settingsModelIdLabel: { zh: '模型 ID', en: 'Model ID' },
  settingsModelCredentialLabel: { zh: '凭据', en: 'Credential' },
  settingsModelCredentialSet: {
    zh: '已设置（指纹 {fingerprint}）',
    en: 'Set (fingerprint {fingerprint})',
  },
  settingsModelCredentialUnset: { zh: '未设置', en: 'Not set' },
  settingsModelCredentialActionLabel: { zh: '凭据操作', en: 'Credential action' },
  settingsModelCredentialKeep: { zh: '保持不变', en: 'Keep current' },
  settingsModelCredentialSetAction: { zh: '设置新凭据', en: 'Set new credential' },
  settingsModelCredentialClear: { zh: '清除凭据', en: 'Clear credential' },
  settingsModelCredentialSecretLabel: { zh: '新凭据（只写入钥匙串）', en: 'New credential (stored in Keychain only)' },
  settingsModelCredentialSecretLabelPlatform: {
    zh: '新凭据（只写入 {credentialStore}）',
    en: 'New credential (stored in {credentialStore} only)',
  },
  settingsModelInputBudgetLabel: { zh: '输入预算（tokens）', en: 'Input budget (tokens)' },
  settingsModelOutputBudgetLabel: { zh: '输出预算（tokens）', en: 'Output budget (tokens)' },
  settingsModelTimeoutLabel: { zh: '单次超时（ms）', en: 'Timeout per call (ms)' },
  settingsModelSave: { zh: '保存候选', en: 'Save candidate' },
} as const;
