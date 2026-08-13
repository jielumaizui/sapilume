import { isUtf8 } from 'node:buffer';
import { SourceFileImportInvalid } from './source-evidence-values.js';
import {
  SOURCE_IMPORT_FORMATS,
  type SourceImportFormat,
  type SourceParserId,
} from './source-import-formats.js';

export const SOURCE_PARSE_WARNING_UTF8_BOM_STRIPPED = 'UTF8_BOM_STRIPPED';
export type SourceParseWarning = typeof SOURCE_PARSE_WARNING_UTF8_BOM_STRIPPED;

export interface SourceParseResult {
  readonly canonicalBytes: Buffer;
  readonly warnings: readonly SourceParseWarning[];
}

/**
 * One registered import format. parse validates the original bytes and derives
 * the canonical UTF-8 bytes; every other byte is preserved.
 */
export interface SourceParser {
  readonly id: SourceParserId;
  readonly version: 1;
  readonly fileExtensions: readonly string[];
  readonly mediaTypes: readonly string[];
  parse(originalBytes: Buffer): SourceParseResult;
}

const UTF8_BOM = [0xef, 0xbb, 0xbf] as const;

function parseUtf8Text(originalBytes: Buffer): SourceParseResult {
  if (!isUtf8(originalBytes)) {
    throw new SourceFileImportInvalid('the file is not valid UTF-8');
  }
  if (originalBytes.length === 0) {
    throw new SourceFileImportInvalid('the file is empty');
  }
  const hasBom =
    originalBytes.length >= UTF8_BOM.length &&
    UTF8_BOM.every((byte, index) => originalBytes[index] === byte);
  const canonicalBytes = hasBom ? originalBytes.subarray(UTF8_BOM.length) : originalBytes;
  if (canonicalBytes.length === 0) {
    throw new SourceFileImportInvalid('the file is empty after removing the UTF-8 BOM');
  }
  return {
    canonicalBytes,
    warnings: hasBom ? [SOURCE_PARSE_WARNING_UTF8_BOM_STRIPPED] : [],
  };
}

const parseByParserId: Record<SourceParserId, (originalBytes: Buffer) => SourceParseResult> = {
  text: parseUtf8Text,
  markdown: parseUtf8Text,
};

const parsers: readonly SourceParser[] = SOURCE_IMPORT_FORMATS.map((format) => ({
  id: format.parserId,
  version: 1,
  fileExtensions: [format.fileExtension],
  mediaTypes: format.mediaTypes,
  parse: parseByParserId[format.parserId],
}));
const parsersByExtension = new Map(
  parsers.flatMap((parser) =>
    parser.fileExtensions.map((extension) => [extension, parser] as const)),
);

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
      const extensions = this.importFormats().map((format) => `.${format.fileExtension}`).join('/');
      throw new SourceFileImportInvalid(
        `only UTF-8 ${extensions} with a matching text media type can be imported (got ${baseName} / ${declaredMime})`,
      );
    }
    return parser;
  },
  importFormats(): readonly SourceImportFormat[] {
    return SOURCE_IMPORT_FORMATS;
  },
} as const;
