import { isUtf8 } from 'node:buffer';
import { XMLParser } from 'fast-xml-parser';
import JSZip from 'jszip';
import { parseHTML } from 'linkedom';
import type { SourceSpanNativeLocator } from '../source-span-locators.js';
import {
  OFFICE_ZIP_MAX_DECOMPRESSED_BYTES,
  OFFICE_ZIP_MAX_ENTRIES,
  OFFICE_ZIP_MAX_RATIO,
  type OfficeParseWarning,
  type OfficeWorkerParserId,
} from './office-worker-protocol.js';

/** The uploaded bytes are malformed for the declared format (typed INVALID). */
export class OfficeParseInvalid extends Error {
  constructor(readonly detail: string) {
    super(detail);
    this.name = 'OfficeParseInvalid';
  }
}

/** The file is valid but carries no extractable text (typed UNSUPPORTED). */
export class OfficeParseNoTextLayer extends Error {
  constructor() {
    super('SOURCE_FILE_NO_TEXT_LAYER');
    this.name = 'OfficeParseNoTextLayer';
  }
}

export interface OfficeTextBlock {
  readonly text: string;
  readonly locator: SourceSpanNativeLocator;
}

export interface OfficeParseBlocks {
  readonly blocks: readonly OfficeTextBlock[];
  readonly warnings: readonly OfficeParseWarning[];
}

/** One canonical line: whitespace collapsed, well-formed UTF-8, never empty. */
function normalizeBlockText(value: string): string {
  return value
    .replace(/(?:[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?:^|[^\uD800-\uDBFF])([\uDC00-\uDFFF]))/g, '\uFFFD')
    .replace(/\s+/g, ' ')
    .trim();
}

const NESTED_ARCHIVE_EXTENSIONS = new Set(['zip', 'docx', 'docm', 'xlsx', 'xlsm', 'pptx', 'pptm', 'jar', 'war', 'apk', 'epub']);

interface ZipEntryFacts {
  readonly name: string;
  readonly compressedSize: number;
  readonly uncompressedSize: number;
}

interface ZipEntryChunkStream {
  on(event: 'data', callback: (chunk: Uint8Array) => void): this;
  on(event: 'end', callback: () => void): this;
  on(event: 'error', callback: (error: Error) => void): this;
  resume(): this;
  readonly _worker: { error(error: Error): boolean };
}

export class OfficeZipEntryChunkAccumulator {
  private readonly chunks: Buffer[] = [];
  private entryBytes = 0;

  constructor(private totalBytes: number) {
    if (!Number.isSafeInteger(totalBytes) || totalBytes < 0 || totalBytes > OFFICE_ZIP_MAX_DECOMPRESSED_BYTES) {
      throw new OfficeParseInvalid('the archive exceeds the real decompressed size budget');
    }
  }

  push(chunk: Uint8Array): void {
    if (chunk.byteLength > OFFICE_ZIP_MAX_DECOMPRESSED_BYTES - this.totalBytes) {
      throw new OfficeParseInvalid('the archive exceeds the real decompressed size budget');
    }
    this.totalBytes += chunk.byteLength;
    this.entryBytes += chunk.byteLength;
    this.chunks.push(Buffer.from(chunk));
  }

  finish(name: string, declaredBytes: number): { readonly bytes: Buffer; readonly totalBytes: number } {
    if (this.entryBytes !== declaredBytes) {
      throw new OfficeParseInvalid(`entry ${name} declared size does not match its inflated content`);
    }
    return { bytes: Buffer.concat(this.chunks, this.entryBytes), totalBytes: this.totalBytes };
  }
}

function inflateEntry(
  file: JSZip.JSZipObject,
  name: string,
  declaredBytes: number,
  alreadyInflatedBytes: number,
): Promise<{ readonly bytes: Buffer; readonly totalBytes: number }> {
  const accumulator = new OfficeZipEntryChunkAccumulator(alreadyInflatedBytes);
  const stream = (
    file as unknown as {
      internalStream(type: 'uint8array'): ZipEntryChunkStream;
    }
  ).internalStream('uint8array');
  return new Promise((resolve, reject) => {
    let settled = false;
    const rejectOnce = (error: Error): void => {
      if (settled) return;
      settled = true;
      reject(error);
    };
    stream
      .on('data', (chunk) => {
        if (settled) return;
        try {
          accumulator.push(chunk);
        } catch (error) {
          const failure = error instanceof Error ? error : new Error(String(error));
          settled = true;
          stream._worker.error(failure);
          reject(failure);
        }
      })
      .on('error', rejectOnce)
      .on('end', () => {
        if (settled) return;
        try {
          const result = accumulator.finish(name, declaredBytes);
          settled = true;
          resolve(result);
        } catch (error) {
          rejectOnce(error instanceof Error ? error : new Error(String(error)));
        }
      })
      .resume();
  });
}

/**
 * Opens an OOXML zip under the fixed safety budgets. Entry count, per-entry
 * and total decompressed sizes and the aggregate ratio are enforced from
 * central-directory metadata before any entry is inflated; nested archives
 * are rejected outright. Because central-directory sizes are attacker
 * controlled, readEntryText additionally accumulates the real inflated bytes
 * and rejects the archive the moment the actual total crosses the budget.
 */
async function openOoxmlZip(bytes: Buffer): Promise<{
  entries: ZipEntryFacts[];
  readEntryText: (name: string) => Promise<string>;
}> {
  let zip: JSZip;
  try {
    zip = await JSZip.loadAsync(bytes);
  } catch {
    throw new OfficeParseInvalid('the file is not a readable OOXML zip archive');
  }
  const entries: ZipEntryFacts[] = [];
  let totalCompressed = 0;
  let totalUncompressed = 0;
  for (const [name, file] of Object.entries(zip.files)) {
    if (file.dir) continue;
    const extension = /\.([a-z0-9]+)$/i.exec(name)?.[1]?.toLowerCase() ?? '';
    if (NESTED_ARCHIVE_EXTENSIONS.has(extension)) {
      throw new OfficeParseInvalid(`nested archive entries are rejected (${name})`);
    }
    const data = (
      file as unknown as {
        _data?: { compressedSize?: unknown; uncompressedSize?: unknown };
      }
    )._data;
    const compressedSize = typeof data?.compressedSize === 'number' ? data.compressedSize : 0;
    const uncompressedSize = typeof data?.uncompressedSize === 'number' ? data.uncompressedSize : 0;
    entries.push({ name, compressedSize, uncompressedSize });
    totalCompressed += compressedSize;
    totalUncompressed += uncompressedSize;
  }
  if (entries.length > OFFICE_ZIP_MAX_ENTRIES) {
    throw new OfficeParseInvalid(`the archive exceeds ${OFFICE_ZIP_MAX_ENTRIES} entries`);
  }
  if (totalUncompressed > OFFICE_ZIP_MAX_DECOMPRESSED_BYTES) {
    throw new OfficeParseInvalid('the archive exceeds the decompressed size budget');
  }
  if (
    entries.some((entry) => entry.uncompressedSize > OFFICE_ZIP_MAX_DECOMPRESSED_BYTES) ||
    totalUncompressed > Math.max(1, totalCompressed) * OFFICE_ZIP_MAX_RATIO
  ) {
    throw new OfficeParseInvalid('the archive exceeds the decompression ratio budget');
  }
  let actualDecompressed = 0;
  const declaredByName = new Map(entries.map((entry) => [entry.name, entry.uncompressedSize] as const));
  const readEntryText = async (name: string): Promise<string> => {
    const file = zip.file(name);
    if (file === null) throw new OfficeParseInvalid(`the archive is missing ${name}`);
    const declared = declaredByName.get(name);
    if (declared === undefined) throw new OfficeParseInvalid(`the archive has no size metadata for ${name}`);
    let inflated: Buffer;
    try {
      const result = await inflateEntry(file, name, declared, actualDecompressed);
      inflated = result.bytes;
      actualDecompressed = result.totalBytes;
    } catch (error) {
      if (error instanceof OfficeParseInvalid) throw error;
      throw new OfficeParseInvalid(`entry ${name} could not be inflated`);
    }
    if (!isUtf8(inflated)) {
      throw new OfficeParseInvalid(`entry ${name} is not valid UTF-8`);
    }
    return inflated.toString('utf8');
  };
  return { entries, readEntryText };
}

// ---------------------------------------------------------------------------
// Minimal ordered-XML traversal over fast-xml-parser preserveOrder output.
// ---------------------------------------------------------------------------

interface XmlElement {
  readonly tag: string;
  readonly children: readonly XmlNode[];
  readonly attributes: Readonly<Record<string, string>>;
}
type XmlNode = XmlElement | { readonly text: string };

function isTextNode(node: Record<string, unknown>): node is { '#text': string } {
  return typeof node['#text'] === 'string';
}

function toXmlNodes(value: unknown): XmlNode[] {
  if (!Array.isArray(value)) return [];
  const nodes: XmlNode[] = [];
  for (const item of value as Record<string, unknown>[]) {
    if (item === null || typeof item !== 'object') continue;
    if (isTextNode(item)) {
      nodes.push({ text: item['#text'] });
      continue;
    }
    for (const [tag, children] of Object.entries(item)) {
      if (tag === ':@') continue;
      const rawAttributes = item[':@'];
      const attributes: Record<string, string> = {};
      if (rawAttributes !== null && typeof rawAttributes === 'object') {
        for (const [key, attributeValue] of Object.entries(rawAttributes)) {
          attributes[key.replace(/^@_/, '')] = String(attributeValue);
        }
      }
      nodes.push({ tag, children: toXmlNodes(children), attributes });
    }
  }
  return nodes;
}

function parseXml(xml: string, entryName: string): XmlNode[] {
  const parser = new XMLParser({
    preserveOrder: true,
    ignoreAttributes: false,
    attributeNamePrefix: '@_',
    parseTagValue: false,
    parseAttributeValue: false,
    processEntities: true,
    // Preserve the locked parser policy; its stack check accepts 101 total tags.
    maxNestedTags: 100,
  });
  try {
    return toXmlNodes(parser.parse(xml));
  } catch (error) {
    if (error instanceof Error && error.message === 'Maximum nested tags exceeded') {
      throw new OfficeParseInvalid(`entry ${entryName} exceeds the XML nesting limit`);
    }
    throw new OfficeParseInvalid(`entry ${entryName} is not well-formed XML`);
  }
}

function localName(tag: string): string {
  const colon = tag.indexOf(':');
  return colon < 0 ? tag : tag.slice(colon + 1);
}

function* descendants(node: XmlNode, tag: string): Generator<XmlElement> {
  if ('text' in node) return;
  if (localName(node.tag) === tag) yield node;
  for (const child of node.children) yield* descendants(child, tag);
}

function textOf(node: XmlNode, tag: string): string {
  let out = '';
  const visit = (current: XmlNode): void => {
    if ('text' in current) return;
    if (localName(current.tag) === tag) {
      for (const child of current.children) if ('text' in child) out += child.text;
      return;
    }
    for (const child of current.children) visit(child);
  };
  visit(node);
  return out;
}

function requireEntry(names: readonly string[], wanted: string): string {
  const found = names.find((name) => name === wanted || name.endsWith(`/${wanted}`));
  if (found === undefined) throw new OfficeParseInvalid(`the archive is missing ${wanted}`);
  return found;
}

interface OoxmlRelationship {
  readonly id: string;
  readonly target: string;
  readonly external: boolean;
}

async function readRelationships(readEntryText: (name: string) => Promise<string>, names: readonly string[], relsName: string): Promise<OoxmlRelationship[]> {
  const found = names.find((name) => name === relsName || name.endsWith(`/${relsName}`));
  if (found === undefined) return [];
  const nodes = parseXml(await readEntryText(found), found);
  const relationships: OoxmlRelationship[] = [];
  for (const relationship of descendants({ tag: '', children: nodes, attributes: {} }, 'Relationship')) {
    const id = relationship.attributes.Id ?? '';
    const target = relationship.attributes.Target ?? '';
    if (id.length === 0) continue;
    relationships.push({
      id,
      target,
      external: relationship.attributes.TargetMode === 'External',
    });
  }
  return relationships;
}

function resolvePart(baseDir: string, target: string): string {
  if (target.startsWith('/')) return target.slice(1);
  const parts = [...baseDir.split('/').filter(Boolean), ...target.split('/')];
  const resolved: string[] = [];
  for (const part of parts) {
    if (part === '' || part === '.') continue;
    if (part === '..') resolved.pop();
    else resolved.push(part);
  }
  return resolved.join('/');
}

// ---------------------------------------------------------------------------
// DOCX
// ---------------------------------------------------------------------------

async function parseDocx(bytes: Buffer): Promise<OfficeParseBlocks> {
  const { entries, readEntryText } = await openOoxmlZip(bytes);
  const names = entries.map((entry) => entry.name);
  const warnings = await collectExternalWarnings(readEntryText, names);
  const documentName = requireEntry(names, 'word/document.xml');
  const nodes = parseXml(await readEntryText(documentName), documentName);
  const blocks: OfficeTextBlock[] = [];
  let paragraph = 0;
  for (const paragraphNode of descendants({ tag: '', children: nodes, attributes: {} }, 'p')) {
    paragraph += 1;
    const text = normalizeBlockText(textOf(paragraphNode, 't'));
    if (text.length === 0) continue;
    blocks.push({ text, locator: { format: 'docx', paragraph } });
  }
  return { blocks, warnings };
}

// ---------------------------------------------------------------------------
// XLSX
// ---------------------------------------------------------------------------

async function parseXlsx(bytes: Buffer): Promise<OfficeParseBlocks> {
  const { entries, readEntryText } = await openOoxmlZip(bytes);
  const names = entries.map((entry) => entry.name);
  const warnings = await collectExternalWarnings(readEntryText, names);

  const workbookName = requireEntry(names, 'xl/workbook.xml');
  const workbook = parseXml(await readEntryText(workbookName), workbookName);
  const relationships = await readRelationships(readEntryText, names, 'xl/_rels/workbook.xml.rels');
  const targetsById = new Map(
    relationships.filter((relationship) => !relationship.external).map((relationship) => [relationship.id, resolvePart('xl', relationship.target)] as const),
  );

  const sharedStrings: string[] = [];
  const sharedName = names.find((name) => name === 'xl/sharedStrings.xml');
  if (sharedName !== undefined) {
    const shared = parseXml(await readEntryText(sharedName), sharedName);
    for (const si of descendants({ tag: '', children: shared, attributes: {} }, 'si')) {
      sharedStrings.push(textOf(si, 't'));
    }
  }

  const blocks: OfficeTextBlock[] = [];
  for (const sheet of descendants({ tag: '', children: workbook, attributes: {} }, 'sheet')) {
    const sheetName = sheet.attributes.name ?? '';
    const relationId = sheet.attributes['r:id'] ?? '';
    const target = targetsById.get(relationId);
    if (sheetName.length === 0 || target === undefined || !names.includes(target)) continue;
    const sheetXml = parseXml(await readEntryText(target), target);
    for (const cell of descendants({ tag: '', children: sheetXml, attributes: {} }, 'c')) {
      const reference = cell.attributes.r ?? '';
      const kind = cell.attributes.t ?? 'n';
      let raw = '';
      if (kind === 's') {
        const index = Number(textOf(cell, 'v'));
        raw = Number.isInteger(index) ? (sharedStrings[index] ?? '') : '';
      } else if (kind === 'inlineStr') {
        raw = textOf(cell, 't');
      } else {
        raw = textOf(cell, 'v');
      }
      const text = normalizeBlockText(raw);
      if (text.length === 0 || reference.length === 0) continue;
      blocks.push({ text, locator: { format: 'xlsx', sheet: sheetName, cell: reference } });
    }
  }
  return { blocks, warnings };
}

// ---------------------------------------------------------------------------
// PPTX
// ---------------------------------------------------------------------------

async function parsePptx(bytes: Buffer): Promise<OfficeParseBlocks> {
  const { entries, readEntryText } = await openOoxmlZip(bytes);
  const names = entries.map((entry) => entry.name);
  const warnings = await collectExternalWarnings(readEntryText, names);

  const presentationName = requireEntry(names, 'ppt/presentation.xml');
  const presentation = parseXml(await readEntryText(presentationName), presentationName);
  const relationships = await readRelationships(readEntryText, names, 'ppt/_rels/presentation.xml.rels');
  const targetsById = new Map(
    relationships.filter((relationship) => !relationship.external).map((relationship) => [relationship.id, resolvePart('ppt', relationship.target)] as const),
  );

  const slideTargets: string[] = [];
  for (const slideId of descendants({ tag: '', children: presentation, attributes: {} }, 'sldId')) {
    const target = targetsById.get(slideId.attributes['r:id'] ?? '');
    if (target !== undefined && names.includes(target)) slideTargets.push(target);
  }

  const blocks: OfficeTextBlock[] = [];
  for (const [index, target] of slideTargets.entries()) {
    const slide = parseXml(await readEntryText(target), target);
    for (const shape of descendants({ tag: '', children: slide, attributes: {} }, 'sp')) {
      const text = normalizeBlockText(textOf(shape, 't'));
      if (text.length === 0) continue;
      const shapeName = [...descendants(shape, 'cNvPr')][0]?.attributes.name;
      blocks.push({
        text,
        locator: {
          format: 'pptx',
          slide: index + 1,
          ...(shapeName === undefined || shapeName.length === 0 ? {} : { shape: shapeName }),
        },
      });
    }
  }
  return { blocks, warnings };
}

async function collectExternalWarnings(readEntryText: (name: string) => Promise<string>, names: readonly string[]): Promise<OfficeParseWarning[]> {
  for (const name of names) {
    if (!name.endsWith('.rels')) continue;
    const relationships = await readRelationships(readEntryText, names, name);
    if (relationships.some((relationship) => relationship.external)) {
      return ['EXTERNAL_REFERENCE_SKIPPED'];
    }
  }
  return [];
}

// ---------------------------------------------------------------------------
// HTML
// ---------------------------------------------------------------------------

const HTML_SKIP_TAGS = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'HEAD']);
const HTML_BLOCK_TAGS = new Set([
  'ADDRESS',
  'ARTICLE',
  'ASIDE',
  'BLOCKQUOTE',
  'DD',
  'DIV',
  'DL',
  'DT',
  'FIELDSET',
  'FIGCAPTION',
  'FIGURE',
  'FOOTER',
  'FORM',
  'H1',
  'H2',
  'H3',
  'H4',
  'H5',
  'H6',
  'HEADER',
  'HR',
  'LI',
  'MAIN',
  'NAV',
  'OL',
  'P',
  'PRE',
  'SECTION',
  'TABLE',
  'TD',
  'TH',
  'TR',
  'UL',
  'TITLE',
]);

interface HtmlLikeElement {
  readonly tagName: string;
  readonly textContent: string | null;
  readonly childNodes: ArrayLike<{
    readonly nodeType: number;
    readonly textContent: string | null;
    readonly tagName?: string;
    readonly children?: ArrayLike<HtmlLikeElement>;
  }>;
  readonly children: ArrayLike<HtmlLikeElement>;
}

function hasBlockDescendant(element: HtmlLikeElement): boolean {
  const stack = [{ children: element.children, next: 0 }];
  while (stack.length > 0) {
    const frame = stack.at(-1)!;
    const child = frame.children[frame.next++];
    if (child === undefined) {
      stack.pop();
    } else {
      if (HTML_SKIP_TAGS.has(child.tagName)) continue;
      if (HTML_BLOCK_TAGS.has(child.tagName)) return true;
      stack.push({ children: child.children, next: 0 });
    }
  }
  return false;
}

interface HtmlElementPath {
  readonly parent: HtmlElementPath | null;
  readonly segment: string;
}

function htmlElementPath(path: HtmlElementPath): string {
  const segments: string[] = [];
  for (let current: HtmlElementPath | null = path; current !== null; current = current.parent) segments.push(current.segment);
  return segments.reverse().join('/');
}

function visibleHtmlText(element: HtmlLikeElement): string {
  const pieces: string[] = [];
  const stack = [{ nodes: element.childNodes, next: 0 }];
  while (stack.length > 0) {
    const frame = stack.at(-1)!;
    const node = frame.nodes[frame.next++];
    if (node === undefined) {
      stack.pop();
    } else if (node.nodeType === 3) {
      pieces.push(node.textContent ?? '');
    } else if (node.nodeType === 1) {
      const child = node as unknown as HtmlLikeElement;
      if (!HTML_SKIP_TAGS.has(child.tagName)) stack.push({ nodes: child.childNodes, next: 0 });
    }
  }
  return pieces.join('');
}

function walkHtml(element: HtmlLikeElement, path: string, blocks: OfficeTextBlock[]): void {
  const frame = (element: HtmlLikeElement, path: HtmlElementPath) => ({
    nodes: element.childNodes,
    path,
    next: 0,
    inline: [] as string[],
    tagCounts: new Map<string, number>(),
  });
  const stack = [frame(element, { parent: null, segment: path })];
  const flushInline = (current: ReturnType<typeof frame>): void => {
    const text = normalizeBlockText(current.inline.join(''));
    current.inline.length = 0;
    if (text.length > 0) blocks.push({ text, locator: { format: 'html', elementPath: htmlElementPath(current.path) } });
  };
  while (stack.length > 0) {
    const current = stack.at(-1)!;
    const node = current.nodes[current.next++];
    if (node === undefined) {
      flushInline(current);
      stack.pop();
      continue;
    }
    if (node.nodeType === 3) {
      current.inline.push(node.textContent ?? '');
      continue;
    }
    if (node.nodeType !== 1) continue;
    const child = node as unknown as HtmlLikeElement;
    if (HTML_SKIP_TAGS.has(child.tagName)) continue;
    if (!HTML_BLOCK_TAGS.has(child.tagName)) {
      current.inline.push(visibleHtmlText(child));
      continue;
    }
    flushInline(current);
    const ordinal = (current.tagCounts.get(child.tagName) ?? 0) + 1;
    current.tagCounts.set(child.tagName, ordinal);
    const childPath = { parent: current.path, segment: `${child.tagName.toLowerCase()}[${ordinal}]` };
    if (hasBlockDescendant(child)) {
      stack.push(frame(child, childPath));
    } else {
      const text = normalizeBlockText(visibleHtmlText(child));
      if (text.length > 0) blocks.push({ text, locator: { format: 'html', elementPath: htmlElementPath(childPath) } });
    }
  }
}

async function parseHtmlDocument(bytes: Buffer): Promise<OfficeParseBlocks> {
  if (!isUtf8(bytes)) throw new OfficeParseInvalid('the file is not valid UTF-8');
  let canonicalInput = bytes;
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    canonicalInput = bytes.subarray(3);
  }
  if (canonicalInput.length === 0) throw new OfficeParseInvalid('the file is empty');
  const html = canonicalInput.toString('utf8');
  const warnings: OfficeParseWarning[] = [];
  const charset = /<meta[^>]+charset\s*=\s*["']?\s*([a-zA-Z0-9_-]+)/i.exec(html.slice(0, 4_096))?.[1];
  if (charset !== undefined && !/^utf-?8$/i.test(charset)) {
    // The bytes were already validated as UTF-8; a foreign declaration is
    // deceptive metadata, never a decoding instruction.
    warnings.push('HTML_FOREIGN_CHARSET_IGNORED');
  }
  const { document } = parseHTML(html);
  const root = (document.body ?? document.documentElement) as unknown as HtmlLikeElement | null;
  const blocks: OfficeTextBlock[] = [];
  if (root !== null && root !== undefined) walkHtml(root, 'html/body', blocks);
  return { blocks, warnings };
}

// ---------------------------------------------------------------------------
// PDF
// ---------------------------------------------------------------------------

interface PdfTextItem {
  readonly str?: string;
  readonly hasEOL?: boolean;
  readonly transform?: readonly number[];
}

export interface OfficePdfLoadingTask {
  readonly promise: Promise<{
    readonly numPages: number;
    getPage(pageNumber: number): Promise<{
      getTextContent(): Promise<{ readonly items: readonly PdfTextItem[] }>;
    }>;
  }>;
  destroy(): Promise<void>;
}

export async function extractPdfLoadingTask(loadingTask: OfficePdfLoadingTask): Promise<OfficeParseBlocks> {
  let primaryFailure: unknown;
  let failed = false;
  try {
    let document_: Awaited<OfficePdfLoadingTask['promise']>;
    try {
      document_ = await loadingTask.promise;
    } catch {
      throw new OfficeParseInvalid('the file is not a readable PDF document');
    }
    const blocks: OfficeTextBlock[] = [];
    let textItemCount = 0;
    for (let pageNumber = 1; pageNumber <= document_.numPages; pageNumber += 1) {
      const page = await document_.getPage(pageNumber);
      const content = await page.getTextContent();
      let line = '';
      let currentY: number | null = null;
      const flush = (): void => {
        const text = normalizeBlockText(line);
        line = '';
        if (text.length > 0) blocks.push({ text, locator: { format: 'pdf', page: pageNumber } });
      };
      for (const item of content.items) {
        if (typeof item.str !== 'string') continue;
        if (item.str.trim().length > 0) textItemCount += 1;
        const y = item.transform?.[5] ?? null;
        if (currentY !== null && y !== null && Math.abs(y - currentY) > 2) flush();
        line += item.str;
        if (y !== null) currentY = y;
        if (item.hasEOL === true) flush();
      }
      flush();
    }
    if (textItemCount === 0) throw new OfficeParseNoTextLayer();
    return { blocks, warnings: [] };
  } catch (error) {
    failed = true;
    primaryFailure = error;
    throw error;
  } finally {
    try {
      await loadingTask.destroy();
    } catch (cleanupFailure) {
      if (failed) {
        throw new AggregateError([primaryFailure, cleanupFailure], 'PDF extraction and loading task cleanup both failed');
      }
      throw cleanupFailure;
    }
  }
}

async function parsePdf(bytes: Buffer): Promise<OfficeParseBlocks> {
  // pdfjs probes DOMMatrix at module initialization for rendering. Sapilume
  // only extracts text and never renders; providing the inert constructor
  // avoids loading its optional native canvas addon, which the worker
  // capability sandbox intentionally denies.
  const globals = globalThis as typeof globalThis & { DOMMatrix?: new () => object };
  globals.DOMMatrix ??= class TextExtractionOnlyDomMatrix {};
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
  if (process.env['SAPILUME_OFFICE_PDFJS_INLINE_WORKER'] === '1') {
    const pdfWorker = await import('pdfjs-dist/legacy/build/pdf.worker.mjs');
    const workerGlobals = globalThis as typeof globalThis & {
      pdfjsWorker?: { readonly WorkerMessageHandler: typeof pdfWorker.WorkerMessageHandler };
    };
    // The isolated bundle carries its worker code in-process because no child
    // or worker capability is granted to this parser process.
    workerGlobals.pdfjsWorker ??= { WorkerMessageHandler: pdfWorker.WorkerMessageHandler };
  }
  const loadingTask = pdfjs.getDocument({
    data: new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength),
    // Text extraction must not widen the worker's file capability to host
    // font directories. Embedded mappings are sufficient for this parser;
    // missing visual fonts never justify reading outside the staging/runtime
    // allowlist.
    useSystemFonts: false,
    disableFontFace: true,
    verbosity: 0,
  });
  return extractPdfLoadingTask(loadingTask as unknown as OfficePdfLoadingTask);
}

/** Parses the staged bytes into canonical text blocks with native locators. */
export async function parseOfficeBlocks(parserId: OfficeWorkerParserId, bytes: Buffer): Promise<OfficeParseBlocks> {
  switch (parserId) {
    case 'docx':
      return parseDocx(bytes);
    case 'xlsx':
      return parseXlsx(bytes);
    case 'pptx':
      return parsePptx(bytes);
    case 'html':
      return parseHtmlDocument(bytes);
    case 'pdf':
      return parsePdf(bytes);
  }
}
