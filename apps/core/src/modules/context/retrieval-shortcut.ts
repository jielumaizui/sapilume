import type { CurrentCognitionRevision } from '../cognition/cognition-contract.js';
import type { PreRerankCandidateSelection } from './context-contract.js';
import { buildTaskQuery, type TaskQuery } from './task-query.js';

export const RETRIEVAL_POLICY_VERSION = 'adaptive-filter-first-v3';

export function taskRequiresSynthesis(text: string): boolean {
  return /分析|解释|比较|归纳|总结|综合|为什么|怎么|回答|是否|[?？]|\b(?:explain|analy[sz]e|compare|summari[sz]e|synthesi[sz]e|why|how|what)\b/iu.test(text);
}

export function hasClearRetrievalTarget(text: string, interpreted?: TaskQuery): boolean {
  const query = interpreted ?? buildTaskQuery(text);
  if (query.truncated || query.unresolved.length > 0 || query.terms.length === 0) return false;
  return (
    /\b(?:[a-z][a-z\d]*[-_]\d|[0-9a-f]{8}-[0-9a-f]{4}-|(?:revision|cognition|rev|cg)[-_][\w-]+)/iu.test(query.text) ||
    (query.text.length <= 256 && query.terms.length <= 4 && !taskRequiresSynthesis(query.text))
  );
}

/** Coverage is checked against the exact filter-first cut, never its top score. */
export function lexicalCutCoversTask(
  text: string,
  selection: PreRerankCandidateSelection,
  revisions: readonly CurrentCognitionRevision[],
  limit: number,
  interpreted?: TaskQuery,
): boolean {
  if (
    selection.candidateRefs.length === 0 ||
    selection.protectedCount >= limit ||
    selection.candidateRefs.length - selection.protectedCount > 1 ||
    revisions.length !== selection.candidateRefs.length
  )
    return false;
  const byId = new Map(revisions.map((revision) => [revision.revisionId, revision]));
  if (selection.candidateRefs.some((ref) => byId.get(ref.revisionId)?.cognitionId !== ref.cognitionId)) return false;
  if (revisions.some((revision) => revision.conflictNotice !== null || revision.provenanceHealth !== 'HEALTHY')) return false;
  const material = revisions
    .map((revision) =>
      [revision.revisionId, revision.cognitionId, revision.statement, JSON.stringify(revision.applicability), JSON.stringify(revision.temporalValidity)].join(
        ' ',
      ),
    )
    .join('\n')
    .normalize('NFC')
    .toLocaleLowerCase('en-US');
  const query = interpreted ?? buildTaskQuery(text);
  return [...query.terms, ...query.objectTerms].every((term) => material.includes(term));
}
