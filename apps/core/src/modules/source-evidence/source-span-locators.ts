import { z } from 'zod';

/**
 * Format-native coordinates for one EvidenceSpan of a parsed import (P2-01B).
 * The locator is structural metadata only — never canonical text — so it
 * survives content removal exactly like the span row it annotates. Kept in
 * its own module so the contract, the parser registry and the worker protocol
 * can share it without an import cycle.
 */
export const SourceSpanNativeLocatorSchema = z.discriminatedUnion('format', [
  z.object({ format: z.literal('pdf'), page: z.number().int().min(1) }).strict(),
  z.object({ format: z.literal('docx'), paragraph: z.number().int().min(1) }).strict(),
  z
    .object({
      format: z.literal('xlsx'),
      sheet: z.string().min(1).max(256),
      cell: z.string().min(1).max(16),
    })
    .strict(),
  z
    .object({
      format: z.literal('pptx'),
      slide: z.number().int().min(1),
      shape: z.string().min(1).max(256).optional(),
    })
    .strict(),
  z.object({ format: z.literal('html'), elementPath: z.string().min(1).max(1_024) }).strict(),
]);
export type SourceSpanNativeLocator = z.infer<typeof SourceSpanNativeLocatorSchema>;
