import { createHash } from 'node:crypto';

export class SourceEvidenceStateCorrupt extends Error {
  readonly code = 'SOURCE_EVIDENCE_STATE_CORRUPT';
  constructor() {
    super('The authoritative SourceEvidence state is missing or invalid');
    this.name = 'SourceEvidenceStateCorrupt';
  }
}

export class SourceEvidenceTurnDeleted extends Error {
  readonly code = 'SOURCE_EVIDENCE_TURN_DELETED';
  constructor() {
    super('The canonical Source is no longer readable');
    this.name = 'SourceEvidenceTurnDeleted';
  }
}

export class SourceEvidenceSequenceInvalid extends Error {
  readonly code = 'SOURCE_EVIDENCE_SEQUENCE_INVALID';
  constructor(detail: string) {
    super(`SourceEvidence sequence is invalid: ${detail}`);
    this.name = 'SourceEvidenceSequenceInvalid';
  }
}

export class SourceEvidenceEventConflict extends Error {
  readonly code = 'SOURCE_EVENT_CONFLICT';
  constructor() {
    super('The SourceEvidence identity is already bound to different content');
    this.name = 'SourceEvidenceEventConflict';
  }
}

export class SourceEvidenceCaptureBackpressure extends Error {
  readonly code = 'CAPTURE_BACKPRESSURE';
  constructor() {
    super('The SourceEvidence connector inbox has reached its bounded capacity');
    this.name = 'SourceEvidenceCaptureBackpressure';
  }
}

export class SourceEvidenceReadInvalid extends Error {
  readonly code = 'SOURCE_EVIDENCE_READ_INVALID';
  constructor(detail: string) {
    super(`The SourceEvidence read request is invalid: ${detail}`);
    this.name = 'SourceEvidenceReadInvalid';
  }
}

export class SourceFileImportConflict extends Error {
  readonly code = 'IMPORT_REQUEST_CONFLICT';
  constructor() {
    super('The importRequestId is already bound to different facts');
    this.name = 'SourceFileImportConflict';
  }
}

export class SourceFileImportDeleted extends Error {
  readonly code = 'SOURCE_FILE_IMPORT_DELETED';
  constructor() {
    super('The importRequestId belongs to a deleted Source and cannot be replayed');
    this.name = 'SourceFileImportDeleted';
  }
}

export class SourceFileRevisionConflict extends Error {
  readonly code = 'SOURCE_FILE_REVISION_CONFLICT';
  constructor() {
    super('The FILE Source changed or is no longer active');
    this.name = 'SourceFileRevisionConflict';
  }
}

export class SourceWebCommitConflict extends Error {
  readonly code = 'WEB_SOURCE_COMMIT_CONFLICT';
  constructor() {
    super('The external search result cannot be committed as this Web Source');
    this.name = 'SourceWebCommitConflict';
  }
}

export class SourceFileImportInvalid extends Error {
  readonly code = 'SOURCE_FILE_IMPORT_INVALID';

  constructor(detail: string) {
    super(`The file import is invalid: ${detail}`);
    this.name = 'SourceFileImportInvalid';
  }
}

/** The file is structurally valid but holds nothing importable (e.g. a PDF without a text layer). */
export class SourceFileImportUnsupported extends Error {
  readonly code = 'SOURCE_FILE_UNSUPPORTED';

  constructor(readonly reasonCode: 'SOURCE_FILE_NO_TEXT_LAYER') {
    super(`The file cannot be imported: ${reasonCode}`);
    this.name = 'SourceFileImportUnsupported';
  }
}

/** No office parser worker could serve the parse (pool closing or crash-looped). */
export class SourceFileParserUnavailable extends Error {
  readonly code = 'SOURCE_FILE_PARSER_UNAVAILABLE';

  constructor(cause?: unknown) {
    super('The office file parser is unavailable', cause instanceof Error ? { cause } : undefined);
    this.name = 'SourceFileParserUnavailable';
  }
}

/** The office parser worker missed its request deadline and was terminated. */
export class SourceFileParseTimeout extends Error {
  readonly code = 'SOURCE_FILE_PARSE_TIMEOUT';

  constructor() {
    super('The office file parse exceeded its deadline');
    this.name = 'SourceFileParseTimeout';
  }
}

export class SourceOrganizationConflict extends Error {
  readonly code = 'SOURCE_ORGANIZATION_CONFLICT';
  constructor() {
    super('The Source organization changed before this command committed');
    this.name = 'SourceOrganizationConflict';
  }
}

export class SourceFolderConflict extends Error {
  readonly code = 'SOURCE_FOLDER_CONFLICT';
  constructor(detail = 'The SourceFolder changed or the requested hierarchy is invalid') {
    super(detail);
    this.name = 'SourceFolderConflict';
  }
}

export function assertSourceFolderAncestry(
  folderId: string | null,
  findFolder: (id: string) => { readonly parentFolderId: string | null } | null | undefined,
  forbiddenFolderId: string | null = null,
): void {
  const visited = new Set<string>();
  let cursor = folderId;
  while (cursor !== null) {
    if (cursor === forbiddenFolderId || visited.has(cursor)) throw new SourceFolderConflict('SourceFolder hierarchy cannot cycle');
    visited.add(cursor);
    const folder = findFolder(cursor);
    if (folder == null) throw new SourceFolderConflict('The parent SourceFolder does not exist');
    cursor = folder.parentFolderId;
  }
}

export class ExactQuoteTooShort extends Error {
  readonly code = 'EXACT_QUOTE_TOO_SHORT';
  constructor() {
    super('Exact quote targeting requires at least three Unicode scalar values');
    this.name = 'ExactQuoteTooShort';
  }
}

export class ExactQuoteIndexUnavailable extends Error {
  readonly code = 'EXACT_QUOTE_INDEX_UNAVAILABLE';
  constructor(readonly readiness: 'UPDATING' | 'FAILED') {
    super(`The exact quote index is ${readiness.toLowerCase()}`);
    this.name = 'ExactQuoteIndexUnavailable';
  }
}

export class ConfigurationStoreMissing extends Error {
  readonly code = 'CONFIGURATION_STORE_MISSING';
  constructor() {
    super('The configuration storage seam is not wired for SourceEvidence');
    this.name = 'ConfigurationStoreMissing';
  }
}

export interface ParagraphBoundary {
  readonly startByte: number;
  readonly endByte: number;
  readonly lineStart: number;
  readonly lineEnd: number;
}

export function sourceDigest(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

/** One-based end line for an entire text span; only LF advances a line. */
export function sourceTextLineCount(text: string): number {
  let count = 1;
  for (let newline = text.indexOf('\n'); newline !== -1; newline = text.indexOf('\n', newline + 1)) count += 1;
  return count;
}

export function unicodeScalarLength(value: string): number | null {
  let scalars = 0;
  for (let index = 0; index < value.length; index += 1) {
    const unit = value.charCodeAt(index);
    if (unit >= 0xd800 && unit <= 0xdbff) {
      if (index + 1 >= value.length) return null;
      const low = value.charCodeAt(index + 1);
      if (low < 0xdc00 || low > 0xdfff) return null;
      index += 1;
    } else if (unit >= 0xdc00 && unit <= 0xdfff) {
      return null;
    }
    scalars += 1;
  }
  return scalars;
}

export function stableOriginKey(kind: string, values: readonly string[]): Buffer {
  const fields = [kind, ...values].map((value) => Buffer.from(value, 'utf8'));
  const parts: Buffer[] = [];
  for (const field of fields) {
    const length = Buffer.allocUnsafe(4);
    length.writeUInt32BE(field.byteLength);
    parts.push(length, field);
  }
  return Buffer.concat(parts);
}

export function paragraphBoundaries(canonical: Buffer): ParagraphBoundary[] {
  if (canonical.byteLength === 0) return [];
  const boundaries: ParagraphBoundary[] = [];
  let byteStart = 0;
  let lineStart = 1;
  let lineBreaks = 0;
  const append = (byteEnd: number, separatorBytes: number): void => {
    const lineEnd = lineStart + lineBreaks;
    if (byteEnd > byteStart) boundaries.push({ startByte: byteStart, endByte: byteEnd, lineStart, lineEnd });
    if (separatorBytes > 0) {
      byteStart = byteEnd + separatorBytes;
      lineStart = lineEnd + 2;
      lineBreaks = 0;
    }
  };
  for (let searchFrom = 0; searchFrom < canonical.length; ) {
    const newline = canonical.indexOf(0x0a, searchFrom);
    if (newline < 0) break;
    const crlf = canonical[newline - 1] === 0x0d && canonical[newline + 1] === 0x0d && canonical[newline + 2] === 0x0a;
    const lf = canonical[newline + 1] === 0x0a;
    if (crlf || lf) {
      const separatorStart = crlf ? newline - 1 : newline;
      const separatorBytes = crlf ? 4 : 2;
      append(separatorStart, separatorBytes);
      searchFrom = separatorStart + separatorBytes;
    } else {
      lineBreaks += 1;
      searchFrom = newline + 1;
    }
  }
  append(canonical.length, 0);
  return boundaries;
}

export function sourceFolderName(value: string): string {
  const name = value.trim();
  if (name.length === 0 || Buffer.byteLength(name, 'utf8') > 512) {
    throw new SourceFolderConflict('Source folder and display names must be 1—512 UTF-8 bytes');
  }
  return name;
}
