import type { DeletionBarrierPort, EvidenceSpanJoin, EvidenceSpanView } from './source-evidence-contract.js';
import { sourceDigest, SourceEvidenceStateCorrupt } from './source-evidence-values.js';

export function evidenceSpanView(
  join: EvidenceSpanJoin,
  content: { readonly sha256: string; readonly payload: Buffer } | null,
  barrier: ReturnType<DeletionBarrierPort['deletionBarrierFor']>,
): EvidenceSpanView {
  const readable = join.lifecycleState === 'ACTIVE' && content !== null && barrier === null;
  return evidenceSpanViewFromQuote(join, readable ? content.payload.subarray(join.startUtf8Byte, join.endUtf8Byte) : null, barrier);
}

/** Byte extraction belongs to the repository; integrity and eligibility stay here. */
export function evidenceSpanViewFromQuote(
  join: EvidenceSpanJoin,
  bytes: Buffer | null,
  barrier: ReturnType<DeletionBarrierPort['deletionBarrierFor']>,
): EvidenceSpanView {
  const readable = join.lifecycleState === 'ACTIVE' && bytes !== null && barrier === null;
  let quote = '';
  if (readable) {
    if (sourceDigest(bytes) !== join.quoteSha256) throw new SourceEvidenceStateCorrupt();
    quote = bytes.toString('utf8');
  }
  return {
    evidenceSpanId: join.evidenceSpanId,
    evidenceId: join.evidenceId,
    sourceRevisionId: join.sourceRevisionId,
    sourceId: join.sourceId,
    revisionSeq: join.revisionSeq,
    fragmentOrdinal: join.fragmentOrdinal,
    role: join.role,
    occurredAtMs: join.occurredAtMs,
    capturedAtMs: join.capturedAtMs,
    receivedAtMs: join.committedAtMs,
    startUtf8Byte: join.startUtf8Byte,
    endUtf8Byte: join.endUtf8Byte,
    quoteSha256: join.quoteSha256,
    lineStart: join.lineStart,
    lineEnd: join.lineEnd,
    quote,
    eligibleForCognition: readable,
    eligibleForContext: readable,
  };
}
