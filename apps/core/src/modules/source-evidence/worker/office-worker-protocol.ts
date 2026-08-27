import { z } from 'zod';
import { SourceSpanNativeLocatorSchema } from '../source-span-locators.js';

/**
 * Office parse worker protocol (P2-01B). File bytes never cross IPC: the main
 * side stages the original bytes into a bounded temp file, the worker writes
 * the canonical text and the locator sidecar into two more temp files, and
 * only paths, hashes, counts, warnings and the typed outcome ride the
 * channel. This module is shared by both sides and must not import a parsing
 * library.
 */
export const OFFICE_WORKER_IPC_MAX_BYTES = 64 * 1024;
export const OFFICE_WORKER_POOL_DEFAULT_SIZE = 1;
export const OFFICE_WORKER_POOL_MAX_SIZE = 2;
export const OFFICE_WORKER_DEADLINE_MS = 30_000;
export const OFFICE_WORKER_MEMORY_MB = 512;

/** Compile-time parser safety budgets; the worker enforces them verbatim. */
export const OFFICE_ZIP_MAX_ENTRIES = 10_000;
export const OFFICE_ZIP_MAX_RATIO = 100;
export const OFFICE_ZIP_MAX_DECOMPRESSED_BYTES = 256 * 1024 * 1024;
export const OFFICE_CANONICAL_MAX_BYTES = 64 * 1024 * 1024;
export const OFFICE_LOCATOR_MAX_BYTES = 64 * 1024 * 1024;
export const OFFICE_LOCATOR_MAX_COUNT = 1_000_000;

const WorkerIdSchema = z.string().min(1).max(256);
const TempPathSchema = z.string().min(1).max(1_024);

export const OfficeWorkerParserIdSchema = z.enum(['pdf', 'docx', 'xlsx', 'pptx', 'html']);
export type OfficeWorkerParserId = z.infer<typeof OfficeWorkerParserIdSchema>;

export const OfficeWorkerRequestSchema = z
  .object({
    kind: z.literal('PARSE'),
    requestId: WorkerIdSchema,
    generation: z.number().int().positive(),
    parserId: OfficeWorkerParserIdSchema,
    inputPath: TempPathSchema,
    outputPath: TempPathSchema,
    locatorPath: TempPathSchema,
    inputSha256: z.string().regex(/^[a-f0-9]{64}$/),
  })
  .strict();
export type OfficeWorkerRequest = z.infer<typeof OfficeWorkerRequestSchema>;

export const OfficeParseWarningSchema = z.enum(['EXTERNAL_REFERENCE_SKIPPED', 'HTML_FOREIGN_CHARSET_IGNORED']);
export type OfficeParseWarning = z.infer<typeof OfficeParseWarningSchema>;

export const OfficeWorkerResponseSchema = z.discriminatedUnion('outcome', [
  z
    .object({
      kind: z.literal('RESULT'),
      requestId: WorkerIdSchema,
      generation: z.number().int().positive(),
      outcome: z.literal('PARSED'),
      canonicalSha256: z.string().regex(/^[a-f0-9]{64}$/),
      canonicalByteLength: z.number().int().positive().max(OFFICE_CANONICAL_MAX_BYTES),
      locatorSha256: z.string().regex(/^[a-f0-9]{64}$/),
      locatorCount: z.number().int().positive().max(OFFICE_LOCATOR_MAX_COUNT),
      warnings: z.array(OfficeParseWarningSchema).max(8),
    })
    .strict(),
  z
    .object({
      kind: z.literal('RESULT'),
      requestId: WorkerIdSchema,
      generation: z.number().int().positive(),
      outcome: z.literal('INVALID'),
      errorCode: z.literal('SOURCE_FILE_IMPORT_INVALID'),
      detail: z.string().min(1).max(512),
    })
    .strict(),
  z
    .object({
      kind: z.literal('RESULT'),
      requestId: WorkerIdSchema,
      generation: z.number().int().positive(),
      outcome: z.literal('UNSUPPORTED'),
      errorCode: z.literal('SOURCE_FILE_NO_TEXT_LAYER'),
    })
    .strict(),
]);
export type OfficeWorkerResponse = z.infer<typeof OfficeWorkerResponseSchema>;

/** The locator sidecar is newline-delimited JSON, one locator per canonical span. */
export const OfficeLocatorLineSchema = SourceSpanNativeLocatorSchema;

/** One parsed logical block; exactly one canonical line and one locator. */
export interface OfficeCanonicalBlock {
  readonly text: string;
  readonly locator: z.infer<typeof SourceSpanNativeLocatorSchema>;
}

export type OfficeCanonicalAssembly =
  | {
      readonly outcome: 'OK';
      readonly canonical: Buffer;
      readonly locators: Buffer;
      readonly warnings: OfficeParseWarning[];
    }
  | { readonly outcome: 'EMPTY' }
  | { readonly outcome: 'TOO_LARGE' };

/**
 * The single canonical assembly point shared by the worker entry and test
 * doubles: blocks join with one blank line (so each block is exactly one
 * paragraph span), warnings dedupe, empty output and the 64 MiB budget are
 * typed outcomes instead of exceptions.
 */
export function assembleOfficeCanonical(blocks: readonly OfficeCanonicalBlock[], warnings: readonly OfficeParseWarning[]): OfficeCanonicalAssembly {
  if (blocks.length === 0) return { outcome: 'EMPTY' };
  const canonical = Buffer.from(blocks.map((block) => block.text).join('\n\n'), 'utf8');
  if (canonical.byteLength === 0) return { outcome: 'EMPTY' };
  if (canonical.byteLength > OFFICE_CANONICAL_MAX_BYTES) return { outcome: 'TOO_LARGE' };
  const locators = Buffer.from(blocks.map((block) => JSON.stringify(block.locator)).join('\n'), 'utf8');
  return { outcome: 'OK', canonical, locators, warnings: [...new Set(warnings)] };
}

export function ipcBytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value), 'utf8');
}
