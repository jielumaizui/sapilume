import { createHash, randomUUID } from 'node:crypto';
import { isUtf8 } from 'node:buffer';
import { scheduler } from 'node:timers/promises';
import { z } from 'zod';
import type {
  CaptureConversationCommand,
  SourceCommitResult,
} from '../modules/source-evidence/source-evidence-contract.js';
import type { SourceEvidence } from '../modules/source-evidence/source-evidence.js';

/** The extension/MIME contract: UTF-8 .txt/.md only (detailed design §7.4). */
const EXTENSION_MIME_WHITELIST: Readonly<Record<string, readonly string[]>> = {
  txt: ['text/plain'],
  md: ['text/markdown', 'text/plain'],
};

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
  readonly transformCode: 'IDENTITY' | 'UTF8_BOM_STRIPPED';
}

export class SourceFileImportInvalid extends Error {
  readonly code = 'SOURCE_FILE_IMPORT_INVALID';

  constructor(detail: string) {
    super(`The file import is invalid: ${detail}`);
    this.name = 'SourceFileImportInvalid';
  }
}

export class SourceFileTooLarge extends Error {
  readonly code = 'FILE_TOO_LARGE';

  constructor(readonly limitBytes: number) {
    super(`The file exceeds the current import limit of ${limitBytes} bytes`);
    this.name = 'SourceFileTooLarge';
  }
}

const UTF8_BOM = [0xef, 0xbb, 0xbf] as const;

function sha256Hex(bytes: Buffer): string {
  return `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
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

    // The basename's extension and the declared MIME must agree; anything
    // else (including a mismatched pair) is rejected before any byte read.
    const baseName = input.fileName.replaceAll('\\', '/').split('/').pop() ?? '';
    if (Buffer.byteLength(baseName, 'utf8') > 512) {
      throw new SourceFileImportInvalid('the file name exceeds 512 UTF-8 bytes');
    }
    const extension = /\.([a-z0-9]+)$/i.exec(baseName)?.[1]?.toLowerCase();
    const declaredMime = input.declaredContentType.split(';', 1)[0]?.trim().toLowerCase();
    const allowedMimes = extension === undefined ? undefined : EXTENSION_MIME_WHITELIST[extension];
    if (allowedMimes === undefined || !allowedMimes.includes(declaredMime ?? '')) {
      throw new SourceFileImportInvalid(
        `only UTF-8 .txt/.md with a matching text media type can be imported (got ${baseName} / ${declaredMime})`,
      );
    }
    if (input.bytes.length > input.maxSizeBytes) {
      throw new SourceFileTooLarge(input.maxSizeBytes);
    }
    if (!isUtf8(input.bytes)) {
      throw new SourceFileImportInvalid('the file is not valid UTF-8');
    }
    if (input.bytes.length === 0) {
      throw new SourceFileImportInvalid('the file is empty');
    }

    const hasBom =
      input.bytes.length >= UTF8_BOM.length &&
      UTF8_BOM.every((byte, index) => input.bytes[index] === byte);
    const canonical = hasBom ? input.bytes.subarray(UTF8_BOM.length) : input.bytes;
    if (canonical.length === 0) {
      throw new SourceFileImportInvalid('the file is empty after removing the UTF-8 BOM');
    }
    // Content facts only; the canonical text itself is never a result field.
    const facts = {
      originalSha256: sha256Hex(input.bytes),
      originalByteLength: input.bytes.length,
      canonicalSha256: sha256Hex(canonical),
      canonicalByteLength: canonical.length,
      transformCode: (hasBom ? 'UTF8_BOM_STRIPPED' : 'IDENTITY') as
        | 'UTF8_BOM_STRIPPED'
        | 'IDENTITY',
    };
    // Multipart collection, validation and hashing are one bounded CPU phase.
    // Yield before SourceEvidence performs its independent owner validation so
    // a 10 MiB import does not monopolize the loopback Core event loop.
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
      originalSha256: facts.originalSha256,
      canonicalSha256: facts.canonicalSha256,
      canonicalBytes: canonical,
      target: input.target,
      receivedAtMs: Date.now(),
    });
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
