import { createHash } from 'node:crypto';
import type { CognitionExportRevision } from '../modules/cognition/cognition-persistence-contract.js';
import type { ExportEvidenceSpan } from '../modules/source-evidence/source-evidence-contract.js';

/**
 * Fixed-key-order canonical JSON (JCS-style): the export manifest's persisted
 * form and the independent-reopen comparison input.
 */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') {
    return JSON.stringify(value);
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new Error('manifest contains a non-finite number');
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (typeof value === 'object') {
    const object = value as Record<string, unknown>;
    return `{${Object.keys(object)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(object[key])}`)
      .join(',')}}`;
  }
  throw new Error('manifest contains an unsupported value');
}

export function sha256Hex(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

/**
 * Exported Markdown is read in terminals and editors: C0 (except the
 * whitespace \t \n \r), DEL and C1 controls — ESC included — are replaced
 * with U+FFFD so owner text can never smuggle terminal control sequences
 * into a published file.
 */
const CONTROL_CHARACTERS = /[\x00-\x08\x0B\x0C\x0E-\x1F\x7F-\x9F]/g;

function sanitizeText(value: string): string {
  return value.replace(CONTROL_CHARACTERS, '�');
}

/** Markdown field values are JSON-encoded so no content can close the block. */
function field(name: string, value: unknown): string {
  return `${name}: ${JSON.stringify(value)}`;
}

/**
 * One cognition file: a frontmatter-style field block followed by the
 * verbatim statement. Every field value is JSON-encoded, so a statement can
 * never forge or close the block, and the body may itself contain `---`.
 */
export function renderCognitionMarkdown(revision: CognitionExportRevision): string {
  const provenance = revision.provenanceRefs.map((ref) => [
    `  - ${field('evidenceSpanId', ref.evidenceSpanId)}`,
    `    ${field('sourceRevisionId', ref.sourceRevisionId)}`,
    `    ${field('linkRole', ref.linkRole)}`,
  ].join('\n'));
  const header = [
    '---',
    field('cognitionId', revision.cognitionId),
    field('revisionId', revision.revisionId),
    field('revisionNo', revision.revisionNo),
    field('type', revision.type),
    field('assertion', revision.assertion),
    field('uncertainty', revision.uncertainty),
    field('applicability', revision.applicability),
    field('allowedInfluence', revision.allowedInfluence),
    field('temporalValidity', revision.temporalValidity),
    field('revisionCreatedAtMs', revision.revisionCreatedAtMs),
    'provenance:',
    ...(provenance.length === 0 ? ['  []'] : provenance),
    '---',
    '',
  ].join('\n');
  return `${header}${sanitizeText(revision.statement)}\n`;
}

/** A code fence longer than any backtick run in the quote cannot be closed early. */
function quoteFence(quote: string): string {
  let longest = 0;
  for (const match of quote.matchAll(/`+/g)) {
    longest = Math.max(longest, match[0].length);
  }
  return '`'.repeat(Math.max(3, longest + 1));
}

/** One Source's exported spans: annotated metadata plus safely fenced quotes. */
export function renderSourceEvidenceMarkdown(sourceId: string, spans: readonly ExportEvidenceSpan[]): string {
  const sections = spans.map((span) => {
    const quote = sanitizeText(span.quote);
    const fence = quoteFence(quote);
    return [
      `## span ${span.evidenceSpanId}`,
      '',
      `- ${field('evidenceSpanId', span.evidenceSpanId)}`,
      `- ${field('sourceRevisionId', span.sourceRevisionId)}`,
      `- ${field('revisionSeq', span.revisionSeq)}`,
      `- ${field('role', span.role)}`,
      `- ${field('startUtf8Byte', span.startUtf8Byte)}`,
      `- ${field('endUtf8Byte', span.endUtf8Byte)}`,
      `- ${field('lineStart', span.lineStart)}`,
      `- ${field('lineEnd', span.lineEnd)}`,
      `- ${field('quoteSha256', span.quoteSha256)}`,
      `- ${field('nativeLocator', span.nativeLocator)}`,
      '',
      fence,
      quote,
      fence,
    ].join('\n');
  });
  return [
    '---',
    field('sourceId', sourceId),
    '---',
    '',
    sections.join('\n\n'),
    '',
  ].join('\n');
}
