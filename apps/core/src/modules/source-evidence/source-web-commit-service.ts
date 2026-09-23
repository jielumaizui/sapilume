import type { SourceParserId } from './source-import-formats.js';
import type { SourceParseWarning } from './source-parsers.js';
import type { SourceEvidenceRepository } from './source-evidence-persistence-contract.js';
import { paragraphBoundaries, sourceDigest, SourceEvidenceSequenceInvalid, SourceWebCommitConflict, stableOriginKey } from './source-evidence-values.js';

export interface CommitReadableWebSourceInput {
  readonly operationId: string;
  readonly resultId: string;
  readonly userId: string;
  readonly displayName: string;
  readonly resultUrl: string;
  readonly canonicalUrl: string;
  readonly originalBytes: Buffer;
  readonly canonicalBytes: Buffer;
  readonly parserId: SourceParserId;
  readonly parserVersion: number;
  readonly licensingClass: 'DECLARED_CC0';
  readonly warnings: readonly SourceParseWarning[];
  readonly permissionGeneration: number;
  readonly deletionGeneration: number;
  readonly retrievedAtMs: number;
  readonly publishedAtMs: number | null;
  readonly author: string | null;
  readonly publisher: string | null;
  readonly expiresAtMs: number;
  readonly provenanceGroupKey: string;
}

export interface WebSourceCommit {
  readonly outcome: 'COMMITTED' | 'REPLAYED';
  readonly sourceId: string;
  readonly sourceRevisionId: string;
  readonly evidenceId: string;
  readonly evidenceSpanIds: readonly string[];
  readonly contentSha256: string;
}

const MAX_WEB_EXCERPT_BYTES = 4 * 1024;
const MAX_WEB_EXCERPT_PARAGRAPHS = 5;

function webExcerpt(bytes: Buffer): Buffer {
  const paragraphs = paragraphBoundaries(bytes).slice(0, MAX_WEB_EXCERPT_PARAGRAPHS);
  const byteLimit = Math.min(MAX_WEB_EXCERPT_BYTES, paragraphs.at(-1)?.endByte ?? 0);
  let length = 0;
  let text = '';
  for (const character of bytes.toString('utf8')) {
    const size = Buffer.byteLength(character, 'utf8');
    if (length + size > byteLimit) break;
    text += character;
    length += size;
  }
  return Buffer.from(text, 'utf8');
}

/** Commits only already-parsed readable bytes into the canonical SourceEvidence owner. */
export class SourceWebCommitService {
  constructor(private readonly repository: SourceEvidenceRepository) {}

  sourcesForOperation(operationId: string) {
    return this.repository.findWebSourceReceiptsByOperation(operationId);
  }

  sourceForSource(sourceId: string) {
    return this.repository.findWebSourceReceiptBySourceId(sourceId, Date.now());
  }

  expiredTargets(nowMs: number, limit: number) {
    return this.repository.expiredWebSourceTargets(nowMs, limit);
  }

  commit(input: CommitReadableWebSourceInput): WebSourceCommit {
    const excerpt = webExcerpt(input.canonicalBytes);
    const contentSha256 = sourceDigest(excerpt);
    return this.repository.transact(() => {
      const result = this.repository.findExternalSearchResultForWebCommit(input.resultId);
      if (
        result === null ||
        result.operationId !== input.operationId ||
        result.userId !== input.userId ||
        result.canonicalUrl !== input.resultUrl ||
        result.publishedAtMs !== input.publishedAtMs ||
        result.provenanceGroupKey !== input.provenanceGroupKey ||
        excerpt.byteLength === 0 ||
        input.expiresAtMs <= input.retrievedAtMs
      )
        throw new SourceWebCommitConflict();

      const existingReceipt = this.repository.findWebSourceReceiptByResultId(input.resultId);
      if (existingReceipt !== null) {
        if (
          existingReceipt.operationId !== input.operationId ||
          existingReceipt.canonicalUrl !== input.canonicalUrl ||
          existingReceipt.contentSha256 !== contentSha256 ||
          existingReceipt.licensingClass !== input.licensingClass ||
          existingReceipt.provenanceGroupKey !== input.provenanceGroupKey
        )
          throw new SourceWebCommitConflict();
        const spans = this.repository.findSpansByEvidence(existingReceipt.evidenceId);
        return {
          outcome: 'REPLAYED',
          sourceId: existingReceipt.sourceId,
          sourceRevisionId: existingReceipt.sourceRevisionId,
          evidenceId: existingReceipt.evidenceId,
          evidenceSpanIds: spans.map((span) => span.evidenceSpanId),
          contentSha256,
        };
      }
      if (result.fetchState !== 'NOT_ATTEMPTED') throw new SourceWebCommitConflict();

      // A fetch has its own retention deadline. Re-fetching a URL must not
      // extend an older copy or make an expired copy delete the newer one.
      const source = this.repository.insertSource({
        userId: input.userId,
        sourceKind: 'WEB',
        stableOriginKey: stableOriginKey('WEB', [input.operationId, input.resultId]),
        originAgentId: null,
        connectorInstallationId: null,
        nativeSessionId: null,
        organization: { displayName: input.displayName, observedPathHint: null },
      });
      const contentId = this.repository.insertContentObject(contentSha256, excerpt);
      const revision = this.repository.insertRevision({
        sourceId: source.sourceId,
        parentSourceRevisionId: null,
        revisionSeq: 1,
        revisionKind: 'WEB_FETCH_V1',
        completeness: excerpt.byteLength === input.canonicalBytes.byteLength ? 'COMPLETE' : 'PARTIAL',
        origin: 'LIVE',
        contentId,
        cwdHint: null,
        nativeTurnId: null,
        permissionGeneration: input.permissionGeneration,
        deletionGenerationObserved: input.deletionGeneration,
        occurredAtMs: input.publishedAtMs,
        capturedAtMs: input.retrievedAtMs,
        committedAtMs: input.retrievedAtMs,
      });
      const evidence = this.repository.insertEvidence({
        sourceRevisionId: revision.sourceRevisionId,
        role: 'DOCUMENT',
        fragmentOrdinal: 0,
        agentRegistrationId: null,
        createdAtMs: input.retrievedAtMs,
      });
      const spans = this.repository.insertEvidenceSpans(
        paragraphBoundaries(excerpt).map((boundary) => ({
          evidenceId: evidence.evidenceId,
          startUtf8Byte: boundary.startByte,
          endUtf8Byte: boundary.endByte,
          quoteSha256: sourceDigest(excerpt.subarray(boundary.startByte, boundary.endByte)),
          lineStart: boundary.lineStart,
          lineEnd: boundary.lineEnd,
          createdAtMs: input.retrievedAtMs,
        })),
      );
      const primary = spans[0];
      if (primary === undefined) throw new SourceEvidenceSequenceInvalid('readable Web content cannot create an empty EvidenceSpan set');
      this.repository.exactQuoteIndex.recordWork({
        evidenceId: evidence.evidenceId,
        sourceRevisionId: revision.sourceRevisionId,
        createdAtMs: input.retrievedAtMs,
      });
      this.repository.insertSourceRepresentation({
        sourceRevisionId: revision.sourceRevisionId,
        parserId: input.parserId,
        parserVersion: input.parserVersion,
        inputByteLength: input.originalBytes.byteLength,
        inputSha256: sourceDigest(input.originalBytes),
        outputContentObjectId: contentId,
        outputSha256: contentSha256,
        warnings: input.warnings,
        createdAtMs: input.retrievedAtMs,
      });
      this.repository.insertWebSourceReceipt({
        operationId: input.operationId,
        resultId: input.resultId,
        sourceId: source.sourceId,
        sourceRevisionId: revision.sourceRevisionId,
        evidenceSpanId: primary.evidenceSpanId,
        canonicalUrl: input.canonicalUrl,
        retrievedAtMs: input.retrievedAtMs,
        publishedAtMs: input.publishedAtMs,
        author: input.author,
        publisher: input.publisher,
        contentSha256,
        licensingClass: input.licensingClass,
        expiresAtMs: input.expiresAtMs,
        provenanceGroupKey: input.provenanceGroupKey,
      });
      return {
        outcome: 'COMMITTED',
        sourceId: source.sourceId,
        sourceRevisionId: revision.sourceRevisionId,
        evidenceId: evidence.evidenceId,
        evidenceSpanIds: spans.map((span) => span.evidenceSpanId),
        contentSha256,
      };
    });
  }
}
