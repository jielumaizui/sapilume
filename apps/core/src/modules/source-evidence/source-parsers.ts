import { isUtf8 } from 'node:buffer';
import type { SourceSpanNativeLocator } from './source-span-locators.js';
import { SourceFileImportInvalid, SourceFileParserUnavailable } from './source-evidence-values.js';
import { SOURCE_IMPORT_FORMATS, type OfficeParserId, type SourceImportFormat, type SourceParserId } from './source-import-formats.js';

export const SOURCE_PARSE_WARNING_UTF8_BOM_STRIPPED = 'UTF8_BOM_STRIPPED';
export const SOURCE_PARSE_WARNING_EXTERNAL_REFERENCE_SKIPPED = 'EXTERNAL_REFERENCE_SKIPPED';
export const SOURCE_PARSE_WARNING_HTML_FOREIGN_CHARSET = 'HTML_FOREIGN_CHARSET_IGNORED';
export type SourceParseWarning =
  | typeof SOURCE_PARSE_WARNING_UTF8_BOM_STRIPPED
  | typeof SOURCE_PARSE_WARNING_EXTERNAL_REFERENCE_SKIPPED
  | typeof SOURCE_PARSE_WARNING_HTML_FOREIGN_CHARSET;

export interface SourceParseResult {
  readonly canonicalBytes: Buffer;
  readonly warnings: readonly SourceParseWarning[];
  /**
   * One locator per canonical paragraph span, index-aligned; null for the
   * in-process text/markdown parsers.
   */
  readonly nativeLocators: readonly SourceSpanNativeLocator[] | null;
}

/**
 * The bounded Office worker seam implemented by the selected platform pool;
 * the main process never loads a parsing library itself.
 */
export interface OfficeParsePort {
  parse(parserId: OfficeParserId, originalBytes: Buffer): Promise<SourceParseResult>;
}

/**
 * One registered import format. parse validates the original bytes and derives
 * the canonical UTF-8 bytes; text/markdown preserve every other byte, office
 * formats derive the canonical text in the bounded worker.
 */
export interface SourceParser {
  readonly id: SourceParserId;
  readonly version: SourceImportFormat['parserVersion'];
  readonly fileExtensions: readonly string[];
  readonly mediaTypes: readonly string[];
  readonly execution: 'IN_PROCESS' | 'OFFICE_WORKER';
  parse(originalBytes: Buffer, office: OfficeParsePort | null): Promise<SourceParseResult>;
}

const UTF8_BOM = [0xef, 0xbb, 0xbf] as const;

function parseUtf8Text(originalBytes: Buffer): SourceParseResult {
  if (!isUtf8(originalBytes)) {
    throw new SourceFileImportInvalid('the file is not valid UTF-8');
  }
  if (originalBytes.length === 0) {
    throw new SourceFileImportInvalid('the file is empty');
  }
  const hasBom = originalBytes.length >= UTF8_BOM.length && UTF8_BOM.every((byte, index) => originalBytes[index] === byte);
  const canonicalBytes = hasBom ? originalBytes.subarray(UTF8_BOM.length) : originalBytes;
  if (canonicalBytes.length === 0) {
    throw new SourceFileImportInvalid('the file is empty after removing the UTF-8 BOM');
  }
  return {
    canonicalBytes,
    warnings: hasBom ? [SOURCE_PARSE_WARNING_UTF8_BOM_STRIPPED] : [],
    nativeLocators: null,
  };
}

async function parseInOfficeWorker(parserId: OfficeParserId, originalBytes: Buffer, office: OfficeParsePort | null): Promise<SourceParseResult> {
  if (office === null) throw new SourceFileParserUnavailable();
  return office.parse(parserId, originalBytes);
}

const parsers: readonly SourceParser[] = SOURCE_IMPORT_FORMATS.map((format) => ({
  id: format.parserId,
  version: format.parserVersion,
  fileExtensions: [format.fileExtension],
  mediaTypes: format.mediaTypes,
  execution: format.execution,
  parse:
    format.execution === 'IN_PROCESS'
      ? (originalBytes: Buffer) => Promise.resolve(parseUtf8Text(originalBytes))
      : (originalBytes: Buffer, office: OfficeParsePort | null) => parseInOfficeWorker(format.parserId as OfficeParserId, originalBytes, office),
}));
const parsersByExtension = new Map(parsers.flatMap((parser) => parser.fileExtensions.map((extension) => [extension, parser] as const)));

/**
 * Resolves the parser for one import candidate. The extension and the
 * declared media type must pair on one registered parser; anything else
 * (unknown extension, mismatched pair) is rejected before any byte is hashed.
 */
export const SourceParserRegistry = {
  resolve(input: { fileName: string; declaredMimeType: string }): SourceParser {
    const baseName = input.fileName.replaceAll('\\', '/').split('/').pop() ?? '';
    const extension = /\.([a-z0-9]+)$/i.exec(baseName)?.[1]?.toLowerCase();
    const declaredMime = input.declaredMimeType.split(';', 1)[0]?.trim().toLowerCase();
    const parser = extension === undefined ? undefined : parsersByExtension.get(extension);
    if (parser === undefined || !parser.mediaTypes.includes(declaredMime ?? '')) {
      const extensions = this.importFormats()
        .map((format) => `.${format.fileExtension}`)
        .join('/');
      throw new SourceFileImportInvalid(`only ${extensions} with a matching media type can be imported (got ${baseName} / ${declaredMime})`);
    }
    return parser;
  },
  importFormats(): readonly SourceImportFormat[] {
    return SOURCE_IMPORT_FORMATS;
  },
} as const;
