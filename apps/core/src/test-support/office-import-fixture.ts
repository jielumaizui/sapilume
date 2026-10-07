import JSZip from 'jszip';
import { SourceFileImportInvalid, SourceFileImportUnsupported } from '../modules/source-evidence/source-evidence-values.js';
import type { OfficeParserId } from '../modules/source-evidence/source-import-formats.js';
import type { OfficeParsePort, SourceParseResult } from '../modules/source-evidence/source-parsers.js';
import { OfficeParseInvalid, OfficeParseNoTextLayer, parseOfficeBlocks } from '../modules/source-evidence/worker/office-worker-parsers.js';
import { assembleOfficeCanonical } from '../modules/source-evidence/worker/office-worker-protocol.js';

/**
 * In-process OfficeParsePort for owner-chain tests: runs the exact worker
 * parsing library code without a child process, and shares the one canonical
 * assembly point (assembleOfficeCanonical) with office-worker-entry.ts. Pool
 * mechanics (staging, IPC, deadline, crash breaker) are covered separately in
 * office-worker-pool.test.ts against a protocol fixture child.
 */
export class InProcessOfficeParsePort implements OfficeParsePort {
  async parse(parserId: OfficeParserId, originalBytes: Buffer): Promise<SourceParseResult> {
    try {
      const parsed = await parseOfficeBlocks(parserId, originalBytes);
      const assembly = assembleOfficeCanonical(parsed.blocks, parsed.warnings);
      if (assembly.outcome !== 'OK') {
        throw new OfficeParseInvalid(assembly.outcome === 'EMPTY' ? 'the file contains no importable text' : 'the canonical text exceeds the 64 MiB budget');
      }
      return {
        canonicalBytes: assembly.canonical,
        warnings: assembly.warnings,
        nativeLocators: parsed.blocks.map((block) => block.locator),
      };
    } catch (error) {
      if (error instanceof OfficeParseNoTextLayer) {
        throw new SourceFileImportUnsupported('SOURCE_FILE_NO_TEXT_LAYER');
      }
      if (error instanceof OfficeParseInvalid) throw new SourceFileImportInvalid(error.detail);
      throw error;
    }
  }
}

async function zipBytes(entries: Record<string, string | Uint8Array>): Promise<Buffer> {
  const zip = new JSZip();
  for (const [name, content] of Object.entries(entries)) zip.file(name, content);
  return Buffer.from(await zip.generateAsync({ type: 'uint8array' }));
}

/** Minimal valid DOCX: one w:p per entry, empty paragraphs included on purpose. */
export async function buildDocx(paragraphs: readonly string[]): Promise<Buffer> {
  const body = paragraphs.map((text) => `<w:p><w:r><w:t>${text}</w:t></w:r></w:p>`).join('');
  const document = [
    '<?xml version="1.0"?>',
    '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>',
    body,
    '</w:body></w:document>',
  ].join('');
  return zipBytes({
    '[Content_Types].xml': '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>',
    'word/document.xml': document,
  });
}

export interface XlsxSheetSpec {
  readonly name: string;
  /** [cell reference, shared-string text] pairs; an empty text emits an empty cell. */
  readonly cells: readonly (readonly [string, string])[];
}

/** Minimal valid XLSX with a shared string table and one sheet per spec. */
export async function buildXlsx(sheets: readonly XlsxSheetSpec[]): Promise<Buffer> {
  const sharedStrings: string[] = [];
  const sharedIndex = new Map<string, number>();
  for (const sheet of sheets) {
    for (const [, text] of sheet.cells) {
      if (!sharedIndex.has(text)) {
        sharedIndex.set(text, sharedStrings.length);
        sharedStrings.push(text);
      }
    }
  }
  const entries: Record<string, string> = {
    '[Content_Types].xml': '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>',
    'xl/workbook.xml': `<?xml version="1.0"?><workbook xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets>${sheets
      .map((sheet, index) => `<sheet name="${sheet.name}" sheetId="${index + 1}" r:id="rId${index + 1}"/>`)
      .join('')}</sheets></workbook>`,
    'xl/_rels/workbook.xml.rels': `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${sheets
      .map((_, index) => `<Relationship Id="rId${index + 1}" Type="worksheet" Target="worksheets/sheet${index + 1}.xml"/>`)
      .join('')}</Relationships>`,
    'xl/sharedStrings.xml': `<?xml version="1.0"?><sst>${sharedStrings.map((text) => `<si><t>${text}</t></si>`).join('')}</sst>`,
  };
  for (const [index, sheet] of sheets.entries()) {
    entries[`xl/worksheets/sheet${index + 1}.xml`] = `<?xml version="1.0"?><worksheet><sheetData>${sheet.cells
      .map(([reference, text]) => `<c r="${reference}" t="s"><v>${sharedIndex.get(text)}</v></c>`)
      .join('')}</sheetData></worksheet>`;
  }
  return zipBytes(entries);
}

export interface PptxSlideSpec {
  /** [shape name, shape text] pairs; an empty text emits a textless shape. */
  readonly shapes: readonly (readonly [string, string])[];
}

/** Minimal valid PPTX: slides in presentation order, one p:sp per shape. */
export async function buildPptx(slides: readonly PptxSlideSpec[]): Promise<Buffer> {
  const presentationPrefix = [
    '<?xml version="1.0"?>',
    '<p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"',
    ' xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><p:sldIdLst>',
  ].join('');
  const entries: Record<string, string> = {
    '[Content_Types].xml': '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>',
    'ppt/presentation.xml': `${presentationPrefix}${slides
      .map((_, index) => `<p:sldId id="${256 + index}" r:id="rId${index + 1}"/>`)
      .join('')}</p:sldIdLst></p:presentation>`,
    'ppt/_rels/presentation.xml.rels': `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${slides
      .map((_, index) => `<Relationship Id="rId${index + 1}" Type="slide" Target="slides/slide${index + 1}.xml"/>`)
      .join('')}</Relationships>`,
  };
  const slidePrefix = [
    '<?xml version="1.0"?>',
    '<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"',
    ' xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><p:cSld><p:spTree>',
  ].join('');
  for (const [index, slide] of slides.entries()) {
    entries[`ppt/slides/slide${index + 1}.xml`] = `${slidePrefix}${slide.shapes
      .map(
        ([name, text], shapeIndex) =>
          `<p:sp><p:nvSpPr><p:cNvPr id="${shapeIndex + 2}" name="${name}"/></p:nvSpPr><p:txBody><a:p><a:r><a:t>${text}</a:t></a:r></a:p></p:txBody></p:sp>`,
      )
      .join('')}</p:spTree></p:cSld></p:sld>`;
  }
  return zipBytes(entries);
}

/** Adds one external relationship to an existing OOXML zip buffer. */
export async function withExternalRelationship(archive: Buffer, part: string): Promise<Buffer> {
  const zip = await JSZip.loadAsync(archive);
  const relationship = [
    '<?xml version="1.0"?>',
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">',
    '<Relationship Id="rIdX" Type="image" Target="https://evil.example/track.png" TargetMode="External"/>',
    '</Relationships>',
  ].join('');
  zip.file(part, relationship);
  return Buffer.from(await zip.generateAsync({ type: 'uint8array' }));
}

/** Assembles a minimal single-page PDF with exact xref offsets. */
function assemblePdf(contentStream: string): Buffer {
  const objects = [
    '<</Type/Catalog/Pages 2 0 R>>',
    '<</Type/Pages/Kids[3 0 R]/Count 1>>',
    '<</Type/Page/Parent 2 0 R/MediaBox[0 0 612 792]/Resources<</Font<</F1 4 0 R>>>>/Contents 5 0 R>>',
    '<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>',
    `<</Length ${Buffer.byteLength(contentStream, 'utf8')}>>\nstream\n${contentStream}\nendstream`,
  ];
  let out = '%PDF-1.4\n';
  const offsets: number[] = [];
  for (const [index, body] of objects.entries()) {
    offsets.push(Buffer.byteLength(out, 'utf8'));
    out += `${index + 1} 0 obj\n${body}\nendobj\n`;
  }
  const xrefStart = Buffer.byteLength(out, 'utf8');
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const offset of offsets) out += `${String(offset).padStart(10, '0')} 00000 n \n`;
  out += `trailer\n<</Size ${objects.length + 1}/Root 1 0 R>>\nstartxref\n${xrefStart}\n%%EOF\n`;
  return Buffer.from(out, 'utf8');
}

/** One page, one text line per entry (14pt leading keeps each T* line apart). */
export function buildPdf(lines: readonly string[]): Buffer {
  const escape = (text: string) => text.replaceAll('\\', '\\\\').replaceAll('(', '\\(').replaceAll(')', '\\)');
  const stream = `BT /F1 12 Tf 14 TL 72 720 Td ${lines.map((line) => `(${escape(line)}) Tj T*`).join(' ')} ET`;
  return assemblePdf(stream);
}

/** A structurally valid PDF whose single page has no text operators. */
export function buildPdfWithoutTextLayer(): Buffer {
  return assemblePdf('0 0 612 792 re S');
}

/** Extra wrapper depth is separate from the format's existing XML ancestors. */
export async function buildNestedOfficeFixture(format: 'html' | 'docx' | 'xlsx' | 'pptx', depth: number): Promise<Buffer> {
  if (format === 'html') {
    return Buffer.from(`<html><body><p>Before ${'<span>'.repeat(depth)}NESTED_TEXT${'</span>'.repeat(depth)} after</p></body></html>`);
  }
  const specification = {
    docx: { archive: () => buildDocx(['NESTED_TEXT']), part: 'word/document.xml', tag: 'w:t' },
    xlsx: { archive: () => buildXlsx([{ name: 'Sheet', cells: [['A1', 'NESTED_TEXT']] }]), part: 'xl/sharedStrings.xml', tag: 't' },
    pptx: { archive: () => buildPptx([{ shapes: [['Shape', 'NESTED_TEXT']] }]), part: 'ppt/slides/slide1.xml', tag: 'a:t' },
  }[format];
  const zip = await JSZip.loadAsync(await specification.archive());
  const xml = await zip.file(specification.part)!.async('string');
  zip.file(
    specification.part,
    xml.replace(
      `<${specification.tag}>NESTED_TEXT</${specification.tag}>`,
      `${'<wrapper>'.repeat(depth)}<${specification.tag}>NESTED_TEXT</${specification.tag}>${'</wrapper>'.repeat(depth)}`,
    ),
  );
  return Buffer.from(await zip.generateAsync({ type: 'uint8array' }));
}
