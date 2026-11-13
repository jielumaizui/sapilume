import { performance } from 'node:perf_hooks';
import { scheduler } from 'node:timers/promises';
import {
  type FileImportReceipt,
  type IngestFileCommand,
  IngestFileCommandSchema,
  type PreparedFileIngestion,
  type SourceFileImportCommit,
} from './source-evidence-contract.js';
import type { SourceEvidenceRepository } from './source-evidence-persistence-contract.js';
import {
  paragraphBoundaries,
  SourceEvidenceSequenceInvalid,
  SourceEvidenceStateCorrupt,
  SourceFileImportConflict,
  SourceFileImportDeleted,
  SourceFileParserUnavailable,
  SourceFileRevisionConflict,
  sourceDigest,
  stableOriginKey,
} from './source-evidence-values.js';
import { type OfficeParsePort, SourceParserRegistry } from './source-parsers.js';

const SPAN_PREPARATION_SLICE_MS = 4;

async function prepareSpans(canonical: Buffer, canonicalDigest: string) {
  const boundaries = paragraphBoundaries(canonical);
  const spans = [];
  let sliceStartedAt = performance.now();
  for (let index = 0; index < boundaries.length; index += 1) {
    const boundary = boundaries[index]!;
    spans.push({
      startUtf8Byte: boundary.startByte,
      endUtf8Byte: boundary.endByte,
      quoteSha256:
        boundary.startByte === 0 && boundary.endByte === canonical.byteLength
          ? canonicalDigest
          : sourceDigest(canonical.subarray(boundary.startByte, boundary.endByte)),
      lineStart: boundary.lineStart,
      lineEnd: boundary.lineEnd,
    });
    // Yield for actual work, not paragraph count: cheap spans should not pay
    // repeated timer delays, while expensive spans must not wait for a batch.
    if (index + 1 < boundaries.length && performance.now() - sliceStartedAt >= SPAN_PREPARATION_SLICE_MS) {
      await scheduler.wait(0);
      sliceStartedAt = performance.now();
    }
  }
  return spans;
}

/** One transactional policy for FILE create, explicit update and durable replay. */
export class SourceFileCommitService {
  constructor(
    private readonly repository: SourceEvidenceRepository,
    private readonly officeParser: OfficeParsePort | null = null,
  ) {}

  async prepare(rawCommand: IngestFileCommand): Promise<PreparedFileIngestion> {
    const input = IngestFileCommandSchema.parse(rawCommand);
    const parser = SourceParserRegistry.resolve({
      fileName: input.fileName,
      declaredMimeType: input.declaredMimeType,
    });
    const parsed = await parser.parse(input.originalBytes, this.officeParser);
    const canonical = parsed.canonicalBytes;
    const canonicalDigest = sourceDigest(canonical);
    const canonicalSha256 = `sha256:${canonicalDigest}`;
    // IDENTITY only when the in-process parser preserved every byte; parsed
    // office formats always derive the canonical from the original bytes.
    const originalSha256 = parser.execution === 'IN_PROCESS' && parsed.warnings.length === 0 ? canonicalSha256 : `sha256:${sourceDigest(input.originalBytes)}`;
    const { originalBytes: _originalBytes, ...command } = input;
    const spans = await prepareSpans(canonical, canonicalDigest);
    if (parsed.nativeLocators !== null && parsed.nativeLocators.length !== spans.length) {
      // The worker contract is one locator per canonical paragraph block.
      throw new SourceFileParserUnavailable();
    }
    return {
      command: { ...command, canonicalBytes: canonical },
      parserId: parser.id,
      parserVersion: parser.version,
      originalSha256,
      originalByteLength: input.originalBytes.length,
      canonicalSha256,
      warnings: parsed.warnings,
      spans,
      nativeLocators: parsed.nativeLocators,
    };
  }

  commit(prepared: PreparedFileIngestion): SourceFileImportCommit {
    const input = prepared.command;
    const canonical = input.canonicalBytes;
    return this.repository.transact(() => {
      const existing = this.repository.findImportByRequestId(input.importRequestId);
      if (existing !== null) return this.replay(existing, prepared);

      const target = input.target;
      let source: NonNullable<ReturnType<SourceEvidenceRepository['findSourceById']>>;
      let parentSourceRevisionId: string | null;
      let revisionSeq: number;
      let fileOriginId: string;
      let revisionOrigin: 'LIVE' | 'PORTABLE_RESTORE';
      let portableOriginId: string | null;
      if (target === null) {
        fileOriginId = input.fileOriginId!;
        revisionOrigin = 'LIVE';
        portableOriginId = null;
        const origin = stableOriginKey('FILE', [fileOriginId]);
        if (
          this.repository.findSourceByStableOrigin({
            userId: input.userId,
            sourceKind: 'FILE',
            stableOriginKey: origin,
          }) !== null
        )
          throw new SourceFileImportConflict();
        source = this.repository.insertSource({
          conversationCaptureGeneration: 0,
          userId: input.userId,
          sourceKind: 'FILE',
          stableOriginKey: origin,
          originAgentId: null,
          connectorInstallationId: null,
          nativeSessionId: null,
          organization: {
            displayName: input.displayName,
            observedPathHint: null,
          },
        });
        parentSourceRevisionId = null;
        revisionSeq = 1;
      } else {
        const existingSource = this.repository.findSourceById(target.sourceId);
        const latest = existingSource === null ? null : this.repository.findLatestRevision(existingSource.sourceId);
        if (
          existingSource === null ||
          existingSource.userId !== input.userId ||
          existingSource.sourceKind !== 'FILE' ||
          existingSource.lifecycleState !== 'ACTIVE' ||
          latest?.sourceRevisionId !== target.expectedSourceRevisionId
        )
          throw new SourceFileRevisionConflict();
        source = existingSource;
        const provenance = this.repository.findFileUpdateProvenance(source.sourceId);
        if (provenance === null) throw new SourceEvidenceStateCorrupt();
        ({ fileOriginId, revisionOrigin, portableOriginId } = provenance);
        parentSourceRevisionId = latest.sourceRevisionId;
        revisionSeq = latest.revisionSeq + 1;
      }

      const contentId = this.repository.insertContentObject(prepared.canonicalSha256, canonical);
      const revision = this.repository.insertRevision({
        sourceId: source.sourceId,
        parentSourceRevisionId,
        revisionSeq,
        revisionKind: 'FILE_IMPORTED',
        completeness: 'COMPLETE',
        origin: revisionOrigin,
        portableOriginId,
        contentId,
        cwdHint: null,
        nativeTurnId: null,
        permissionGeneration: input.permissionGeneration,
        deletionGenerationObserved: 0,
        occurredAtMs: null,
        capturedAtMs: input.receivedAtMs,
        committedAtMs: input.receivedAtMs,
      });
      const evidence = this.repository.insertEvidence({
        sourceRevisionId: revision.sourceRevisionId,
        role: 'DOCUMENT',
        fragmentOrdinal: 0,
        agentRegistrationId: null,
        createdAtMs: input.receivedAtMs,
      });
      const spans = this.repository.insertEvidenceSpans(
        prepared.spans.map((span) => ({
          evidenceId: evidence.evidenceId,
          ...span,
          createdAtMs: input.receivedAtMs,
        })),
      );
      if (prepared.nativeLocators !== null) {
        // One locator row per span, index-aligned, in the same transaction.
        this.repository.insertSpanNativeLocators(
          spans.map((span, index) => ({
            evidenceSpanId: span.evidenceSpanId,
            locatorJson: JSON.stringify(prepared.nativeLocators![index]),
            createdAtMs: input.receivedAtMs,
          })),
        );
      }
      const primary = spans[0];
      if (primary === undefined) {
        throw new SourceEvidenceSequenceInvalid('empty files cannot create EvidenceSpan');
      }
      this.repository.exactQuoteIndex.recordWork({
        evidenceId: evidence.evidenceId,
        sourceRevisionId: revision.sourceRevisionId,
        createdAtMs: input.receivedAtMs,
      });
      this.repository.insertImportReceipt({
        importRequestId: input.importRequestId,
        userId: input.userId,
        sourceId: source.sourceId,
        sourceRevisionId: revision.sourceRevisionId,
        expectedSourceRevisionId: target?.expectedSourceRevisionId ?? null,
        evidenceId: evidence.evidenceId,
        primaryEvidenceSpanId: primary.evidenceSpanId,
        fileOriginId,
        mode: input.mode,
        originalSha256: prepared.originalSha256,
        canonicalSha256: prepared.canonicalSha256,
        distillationOperationId: null,
        createdAtMs: input.receivedAtMs,
      });
      this.repository.insertSourceRepresentation({
        sourceRevisionId: revision.sourceRevisionId,
        parserId: prepared.parserId,
        parserVersion: prepared.parserVersion,
        inputByteLength: prepared.originalByteLength,
        inputSha256: prepared.originalSha256,
        outputContentObjectId: contentId,
        outputSha256: prepared.canonicalSha256,
        warnings: prepared.warnings,
        createdAtMs: input.receivedAtMs,
      });
      return {
        outcome: 'COMMITTED',
        sourceId: source.sourceId,
        sourceRevisionId: revision.sourceRevisionId,
        evidenceId: evidence.evidenceId,
        evidenceSpanId: primary.evidenceSpanId,
        distillationOperationId: null,
      };
    });
  }

  private replay(receipt: FileImportReceipt, prepared: PreparedFileIngestion): SourceFileImportCommit {
    const input = prepared.command;
    const source = this.repository.findSourceById(receipt.sourceId);
    if (source === null) throw new SourceEvidenceStateCorrupt();
    if (source.lifecycleState !== 'ACTIVE' || receipt.sourceDeletedAtMs !== null) {
      throw new SourceFileImportDeleted();
    }
    const expectedSourceRevisionId = input.target?.expectedSourceRevisionId ?? null;
    if (
      receipt.userId !== input.userId ||
      receipt.mode !== input.mode ||
      receipt.originalSha256 !== prepared.originalSha256 ||
      receipt.canonicalSha256 !== prepared.canonicalSha256 ||
      receipt.expectedSourceRevisionId !== expectedSourceRevisionId ||
      (input.target === null && receipt.fileOriginId !== input.fileOriginId) ||
      (input.target !== null && receipt.sourceId !== input.target.sourceId)
    )
      throw new SourceFileImportConflict();
    return {
      outcome: 'REPLAYED',
      sourceId: receipt.sourceId,
      sourceRevisionId: receipt.sourceRevisionId,
      evidenceId: receipt.evidenceId,
      evidenceSpanId: receipt.primaryEvidenceSpanId,
      distillationOperationId: receipt.distillationOperationId,
    };
  }
}
