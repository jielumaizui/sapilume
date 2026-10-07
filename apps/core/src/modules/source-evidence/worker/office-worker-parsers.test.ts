import { describe, expect, it, vi } from 'vitest';
import {
  buildDocx,
  buildNestedOfficeFixture,
  buildPdf,
  buildPdfWithoutTextLayer,
  buildPptx,
  buildXlsx,
  withExternalRelationship,
} from '../../../test-support/office-import-fixture.js';
import {
  extractPdfLoadingTask,
  OfficeParseInvalid,
  OfficeParseNoTextLayer,
  type OfficePdfLoadingTask,
  OfficeZipEntryChunkAccumulator,
  parseOfficeBlocks,
} from './office-worker-parsers.js';
import { OFFICE_ZIP_MAX_DECOMPRESSED_BYTES } from './office-worker-protocol.js';

describe('office worker parsers', () => {
  it.each([0, 64, 100, 1_000, 10_000])('preserves HTML text and locators with %i nested inline elements', async (depth) => {
    expect(await parseOfficeBlocks('html', await buildNestedOfficeFixture('html', depth))).toEqual({
      warnings: [],
      blocks: [{ text: 'Before NESTED_TEXT after', locator: { format: 'html', elementPath: 'html/body/p[1]' } }],
    });
  });

  it.each([64, 1_000, 10_000])('traverses %i nested blocks without a call stack or ancestor rescan', async (depth) => {
    const parsed = await parseOfficeBlocks('html', Buffer.from(`<html><body>${'<div>'.repeat(depth)}<p>Leaf</p>${'</div>'.repeat(depth)}</body></html>`));
    expect(parsed.blocks).toEqual([{ text: 'Leaf', locator: { format: 'html', elementPath: `html/body/${'div[1]/'.repeat(depth)}p[1]` } }]);
  });

  it('preserves wide mixed block, inline, skipped-tag and sibling ordinal behavior', async () => {
    const fragment =
      ' inline <section>inside <p>one <b>bold</b></p><!--ignore--><p>two</p> tail</section>' +
      '<span>flat<div>block</div>end</span><div><script><div>hidden</div></script>visible</div>';
    const parsed = await parseOfficeBlocks('html', Buffer.from(`<html><body>${fragment.repeat(1_000)}</body></html>`));
    const expected = Array.from({ length: 1_000 }, (_, index) => [
      { text: 'inline', locator: { format: 'html', elementPath: 'html/body' } },
      { text: 'inside', locator: { format: 'html', elementPath: `html/body/section[${index + 1}]` } },
      { text: 'one bold', locator: { format: 'html', elementPath: `html/body/section[${index + 1}]/p[1]` } },
      { text: 'two', locator: { format: 'html', elementPath: `html/body/section[${index + 1}]/p[2]` } },
      { text: 'tail', locator: { format: 'html', elementPath: `html/body/section[${index + 1}]` } },
      { text: 'flatblockend', locator: { format: 'html', elementPath: 'html/body' } },
      { text: 'visible', locator: { format: 'html', elementPath: `html/body/div[${index + 1}]` } },
    ]).flat();
    expect(parsed.blocks).toEqual(expected);
  });

  describe.each([
    { format: 'docx', baseDepth: 5 },
    { format: 'xlsx', baseDepth: 3 },
    { format: 'pptx', baseDepth: 8 },
  ] as const)('$format XML nesting policy', ({ format, baseDepth }) => {
    it.each([0, 64, 100, 1_000, 10_000])('classifies %i extra wrappers without losing the depth rejection', async (depth) => {
      const parsing = parseOfficeBlocks(format, await buildNestedOfficeFixture(format, depth));
      if (baseDepth + depth <= 101) {
        expect(await parsing).toEqual(await parseOfficeBlocks(format, await buildNestedOfficeFixture(format, 0)));
      } else {
        await expect(parsing).rejects.toMatchObject({ detail: expect.stringContaining('exceeds the XML nesting limit') });
      }
    });

    it('preserves the locked parser boundary at 101 accepted versus 102 rejected total XML elements', async () => {
      expect(await parseOfficeBlocks(format, await buildNestedOfficeFixture(format, 101 - baseDepth))).toEqual(
        await parseOfficeBlocks(format, await buildNestedOfficeFixture(format, 0)),
      );
      await expect(parseOfficeBlocks(format, await buildNestedOfficeFixture(format, 102 - baseDepth))).rejects.toMatchObject({
        detail: expect.stringContaining('exceeds the XML nesting limit'),
      });
    });
  });

  it('extracts one canonical block per non-empty DOCX paragraph with paragraph locators', async () => {
    const bytes = await buildDocx(['First paragraph', '', 'Second  paragraph']);
    const parsed = await parseOfficeBlocks('docx', bytes);
    expect(parsed.warnings).toEqual([]);
    expect(parsed.blocks).toEqual([
      { text: 'First paragraph', locator: { format: 'docx', paragraph: 1 } },
      { text: 'Second paragraph', locator: { format: 'docx', paragraph: 3 } },
    ]);
  });

  it('extracts one canonical block per non-empty XLSX cell with sheet/cell locators', async () => {
    const bytes = await buildXlsx([
      {
        name: 'Summary',
        cells: [
          ['A1', 'Alpha'],
          ['B1', 'Beta'],
          ['C1', ''],
        ],
      },
      { name: 'Detail', cells: [['A2', 'Gamma']] },
    ]);
    const parsed = await parseOfficeBlocks('xlsx', bytes);
    expect(parsed.blocks).toEqual([
      { text: 'Alpha', locator: { format: 'xlsx', sheet: 'Summary', cell: 'A1' } },
      { text: 'Beta', locator: { format: 'xlsx', sheet: 'Summary', cell: 'B1' } },
      { text: 'Gamma', locator: { format: 'xlsx', sheet: 'Detail', cell: 'A2' } },
    ]);
  });

  it('extracts one canonical block per non-empty PPTX shape in presentation order', async () => {
    const bytes = await buildPptx([
      {
        shapes: [
          ['Title 1', 'Hello slide'],
          ['Notes 2', ''],
        ],
      },
      { shapes: [['Body 1', 'Second slide body']] },
    ]);
    const parsed = await parseOfficeBlocks('pptx', bytes);
    expect(parsed.blocks).toEqual([
      { text: 'Hello slide', locator: { format: 'pptx', slide: 1, shape: 'Title 1' } },
      { text: 'Second slide body', locator: { format: 'pptx', slide: 2, shape: 'Body 1' } },
    ]);
  });

  it('extracts HTML block text without scripts, styles or any network fetch', async () => {
    const bytes = Buffer.from(
      '<!doctype html><html><head><title>Skipped title</title><style>p{color:red}</style></head>' +
        '<body><h1>Heading</h1><div><p>First <b>bold</b> block</p><p>Second block</p></div>' +
        '<p>Hello<script>fetch("https://nested.evil.example")</script><span>ok<template>hidden template</template></span>' +
        '<style>hidden style</style><noscript>hidden fallback</noscript></p>' +
        '<script>fetch("https://evil.example")</script>loose inline</body></html>',
      'utf8',
    );
    const parsed = await parseOfficeBlocks('html', bytes);
    expect(parsed.blocks).toEqual([
      { text: 'Heading', locator: { format: 'html', elementPath: 'html/body/h1[1]' } },
      { text: 'First bold block', locator: { format: 'html', elementPath: 'html/body/div[1]/p[1]' } },
      { text: 'Second block', locator: { format: 'html', elementPath: 'html/body/div[1]/p[2]' } },
      { text: 'Hellook', locator: { format: 'html', elementPath: 'html/body/p[1]' } },
      { text: 'loose inline', locator: { format: 'html', elementPath: 'html/body' } },
    ]);
  });

  it('ignores a deceptive non-UTF-8 charset declaration and records a warning', async () => {
    const bytes = Buffer.from('<html><head><meta charset="GBK"></head><body><p>中文正文</p></body></html>', 'utf8');
    const parsed = await parseOfficeBlocks('html', bytes);
    expect(parsed.warnings).toEqual(['HTML_FOREIGN_CHARSET_IGNORED']);
    expect(parsed.blocks[0]).toEqual({
      text: '中文正文',
      locator: { format: 'html', elementPath: 'html/body/p[1]' },
    });
  });

  it('rejects HTML that is not valid UTF-8', async () => {
    const bytes = Buffer.concat([Buffer.from('<p>', 'utf8'), Buffer.from([0xff, 0xfe])]);
    await expect(parseOfficeBlocks('html', bytes)).rejects.toBeInstanceOf(OfficeParseInvalid);
  });

  it('extracts PDF text lines with page locators', async () => {
    const parsed = await parseOfficeBlocks('pdf', buildPdf(['Hello PDF world', 'Second line']));
    expect(parsed.warnings).toEqual([]);
    expect(parsed.blocks).toEqual([
      { text: 'Hello PDF world', locator: { format: 'pdf', page: 1 } },
      { text: 'Second line', locator: { format: 'pdf', page: 1 } },
    ]);
  });

  it('rejects a PDF without a text layer as UNSUPPORTED instead of importing emptiness', async () => {
    await expect(parseOfficeBlocks('pdf', buildPdfWithoutTextLayer())).rejects.toBeInstanceOf(OfficeParseNoTextLayer);
  });

  it('settles the PDF loading task exactly once on load, page, cleanup and success paths', async () => {
    const page = { getTextContent: async () => ({ items: [{ str: 'body', hasEOL: true, transform: [1, 0, 0, 1, 0, 1] }] }) };

    const loadDestroy = vi.fn(async () => {});
    await expect(extractPdfLoadingTask({ promise: Promise.reject(new Error('PDF_LOAD_FAILED')), destroy: loadDestroy })).rejects.toBeInstanceOf(
      OfficeParseInvalid,
    );
    expect(loadDestroy).toHaveBeenCalledTimes(1);

    const pageFailure = new Error('PDF_PAGE_2_FAILED');
    const pageDestroy = vi.fn(async () => {});
    const pageTask: OfficePdfLoadingTask = {
      promise: Promise.resolve({
        numPages: 2,
        getPage: async (pageNumber) => {
          if (pageNumber === 2) throw pageFailure;
          return page;
        },
      }),
      destroy: pageDestroy,
    };
    await expect(extractPdfLoadingTask(pageTask)).rejects.toBe(pageFailure);
    expect(pageDestroy).toHaveBeenCalledTimes(1);

    const cleanupFailure = new Error('PDF_DESTROY_FAILED');
    const dualTask: OfficePdfLoadingTask = {
      promise: Promise.resolve({ numPages: 1, getPage: async () => Promise.reject(pageFailure) }),
      destroy: vi.fn(async () => Promise.reject(cleanupFailure)),
    };
    let dualFailure: unknown;
    try {
      await extractPdfLoadingTask(dualTask);
    } catch (error) {
      dualFailure = error;
    }
    expect(dualFailure).toBeInstanceOf(AggregateError);
    expect((dualFailure as AggregateError).errors).toEqual([pageFailure, cleanupFailure]);
    expect(dualTask.destroy).toHaveBeenCalledTimes(1);

    const cleanupOnlyTask: OfficePdfLoadingTask = {
      promise: Promise.resolve({ numPages: 1, getPage: async () => page }),
      destroy: vi.fn(async () => Promise.reject(cleanupFailure)),
    };
    await expect(extractPdfLoadingTask(cleanupOnlyTask)).rejects.toBe(cleanupFailure);
    expect(cleanupOnlyTask.destroy).toHaveBeenCalledTimes(1);

    const successTask: OfficePdfLoadingTask = {
      promise: Promise.resolve({ numPages: 1, getPage: async () => page }),
      destroy: vi.fn(async () => {}),
    };
    await expect(extractPdfLoadingTask(successTask)).resolves.toEqual({
      blocks: [{ text: 'body', locator: { format: 'pdf', page: 1 } }],
      warnings: [],
    });
    expect(successTask.destroy).toHaveBeenCalledTimes(1);
  });

  it('rejects bytes that are not a readable OOXML zip', async () => {
    await expect(parseOfficeBlocks('docx', Buffer.from('not a zip at all', 'utf8'))).rejects.toBeInstanceOf(OfficeParseInvalid);
  });

  it('rejects an OOXML zip whose required part is missing', async () => {
    const bytes = await buildDocx(['body']);
    const { default: JSZip } = await import('jszip');
    const zip = await JSZip.loadAsync(bytes);
    zip.remove('word/document.xml');
    const broken = Buffer.from(await zip.generateAsync({ type: 'uint8array' }));
    await expect(parseOfficeBlocks('docx', broken)).rejects.toBeInstanceOf(OfficeParseInvalid);
  });

  it('rejects nested archives inside an OOXML package', async () => {
    const bytes = await buildDocx(['body']);
    const { default: JSZip } = await import('jszip');
    const zip = await JSZip.loadAsync(bytes);
    zip.file('word/embeddings/evil.zip', new Uint8Array([0x50, 0x4b, 0x03, 0x04]));
    const nested = Buffer.from(await zip.generateAsync({ type: 'uint8array' }));
    await expect(parseOfficeBlocks('docx', nested)).rejects.toThrow(/nested archive/);
  });

  it('rejects archives beyond the entry-count budget', async () => {
    const { default: JSZip } = await import('jszip');
    const zip = new JSZip();
    zip.file('[Content_Types].xml', '<Types/>');
    zip.file('word/document.xml', '<w:document><w:body><w:p><w:r><w:t>x</w:t></w:r></w:p></w:body></w:document>');
    for (let index = 0; index < 10_001; index += 1) zip.file(`filler/${index}.txt`, 'x');
    const bytes = Buffer.from(await zip.generateAsync({ type: 'uint8array', compression: 'DEFLATE' }));
    await expect(parseOfficeBlocks('docx', bytes)).rejects.toThrow(/entries/);
  }, 30_000);

  it('rejects archives beyond the decompression ratio budget', async () => {
    const { default: JSZip } = await import('jszip');
    const zip = new JSZip();
    zip.file('[Content_Types].xml', '<Types/>');
    zip.file('word/document.xml', '<w:document><w:body><w:p><w:r><w:t>x</w:t></w:r></w:p></w:body></w:document>');
    zip.file('filler.txt', 'a'.repeat(300_000));
    const bytes = Buffer.from(await zip.generateAsync({ type: 'uint8array', compression: 'DEFLATE', compressionOptions: { level: 9 } }));
    await expect(parseOfficeBlocks('docx', bytes)).rejects.toThrow(/ratio/);
  });

  it('rejects an archive whose declared entry sizes are forged', async () => {
    const bytes = await buildDocx(['Forged metadata body']);
    const forged = Buffer.from(bytes);
    for (let offset = 0; offset < forged.length - 4; offset += 1) {
      // Keep compressed sizes and CRCs honest; forge only the declared
      // uncompressed size in the local and central headers.
      if (forged.readUInt32LE(offset) === 0x04_03_4b_50) forged.writeUInt32LE(1, offset + 22);
      if (forged.readUInt32LE(offset) === 0x02_01_4b_50) forged.writeUInt32LE(1, offset + 24);
    }
    // Fails closed as a typed INVALID (jszip refuses the mismatch first; the
    // parser's own declared-vs-actual check is the second line of defense).
    await expect(parseOfficeBlocks('docx', forged)).rejects.toBeInstanceOf(OfficeParseInvalid);
  });

  it('enforces the real ZIP budget before retaining an over-limit chunk across entries', () => {
    const exact = new OfficeZipEntryChunkAccumulator(OFFICE_ZIP_MAX_DECOMPRESSED_BYTES - 1);
    exact.push(Uint8Array.of(0x61));
    expect(exact.finish('exact.xml', 1)).toMatchObject({
      bytes: Buffer.from('a'),
      totalBytes: OFFICE_ZIP_MAX_DECOMPRESSED_BYTES,
    });

    const previousEntry = new OfficeZipEntryChunkAccumulator(OFFICE_ZIP_MAX_DECOMPRESSED_BYTES - 2);
    previousEntry.push(Uint8Array.of(0x61));
    const first = previousEntry.finish('first.xml', 1);
    const nextEntry = new OfficeZipEntryChunkAccumulator(first.totalBytes);
    expect(() => nextEntry.push(Uint8Array.of(0x62, 0x63))).toThrow('real decompressed size budget');
    expect(nextEntry.finish('second.xml', 0)).toEqual({ bytes: Buffer.alloc(0), totalBytes: first.totalBytes });
  });

  it('never fetches external OOXML relationships and records one warning', async () => {
    const bytes = await withExternalRelationship(await buildDocx(['Local body']), 'word/_rels/document.xml.rels');
    const parsed = await parseOfficeBlocks('docx', bytes);
    expect(parsed.warnings).toEqual(['EXTERNAL_REFERENCE_SKIPPED']);
    expect(parsed.blocks).toEqual([{ text: 'Local body', locator: { format: 'docx', paragraph: 1 } }]);
  });
});
