import type { PackagedContextCandidate } from './context-contract.js';
import { EVIDENCE_ANSWER_MAX_SPANS } from './evidence-answer-contract.js';

/** Verify exact Source-owned quotes and retain their metadata locally for authorization. */
export function readEvidenceAnswerInputCut(candidates: readonly PackagedContextCandidate[]) {
  const receipts = new Map<string, { sourceId: string; quoteSha256: string }>();
  for (const span of candidates.flatMap(({ evidenceSpans }) => evidenceSpans)) {
    const known = receipts.get(span.evidenceSpanId);
    if (known !== undefined && (known.quoteSha256 !== span.quoteSha256 || known.sourceId !== span.sourceId)) return null;
    receipts.set(span.evidenceSpanId, { sourceId: span.sourceId, quoteSha256: span.quoteSha256 });
  }
  const unique = new Map<string, { evidenceSpanId: string; sourceId: string; quoteSha256: string; quote: string }>();
  for (const content of candidates.flatMap(({ evidenceContents }) => evidenceContents)) {
    const receipt = receipts.get(content.evidenceSpanId);
    if (receipt === undefined || receipt.quoteSha256 !== content.quoteSha256) return null;
    const known = unique.get(content.evidenceSpanId);
    if (known !== undefined && (known.quoteSha256 !== content.quoteSha256 || known.quote !== content.quote)) return null;
    unique.set(content.evidenceSpanId, { ...content, sourceId: receipt.sourceId });
  }
  if (unique.size !== receipts.size) return null;
  return [...unique.values()].slice(0, EVIDENCE_ANSWER_MAX_SPANS);
}
