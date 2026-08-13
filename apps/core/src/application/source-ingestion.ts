import { randomUUID } from 'node:crypto';
import { scheduler } from 'node:timers/promises';
import { z } from 'zod';
import type {
  CaptureConversationCommand,
  FileImportTransformCode,
  SourceCommitResult,
} from '../modules/source-evidence/source-evidence-contract.js';
import type { SourceEvidence } from '../modules/source-evidence/source-evidence.js';
import { SourceFileImportInvalid } from '../modules/source-evidence/source-evidence-values.js';
import {
  SOURCE_PARSE_WARNING_UTF8_BOM_STRIPPED,
  SourceParserRegistry,
} from '../modules/source-evidence/source-parsers.js';

export const ImportManualFileCommandSchema = z
  .object({
    importRequestId: z.string().min(1).max(200),
    userId: z.string().min(1),
    mode: z.enum(['IMPORT_ONLY', 'IMPORT_AND_DISTILL']),
    fileName: z.string().min(1).max(512),
    declaredContentType: z.string().min(1).max(200),
    bytes: z.instanceof(Buffer),
    maxSizeBytes: z.number().int().min(1),
    target: z.object({
      sourceId: z.string().min(1),
      expectedSourceRevisionId: z.string().min(1),
    }).strict().nullable().default(null),
  })
  .strict();
export type ImportManualFileCommand = z.infer<typeof ImportManualFileCommandSchema>;

export interface SourceFileImportResult {
  readonly outcome: 'COMMITTED' | 'REPLAYED';
  readonly sourceId: string;
  readonly sourceRevisionId: string;
  readonly evidenceId: string;
  readonly evidenceSpanId: string;
  readonly mode: 'IMPORT_ONLY' | 'IMPORT_AND_DISTILL';
  /** IMPORT_AND_DISTILL: the real MODEL operation; acceptance never waits for it. */
  readonly distillationOperationId: string | null;
  readonly originalSha256: string;
  readonly originalByteLength: number;
  readonly canonicalSha256: string;
  readonly canonicalByteLength: number;
  readonly transformCode: FileImportTransformCode;
}

export class SourceFileTooLarge extends Error {
  readonly code = 'FILE_TOO_LARGE';

  constructor(readonly limitBytes: number) {
    super(`The file exceeds the current import limit of ${limitBytes} bytes`);
    this.name = 'SourceFileTooLarge';
  }
}

/** The file import coordination the composition root wires in. */
export interface FileImportDependencies {
  transact<T>(operation: () => T): T;
  grantFileImportUse(input: {
    readonly userId: string;
    readonly operationId: string;
  }): { readonly generation: number };
  /**
   * F1-06: IMPORT_AND_DISTILL enqueues the real chunked DISTILL operation on
   * the Cognition owner (same transaction as the Source commit); the file
   * never goes to the model whole.
   */
  enqueueDistillation: (input: {
    readonly sourceRevisionId: string;
  }) => string;
  /** Content-free terminal state read; SourceEvidence freezes it on replay. */
  readDistillationTerminalResult: (operationId: string) => string | null;
}

/**
 * Application command seam for source ingestion (F1-01, F1-02). The
 * LocalAgentGateway drains accepted ConnectorInbox events through this
 * application path instead of touching the SourceEvidence write entry
 * directly; the browser file import coordinates its operation-scoped grant
 * and the SourceEvidence commit here. The Module stays the only owner of
 * se_* state.
 */
export class SourceIngestion {
  constructor(
    private readonly sourceEvidence: SourceEvidence,
    private readonly fileImport: FileImportDependencies | null = null,
  ) {}

  /**
   * One accepted connector event becomes a global SourceRevision,
   * Evidence and exact UTF-8 EvidenceSpan. Replay returns the same Evidence
   * identity; a tombstoned turn is rejected by the owner.
   */
  captureAcceptedConversationEvent(command: CaptureConversationCommand): SourceCommitResult {
    return this.sourceEvidence.connectorCapture.capture(command);
  }

  /**
   * One user-selected file becomes a FILE Source. The click itself is
   * the authorization: an operation-scoped NEW_FILE_IMPORT grant is
   * created in the same transaction as the Source commit. Only the UTF-8
   * BOM is stripped; every other byte is preserved. The path is neither an
   * input nor an output of this command.
   */
  async importManualFile(rawCommand: unknown): Promise<SourceFileImportResult> {
    if (this.fileImport === null) {
      throw new Error('file import is not wired for this SourceIngestion');
    }
    const parsed = ImportManualFileCommandSchema.safeParse(rawCommand);
    if (!parsed.success) {
      throw new SourceFileImportInvalid(
        parsed.error.issues
          .map((issue) => `${issue.path.join('.')}: ${issue.message}`)
          .join('; '),
      );
    }
    const input = parsed.data;

    // The basename doubles as the display name; the parser registry owns the
    // extension/MIME pairing and every byte-level validation. Format pairing
    // is cheap metadata, so it is rejected here before the size check (the
    // same rejection order the pre-registry path had); prepare re-resolves
    // the parser when it parses the bytes.
    const baseName = input.fileName.replaceAll('\\', '/').split('/').pop() ?? '';
    if (Buffer.byteLength(baseName, 'utf8') > 512) {
      throw new SourceFileImportInvalid('the file name exceeds 512 UTF-8 bytes');
    }
    SourceParserRegistry.resolve({
      fileName: input.fileName,
      declaredMimeType: input.declaredContentType,
    });
    if (input.bytes.length > input.maxSizeBytes) {
      throw new SourceFileTooLarge(input.maxSizeBytes);
    }
    // Enter a timer turn between the HTTP byte-validation phase and the
    // SourceEvidence-owned parse/hash/span phase.
    await scheduler.wait(0);
    const fileImport = this.fileImport;
    const generatedFileOriginId = input.target === null ? randomUUID() : null;
    const prepared = await this.sourceEvidence.prepareFileIngestion({
      importRequestId: input.importRequestId,
      fileOriginId: generatedFileOriginId,
      permissionGeneration: 0,
      mode: input.mode,
      userId: input.userId,
      displayName: baseName,
      fileName: input.fileName,
      declaredMimeType: input.declaredContentType,
      originalBytes: input.bytes,
      target: input.target,
      receivedAtMs: Date.now(),
    });
    // Content facts only; the canonical text itself is never a result field.
    const parsedTransform = SourceParserRegistry.importFormats()
      .find((format) => format.parserId === prepared.parserId)?.parsedTransform === true;
    const facts = {
      originalSha256: prepared.originalSha256,
      originalByteLength: prepared.originalByteLength,
      canonicalSha256: prepared.canonicalSha256,
      canonicalByteLength: prepared.command.canonicalBytes.length,
      transformCode: (prepared.warnings.includes(SOURCE_PARSE_WARNING_UTF8_BOM_STRIPPED)
        ? 'UTF8_BOM_STRIPPED'
        : parsedTransform ? 'PARSED' : 'IDENTITY') as FileImportTransformCode,
    };
    return fileImport.transact(() => {
      const existing = this.sourceEvidence.findImportByRequestId(input.importRequestId);
      const permissionGeneration = existing === null
        ? fileImport.grantFileImportUse({
            userId: input.userId,
            operationId: input.importRequestId,
          }).generation
        : 0;
      const committed = this.sourceEvidence.commitPreparedFile({
        ...prepared,
        command: {
          ...prepared.command,
          fileOriginId: input.target === null
            ? existing?.fileOriginId ?? generatedFileOriginId
            : null,
          permissionGeneration,
        },
      });
      if (committed.outcome === 'REPLAYED') {
        if (committed.distillationOperationId !== null && existing?.terminalResult === null) {
          const terminalResult = fileImport.readDistillationTerminalResult(
            committed.distillationOperationId,
          );
          if (terminalResult !== null) {
            this.sourceEvidence.bindImportDistillationTerminalResult(
              input.importRequestId,
              committed.distillationOperationId,
              terminalResult,
            );
          }
        }
      }
      const distillationOperationId =
        committed.outcome === 'COMMITTED' && input.mode === 'IMPORT_AND_DISTILL'
          ? fileImport.enqueueDistillation({ sourceRevisionId: committed.sourceRevisionId })
          : committed.distillationOperationId;
      if (distillationOperationId !== null) {
        this.sourceEvidence.bindImportDistillationOperation(
          input.importRequestId,
          distillationOperationId,
        );
      }
      return {
        outcome: committed.outcome,
        sourceId: committed.sourceId,
        sourceRevisionId: committed.sourceRevisionId,
        evidenceId: committed.evidenceId,
        evidenceSpanId: committed.evidenceSpanId,
        mode: input.mode,
        distillationOperationId,
        ...facts,
      };
    });
  }
}
