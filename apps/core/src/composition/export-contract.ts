import { createHash } from 'node:crypto';
import { z } from 'zod';

import { EXPORT_ENUMERATION_MAX_PAGE } from '../modules/cognition/cognition-persistence-contract.js';
import { EXPORT_SPAN_READ_MAX_REFS } from '../modules/source-evidence/source-evidence-contract.js';

export const EXPORT_FORMAT_VERSION = 1;
export const EXPORT_PREVIEW_TTL_MS = 10 * 60 * 1000;
// The owner of each bound defines it: SourceEvidence owns the span-read
// batch, Cognition owns the enumeration page; the export pages at exactly
// those sizes so a preview and a run can never disagree on a bound.
export const EXPORT_EVIDENCE_BATCH = EXPORT_SPAN_READ_MAX_REFS;
/**
 * The cognition cap also bounds the preview-time refs array: each current
 * head contributes its own provenance refs, so preview memory stays
 * proportional to EXPORT_PREVIEW_MAX_COGNITIONS times a cognition's basis
 * count — a deliberate product bound, not an unbounded scan.
 */
export const EXPORT_PREVIEW_MAX_COGNITIONS = 50_000;
export const EXPORT_ENUMERATION_PAGE = EXPORT_ENUMERATION_MAX_PAGE;
export const EXPORT_FILE_OVERHEAD_BYTES = 1_024;
export const EXPORT_MANIFEST_ALLOWANCE_BYTES = 64 * 1024;
export const EXPORT_FREE_SPACE_MARGIN_BYTES = 64 * 1024 * 1024;
export const EXPORT_STAGING_NAME = /^\.sapilume-export-[a-f0-9-]+$/;
export const SAFE_FILE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/**
 * The export only ever renders Cognition and Evidence owner content, so
 * grant, binding, session and credential rows cannot enter it by
 * construction. This scan is deliberately a best-effort backstop, not a
 * confidentiality boundary: a user-authored statement that happens to
 * contain one of these shapes refuses publication, and a shape nobody lists
 * here passes. Terminal-control smuggling is handled separately at render
 * time (sanitizeText in export-render.ts strips C0/C1/ESC controls).
 */
export const FORBIDDEN_OUTPUT_PATTERNS: readonly RegExp[] = [
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\bsk-[A-Za-z0-9_-]{20,}\b/,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/,
];

export const ExportManifestFileSchema = z
  .object({
    path: z.string().min(1),
    sha256: z.string().regex(/^[a-f0-9]{64}$/),
    bytes: z.number().int().nonnegative(),
  })
  .strict();
export type ExportManifestFile = z.infer<typeof ExportManifestFileSchema>;

export const ExportManifestSchema = z
  .object({
    formatVersion: z.literal(EXPORT_FORMAT_VERSION),
    product: z.literal('sapilume'),
    installationId: z.string().min(1),
    previewId: z.string().min(1),
    exportOperationId: z.string().min(1),
    createdAtMs: z.number().int().nonnegative(),
    includeEvidence: z.boolean(),
    cutDigest: z.string().regex(/^[a-f0-9]{64}$/),
    cognitionCount: z.number().int().nonnegative(),
    evidenceSpanCount: z.number().int().nonnegative(),
    files: z.array(ExportManifestFileSchema),
  })
  .strict();
export type ExportManifest = z.infer<typeof ExportManifestSchema>;

export type ExportPreviewInvalidReason =
  | 'NOT_FOUND'
  | 'EXPIRED'
  | 'CONSUMED'
  | 'DRIFTED'
  | 'REQUEST_CONFLICT';

const PREVIEW_ERROR_CODES: Record<ExportPreviewInvalidReason, string> = {
  NOT_FOUND: 'EXPORT_PREVIEW_NOT_FOUND',
  EXPIRED: 'EXPORT_PREVIEW_EXPIRED',
  CONSUMED: 'EXPORT_PREVIEW_CONSUMED',
  DRIFTED: 'EXPORT_PREVIEW_DRIFTED',
  REQUEST_CONFLICT: 'EXPORT_PREVIEW_REQUEST_CONFLICT',
};

export class ExportPreviewInvalid extends Error {
  readonly code: string;
  constructor(readonly reason: ExportPreviewInvalidReason) {
    super(`The export preview is ${reason.toLowerCase().replace('_', ' ')}`);
    this.name = 'ExportPreviewInvalid';
    this.code = PREVIEW_ERROR_CODES[reason];
  }
}

export class ExportOperationInProgress extends Error {
  readonly code = 'EXPORT_OPERATION_IN_PROGRESS';
  constructor() {
    super('another human-readable export operation is already in progress');
    this.name = 'ExportOperationInProgress';
  }
}

export class ExportCancelled extends Error {
  readonly code = 'EXPORT_CANCELLED';
  constructor() {
    super('the human-readable export was cancelled');
    this.name = 'ExportCancelled';
  }
}

export class ExportDiskSpaceInsufficient extends Error {
  readonly code = 'EXPORT_DISK_SPACE_INSUFFICIENT';
  constructor(detail: string) {
    super(`export needs more free disk space: ${detail}`);
    this.name = 'ExportDiskSpaceInsufficient';
  }
}

export class ExportDestinationInvalid extends Error {
  readonly code = 'EXPORT_DESTINATION_INVALID';
  constructor(detail: string) {
    super(`export destination is invalid: ${detail}`);
    this.name = 'ExportDestinationInvalid';
  }
}

/** Reopen/tamper mismatch or a forbidden payload shape; never published. */
export class ExportIntegrityViolation extends Error {
  readonly code = 'EXPORT_INTEGRITY_VIOLATION';
  constructor(detail: string) {
    super(`export failed its independent verification: ${detail}`);
    this.name = 'ExportIntegrityViolation';
  }
}

/** The frozen owner cut moved underneath a running export; nothing publishes. */
export class ExportCutStale extends Error {
  readonly code = 'EXPORT_CUT_STALE';
  constructor() {
    super('the frozen export cut changed while the export was running');
    this.name = 'ExportCutStale';
  }
}

export class ExportPreviewTooLarge extends Error {
  readonly code = 'EXPORT_PREVIEW_TOO_LARGE';
  constructor() {
    super(`the export preview exceeds the ${EXPORT_PREVIEW_MAX_COGNITIONS} cognition safety cap`);
    this.name = 'ExportPreviewTooLarge';
  }
}

export interface ExportCutFacts {
  readonly sourceWatermark: number;
  readonly cognitionWatermark: number;
  readonly cognitionHeadDigest: string;
  readonly cognitionHeadCount: number;
  readonly deletionGeneration: number;
  readonly includeEvidence: boolean;
}

function lengthPrefixed(hash: ReturnType<typeof createHash>, value: string): void {
  const bytes = Buffer.from(value, 'utf8');
  const length = Buffer.allocUnsafe(4);
  length.writeUInt32BE(bytes.byteLength);
  hash.update(length).update(bytes);
}

/** The one canonical cut digest shared by preview, confirm and the publish fence. */
export function exportCutDigest(facts: ExportCutFacts): string {
  const hash = createHash('sha256');
  for (const value of [
    'sapilume-export-cut/v1',
    String(facts.sourceWatermark),
    String(facts.cognitionWatermark),
    facts.cognitionHeadDigest,
    String(facts.cognitionHeadCount),
    String(facts.deletionGeneration),
    facts.includeEvidence ? '1' : '0',
  ]) {
    lengthPrefixed(hash, value);
  }
  return hash.digest('hex');
}

/** Process-local tracker state; the last outcome stays observable until the next run. */
export type ExportOperationStatus =
  | { readonly state: 'IDLE' }
  | {
      readonly state: 'RUNNING';
      readonly phase: 'ENUMERATE' | 'WRITE' | 'VERIFY' | 'PUBLISH';
      readonly processedFiles: number;
      readonly exportOperationId: string;
      readonly startedAtMs: number;
      readonly updatedAtMs: number;
    }
  | {
      readonly state: 'COMPLETED';
      readonly exportOperationId: string;
      readonly path: string;
      readonly cognitionCount: number;
      readonly evidenceSpanCount: number;
      readonly sizeBytes: number;
      readonly finishedAtMs: number;
    }
  | {
      readonly state: 'FAILED';
      readonly exportOperationId: string;
      readonly code: string;
      readonly finishedAtMs: number;
    }
  | {
      readonly state: 'CANCELLED';
      readonly exportOperationId: string;
      readonly finishedAtMs: number;
    };

export interface ExportRunResult {
  readonly path: string;
  readonly exportOperationId: string;
  readonly cognitionCount: number;
  readonly evidenceSpanCount: number;
  readonly sizeBytes: number;
  readonly warning: string | null;
}

export interface ExportRunHandle {
  readonly exportOperationId: string;
  readonly completion: Promise<ExportRunResult>;
}
