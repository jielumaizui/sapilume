import type { GlobalSearchResponse } from '@sapilume/core/control-center/discovery-contract';

type RetrievalTrace = GlobalSearchResponse['cognitionRetrieval']['trace'];
type Locale = 'zh' | 'en';
type Message = readonly [zh: string, en: string];

const VECTOR_MESSAGES: Record<NonNullable<RetrievalTrace>['vectorState'], Message | null> = {
  USED: null,
  DISABLED_POLICY: null,
  DISABLED_EMPTY_QUERY: ['查询没有可检索词；未使用向量阶段。', 'The query had no retrieval terms; the vector stage was not used.'],
  DISABLED_PERMISSION: [
    '未授权远程查询向量；当前使用本地词法与关系检索。',
    'Remote query embedding is not authorized; local lexical and relation retrieval remain active.',
  ],
  DISABLED_INDEX: [
    '没有可用的当前向量索引；当前使用本地词法与关系检索。',
    'No current vector index is available; local lexical and relation retrieval remain active.',
  ],
  DISABLED_FAILURE: ['远程查询向量失败；当前使用本地词法与关系检索。', 'Remote query embedding failed; local lexical and relation retrieval remain active.'],
  DISABLED_STALE: ['向量资格已变化；当前使用本地词法与关系检索。', 'Vector eligibility changed; local lexical and relation retrieval remain active.'],
  DISABLED_CAPACITY: [
    '合资格集合超过本地向量查询上限；当前使用本地词法与关系检索。',
    'The eligible set exceeds the local vector-query bound; local lexical and relation retrieval remain active.',
  ],
};

const RERANK_MESSAGES: Record<NonNullable<RetrievalTrace>['rerankState'], Message | null> = {
  USED: null,
  DISABLED_POLICY: null,
  NOT_USED_NO_CANDIDATES: null,
  NOT_USED_EMPTY_QUERY: ['查询为空；未使用远程重排。', 'The query was empty; remote reranking was not used.'],
  DISABLED_PROFILE: ['没有已激活的远程重排配置；保留本地排序。', 'No remote reranker is active; the local order is preserved.'],
  DISABLED_PERMISSION: ['未授权远程重排；保留本地排序。', 'Remote reranking is not authorized; the local order is preserved.'],
  DISABLED_PROVENANCE: [
    '候选来源不完整；内容未发送并保留本地排序。',
    'Candidate provenance is incomplete; content stayed local and the local order is preserved.',
  ],
  DISABLED_DEADLINE: ['剩余时间不足以安全重排；保留本地排序。', 'Too little time remained for safe reranking; the local order is preserved.'],
  DISABLED_FAILURE: ['远程重排失败；保留本地排序。', 'Remote reranking failed; the local order is preserved.'],
  DISABLED_STALE: [
    '重排资格已变化；远程结果已丢弃并保留本地排序。',
    'Rerank eligibility changed; the remote result was discarded and the local order is preserved.',
  ],
};

export function retrievalDegradationMessage(trace: RetrievalTrace, locale: Locale): string | null {
  if (trace === null) return null;
  const language = locale === 'zh' ? 0 : 1;
  const messages = [VECTOR_MESSAGES[trace.vectorState], RERANK_MESSAGES[trace.rerankState]]
    .filter((message): message is Message => message !== null)
    .map((message) => message[language]);
  return messages.length === 0 ? null : messages.join(' ');
}
