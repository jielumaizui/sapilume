import type { DeletionBarrierPort, EvidenceReadRequest, EvidenceSpanJoin, EvidenceSpanView } from './source-evidence-contract.js';
import type { SourceEvidenceRepository } from './source-evidence-persistence-contract.js';
import { SourceEvidenceStateCorrupt, sourceDigest } from './source-evidence-values.js';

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

export function readableWebSource(
  repository: SourceEvidenceRepository,
  deletionBarriers: DeletionBarrierPort,
  sourceId: string,
  sourceRevisionId: string | null = null,
) {
  if (deletionBarriers.deletionBarrierFor('source', sourceId) !== null) return null;
  const metadata = repository.findWebSourceReadMetadata(sourceId, Date.now(), sourceRevisionId);
  if (metadata === null) return null;
  const content = repository.readContentObject(metadata.contentId);
  if (content === null) return null;
  if (content.sha256 !== metadata.contentSha256 || sourceDigest(content.payload) !== metadata.contentSha256) throw new SourceEvidenceStateCorrupt();
  return { metadata, content };
}

export function webSpanView(
  join: EvidenceSpanJoin,
  web: ReturnType<typeof readableWebSource>,
  purpose: EvidenceReadRequest['purpose'],
  barrier: ReturnType<DeletionBarrierPort['deletionBarrierFor']>,
): EvidenceSpanView {
  const live = web?.metadata.provenance === 'LIVE_RECEIPT';
  const readable =
    web !== null &&
    (live || purpose === 'USER_INSPECTION') &&
    web.metadata.sourceRevisionId === join.sourceRevisionId &&
    web.metadata.contentId === join.contentId;
  const view = evidenceSpanView(join, readable ? web.content : null, barrier);
  return { ...view, eligibleForCognition: live && view.eligibleForCognition, eligibleForContext: live && view.eligibleForContext };
}

export function evidenceSpanViews(
  repository: SourceEvidenceRepository,
  deletionBarriers: DeletionBarrierPort,
  joins: readonly EvidenceSpanJoin[],
  purpose: EvidenceReadRequest['purpose'] = 'AUTOMATIC_COVERAGE',
  inspectedWeb: ReturnType<typeof readableWebSource> = null,
): EvidenceSpanView[] {
  const ranges = new Map<string, number[]>();
  for (const join of joins) {
    if (join.sourceKind === 'WEB') continue;
    let offsets = ranges.get(join.contentId);
    if (offsets === undefined) {
      offsets = [];
      ranges.set(join.contentId, offsets);
    }
    offsets.push(join.startUtf8Byte, join.endUtf8Byte);
  }
  const contents = new Map<string, { content: ReturnType<SourceEvidenceRepository['readContentQuotes']>; next: number }>();
  const barriers = new Map<string, ReturnType<DeletionBarrierPort['deletionBarrierFor']>>();
  const webSources = new Map<string, ReturnType<typeof readableWebSource>>();
  return joins.map((join) => {
    if (join.sourceKind === 'WEB') {
      if (!webSources.has(join.sourceRevisionId)) {
        // Reuse only the body verified in this inspection; other revisions and later calls read independently.
        const web =
          inspectedWeb?.metadata.sourceRevisionId === join.sourceRevisionId && inspectedWeb.metadata.expiresAtMs > Date.now()
            ? inspectedWeb
            : readableWebSource(repository, deletionBarriers, join.sourceId, join.sourceRevisionId);
        webSources.set(join.sourceRevisionId, web);
      }
      return webSpanView(join, webSources.get(join.sourceRevisionId) ?? null, purpose, deletionBarriers.deletionBarrierFor('source', join.sourceId));
    }
    let entry = contents.get(join.contentId);
    if (entry === undefined) {
      entry = { content: repository.readContentQuotes(join.contentId, ranges.get(join.contentId)!), next: 0 };
      contents.set(join.contentId, entry);
    }
    const index = entry.next++;
    if (!barriers.has(join.sourceId)) {
      barriers.set(join.sourceId, deletionBarriers.deletionBarrierFor('source', join.sourceId));
    }
    const barrier = barriers.get(join.sourceId) ?? null;
    const available = join.sourceKind !== 'CAPABILITY_OUTPUT' || repository.capabilityOutputAvailable(join.sourceId);
    let quote: Buffer | null = null;
    if (available && join.lifecycleState === 'ACTIVE' && entry.content !== null && barrier === null) {
      // Corrupt scalar payloads retain the original readable-content error.
      if (!Array.isArray(entry.content.payload.quotes)) throw new TypeError('content.payload.subarray is not a function');
      quote = entry.content.payload.quotes[index]!;
    }
    return evidenceSpanViewFromQuote(join, quote, barrier);
  });
}
