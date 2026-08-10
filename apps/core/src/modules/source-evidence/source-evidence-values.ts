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

export function paragraphBoundaries(text: string, canonical: Buffer): ParagraphBoundary[] {
  if (canonical.byteLength === 0) return [];
  const boundaries: ParagraphBoundary[] = [];
  const separator = /\r\n\r\n|\n\n/g;
  let charStart = 0;
  let byteStart = 0;
  let lineStart = 1;
  let match: RegExpExecArray | null;
  const append = (charEnd: number, separatorText: string | null): void => {
    const segment = text.slice(charStart, charEnd);
    const segmentBytes = Buffer.byteLength(segment, 'utf8');
    const byteEnd = byteStart + segmentBytes;
    const lineEnd = lineStart + (segment.match(/\n/g)?.length ?? 0);
    if (byteEnd > byteStart) boundaries.push({ startByte: byteStart, endByte: byteEnd, lineStart, lineEnd });
    if (separatorText !== null) {
      charStart = charEnd + separatorText.length;
      byteStart = byteEnd + Buffer.byteLength(separatorText, 'utf8');
      lineStart = lineEnd + (separatorText.match(/\n/g)?.length ?? 0);
    }
  };
  while ((match = separator.exec(text)) !== null) append(match.index, match[0]);
  append(text.length, null);
  return boundaries;
}
