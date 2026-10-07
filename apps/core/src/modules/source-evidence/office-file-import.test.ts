import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { secureNativeFiles } from '@sapilume/agent-connector-bridge/secure-native-files';
import { afterEach, describe, expect, it } from 'vitest';
import { openDatabase, type SqliteDatabase } from '../../adapters/sqlite/database.js';
import { runMigrations } from '../../adapters/sqlite/migrations.js';
import { SqliteSourceEvidenceRepository } from '../../adapters/sqlite/source-evidence-repository.js';
import { defaultMigrationsDir, defaultWindowsOfficeSandboxLauncherPath } from '../../composition/paths.js';
import { ReadModelStore } from '../../support/read-models/read-model-store.js';
import {
  buildDocx,
  buildNestedOfficeFixture,
  buildPdf,
  buildPdfWithoutTextLayer,
  buildPptx,
  buildXlsx,
  InProcessOfficeParsePort,
  withExternalRelationship,
} from '../../test-support/office-import-fixture.js';
import { OfficeParseWorkerPool } from './office-worker-pool.js';
import { SourceEvidence } from './source-evidence.js';
import type { IngestFileCommand } from './source-evidence-contract.js';
import { SourceFileImportInvalid, SourceFileImportUnsupported, SourceFileParseTimeout } from './source-evidence-values.js';
import { BaselineSourceExactQuoteIndexExecution, SourceExactQuoteIndexWork } from './source-exact-quote-index-work.js';
import type { OfficeParsePort } from './source-parsers.js';
import { WindowsOfficeParseWorkerPool } from './windows-office-worker-pool.js';

const directories: string[] = [];
const databases: SqliteDatabase[] = [];
const pools: Array<OfficeParseWorkerPool | WindowsOfficeParseWorkerPool> = [];
const windowsSandbox = {
  launcherPath: defaultWindowsOfficeSandboxLauncherPath,
  createProfile: (profileName: string, workspacePath: string) => secureNativeFiles.createWindowsOfficeSandboxProfile(profileName, workspacePath),
  assertWorkspace: (profileName: string, workspacePath: string) => secureNativeFiles.assertWindowsOfficeSandboxWorkspace(profileName, workspacePath),
  pinLauncher: (pid: number) => secureNativeFiles.pinWindowsOfficeSandboxProcess(pid, process.pid, defaultWindowsOfficeSandboxLauncherPath),
  settleLauncher: (handle: object, timeoutMs: number) => secureNativeFiles.settleWindowsOfficeSandboxProcess(handle, timeoutMs) !== null,
  terminateLauncher: (handle: object, profileName: string) => secureNativeFiles.terminateWindowsOfficeSandboxProcess(handle, profileName),
  deleteProfile: (profileName: string, workspacePath: string) => secureNativeFiles.deleteWindowsOfficeSandboxProfile(profileName, workspacePath),
};

function harness(officeParser: OfficeParsePort = new InProcessOfficeParsePort()) {
  const directory = mkdtempSync(join(tmpdir(), 'sapilume-office-import-'));
  directories.push(directory);
  const database = openDatabase(join(directory, 'sapilume.db'), 1_000);
  databases.push(database);
  runMigrations(database, defaultMigrationsDir);
  database.run(`INSERT INTO uc_users VALUES ('user-1', 'en', 'done', 1, 1)`);
  const repository = new SqliteSourceEvidenceRepository(database, new ReadModelStore(database));
  const exactQuoteIndex = new SourceExactQuoteIndexWork({
    repository: repository.exactQuoteIndex,
    execution: new BaselineSourceExactQuoteIndexExecution(repository.exactQuoteIndex),
    retryPolicy: { maxAttempts: 3, delayMs: () => 1 },
    claimLeaseMs: 1_000,
  });
  const sourceEvidence = new SourceEvidence(repository, { deletionBarrierFor: () => null }, null, officeParser);
  return { database, repository, sourceEvidence, exactQuoteIndex };
}

async function convergeExactQuoteIndex(work: SourceExactQuoteIndexWork): Promise<void> {
  const maximumClaims = 10_000;
  let claimCount = 0;
  while (claimCount < maximumClaims) {
    const claims = work.claimDue(Date.now(), 100);
    if (claims.length === 0) return;
    for (const claim of claims) await work.executeClaim(claim, new AbortController().signal);
    claimCount += claims.length;
  }
  throw new Error('OFFICE_EXACT_QUOTE_INDEX_DID_NOT_CONVERGE');
}

function command(fileName: string, declaredMimeType: string, bytes: Buffer, requestId = 'import-1') {
  return {
    importRequestId: requestId,
    fileOriginId: `origin-${requestId}`,
    userId: 'user-1',
    mode: 'IMPORT_ONLY' as const,
    displayName: fileName,
    permissionGeneration: 1,
    fileName,
    declaredMimeType,
    originalBytes: bytes,
    target: null,
    receivedAtMs: 1,
  } satisfies IngestFileCommand;
}

function locatorRows(database: SqliteDatabase) {
  return database.all<{ evidence_span_id: string; locator_json: string }>(
    `SELECT evidence_span_id, locator_json FROM se_span_native_locators ORDER BY created_at_ms, evidence_span_id`,
  );
}

afterEach(async () => {
  const failures: unknown[] = [];
  for (const pool of pools.splice(0).reverse()) {
    try {
      await pool.close();
    } catch (error) {
      failures.push(error);
    }
  }
  for (const database of databases.splice(0).reverse()) {
    try {
      database.close();
    } catch (error) {
      failures.push(error);
    }
  }
  for (const directory of directories.splice(0).reverse()) {
    try {
      rmSync(directory, { recursive: true, force: true });
    } catch (error) {
      failures.push(error);
    }
  }
  if (failures.length > 0) throw new AggregateError(failures, 'Office file import fixture cleanup failed');
});

function realWorkerPool(): OfficeParseWorkerPool | WindowsOfficeParseWorkerPool {
  const tempDir = mkdtempSync(join(tmpdir(), 'sapilume-office-real-'));
  directories.push(tempDir);
  const common = {
    tempDir: join(tempDir, 'staging'),
    workerEntryPath: fileURLToPath(new URL('../../../dist/modules/source-evidence/worker/office-worker-entry.js', import.meta.url)),
  };
  const pool = process.platform === 'win32' ? new WindowsOfficeParseWorkerPool({ ...common, sandbox: windowsSandbox }) : new OfficeParseWorkerPool(common);
  pools.push(pool);
  return pool;
}

describe('office file import owner chain', () => {
  it.each((['html', 'docx', 'xlsx', 'pptx'] as const).flatMap((format) => [0, 64, 100, 1_000, 10_000].map((depth) => ({ format, depth }))))(
    'imports or explicitly rejects $format depth $depth through the real worker and remains usable',
    async ({ format, depth }) => {
      const pool = realWorkerPool();
      const { database, sourceEvidence } = harness(pool);
      const formats = {
        html: { mime: 'text/html', text: 'Before NESTED_TEXT after', locator: { format: 'html', elementPath: 'html/body/p[1]' } },
        docx: {
          mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
          text: 'NESTED_TEXT',
          locator: { format: 'docx', paragraph: 1 },
        },
        xlsx: {
          mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
          text: 'NESTED_TEXT',
          locator: { format: 'xlsx', sheet: 'Sheet', cell: 'A1' },
        },
        pptx: {
          mime: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
          text: 'NESTED_TEXT',
          locator: { format: 'pptx', slide: 1, shape: 'Shape' },
        },
      };
      const expected = formats[format];
      const preparing = sourceEvidence.prepareFileIngestion(command(`nested.${format}`, expected.mime, await buildNestedOfficeFixture(format, depth)));
      if (format !== 'html' && depth >= 100) {
        await expect(preparing).rejects.toMatchObject({
          code: 'SOURCE_FILE_IMPORT_INVALID',
          message: expect.stringContaining('exceeds the XML nesting limit'),
        });
        for (const table of ['se_sources', 'se_import_receipts', 'se_span_native_locators'])
          expect(database.get(`SELECT COUNT(*) AS count FROM ${table}`)).toEqual({ count: 0 });
      } else {
        const result = sourceEvidence.commitPreparedFile(await preparing);
        expect(result.outcome).toBe('COMMITTED');
        const detail = sourceEvidence.inspectSource(result.sourceId)!;
        expect(detail.spans.map((span) => span.quote)).toEqual([expected.text]);
        expect(
          locatorRowsForSpans(
            sourceEvidence,
            detail.spans.map((span) => span.evidenceSpanId),
          ),
        ).toEqual([expected.locator]);
      }
      const recovery = sourceEvidence.commitPreparedFile(
        await sourceEvidence.prepareFileIngestion(
          command('recovery.html', 'text/html', Buffer.from('<html><body><p>After nested input</p></body></html>'), 'recovery'),
        ),
      );
      expect(sourceEvidence.inspectSource(recovery.sourceId)?.spans.map((span) => span.quote)).toEqual(['After nested input']);
      expect(
        readdirSync(pool.stagingDir(), { recursive: true })
          .map(String)
          .filter((name) => /(?:^|[\\/])(?:in|out|loc)-/.test(name)),
      ).toEqual([]);
    },
    30_000,
  );

  it('imports DOCX into representation, paragraph spans, locators and exact quote', async () => {
    const { sourceEvidence, exactQuoteIndex } = harness();
    const bytes = await buildDocx(['Quarterly revenue grew', 'Outlook stays positive']);
    const committed = sourceEvidence.commitPreparedFile(
      await sourceEvidence.prepareFileIngestion(command('report.docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', bytes)),
    );
    expect(committed.outcome).toBe('COMMITTED');

    const detail = sourceEvidence.inspectSource(committed.sourceId);
    expect(detail?.spans.map((span) => span.quote)).toEqual(['Quarterly revenue grew', 'Outlook stays positive']);
    const representation = sourceEvidence.sourceRepresentation(committed.sourceRevisionId);
    expect(representation).toMatchObject({ parserId: 'docx', parserVersion: 1, warnings: [] });
    expect(representation?.inputSha256).not.toBe(representation?.outputSha256);
    expect(
      locatorRowsForSpans(
        sourceEvidence,
        detail!.spans.map((span) => span.evidenceSpanId),
      ),
    ).toEqual([
      { format: 'docx', paragraph: 1 },
      { format: 'docx', paragraph: 2 },
    ]);

    await convergeExactQuoteIndex(exactQuoteIndex);
    const resolution = await sourceEvidence.resolveExactQuote({ quote: 'Quarterly revenue grew' });
    expect(resolution.outcome).toBe('UNIQUE');
  });

  it('imports XLSX cells as one span per non-empty cell with sheet/cell locators', async () => {
    const { sourceEvidence } = harness();
    const bytes = await buildXlsx([
      {
        name: 'Summary',
        cells: [
          ['A1', 'Revenue'],
          ['B1', '42'],
        ],
      },
      { name: 'Detail', cells: [['C3', 'Note']] },
    ]);
    const committed = sourceEvidence.commitPreparedFile(
      await sourceEvidence.prepareFileIngestion(command('book.xlsx', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', bytes)),
    );
    const detail = sourceEvidence.inspectSource(committed.sourceId);
    expect(detail?.spans.map((span) => span.quote)).toEqual(['Revenue', '42', 'Note']);
    const locators = locatorRowsForSpans(
      sourceEvidence,
      detail!.spans.map((span) => span.evidenceSpanId),
    );
    expect(locators).toEqual([
      { format: 'xlsx', sheet: 'Summary', cell: 'A1' },
      { format: 'xlsx', sheet: 'Summary', cell: 'B1' },
      { format: 'xlsx', sheet: 'Detail', cell: 'C3' },
    ]);
  });

  it('imports PPTX shapes and HTML blocks with their native locators', async () => {
    const { sourceEvidence } = harness();
    const pptx = sourceEvidence.commitPreparedFile(
      await sourceEvidence.prepareFileIngestion(
        command(
          'deck.pptx',
          'application/vnd.openxmlformats-officedocument.presentationml.presentation',
          await buildPptx([{ shapes: [['Title 1', 'Launch plan']] }]),
          'import-pptx',
        ),
      ),
    );
    expect(
      locatorRowsForSpans(
        sourceEvidence,
        sourceEvidence.inspectSource(pptx.sourceId)!.spans.map((span) => span.evidenceSpanId),
      ),
    ).toEqual([{ format: 'pptx', slide: 1, shape: 'Title 1' }]);

    const html = sourceEvidence.commitPreparedFile(
      await sourceEvidence.prepareFileIngestion(
        command('page.html', 'text/html', Buffer.from('<html><body><h1>Doc title</h1><p>Body copy</p></body></html>', 'utf8'), 'import-html'),
      ),
    );
    expect(
      locatorRowsForSpans(
        sourceEvidence,
        sourceEvidence.inspectSource(html.sourceId)!.spans.map((span) => span.evidenceSpanId),
      ),
    ).toEqual([
      { format: 'html', elementPath: 'html/body/h1[1]' },
      { format: 'html', elementPath: 'html/body/p[1]' },
    ]);
  });

  it('imports PDF text with page locators and rejects a no-text-layer PDF with zero writes', async () => {
    const { database, sourceEvidence } = harness();
    const pdf = sourceEvidence.commitPreparedFile(
      await sourceEvidence.prepareFileIngestion(command('paper.pdf', 'application/pdf', buildPdf(['A real text layer']), 'import-pdf')),
    );
    expect(
      locatorRowsForSpans(
        sourceEvidence,
        sourceEvidence.inspectSource(pdf.sourceId)!.spans.map((span) => span.evidenceSpanId),
      ),
    ).toEqual([{ format: 'pdf', page: 1 }]);

    await expect(sourceEvidence.prepareFileIngestion(command('scan.pdf', 'application/pdf', buildPdfWithoutTextLayer(), 'import-scan'))).rejects.toMatchObject({
      code: 'SOURCE_FILE_UNSUPPORTED',
      reasonCode: 'SOURCE_FILE_NO_TEXT_LAYER',
    });
    await expect(sourceEvidence.prepareFileIngestion(command('scan.pdf', 'application/pdf', buildPdfWithoutTextLayer(), 'import-scan'))).rejects.toBeInstanceOf(
      SourceFileImportUnsupported,
    );
    expect(database.get('SELECT COUNT(*) AS count FROM se_sources')).toEqual({ count: 1 });
    expect(database.get('SELECT COUNT(*) AS count FROM se_span_native_locators')).toEqual({ count: 1 });
  });

  it('rejects malformed, nested-archive and ratio-bomb uploads with zero writes', async () => {
    const { database, sourceEvidence } = harness();
    await expect(
      sourceEvidence.prepareFileIngestion(
        command('broken.docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', Buffer.from('not a zip', 'utf8'), 'import-broken'),
      ),
    ).rejects.toBeInstanceOf(SourceFileImportInvalid);
    await expect(
      sourceEvidence.prepareFileIngestion(command('macro.xlsm', 'application/vnd.ms-excel.sheet.macroEnabled.12', Buffer.from('x', 'utf8'), 'import-macro')),
    ).rejects.toBeInstanceOf(SourceFileImportInvalid);

    const { default: JSZip } = await import('jszip');
    const nestedZip = await JSZip.loadAsync(await buildDocx(['nested host']));
    nestedZip.file('word/embeddings/evil.zip', new Uint8Array([0x50, 0x4b, 0x03, 0x04]));
    await expect(
      sourceEvidence.prepareFileIngestion(
        command(
          'nested.docx',
          'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
          Buffer.from(await nestedZip.generateAsync({ type: 'uint8array' })),
          'import-nested',
        ),
      ),
    ).rejects.toBeInstanceOf(SourceFileImportInvalid);

    const bomb = new JSZip();
    bomb.file('[Content_Types].xml', '<Types/>');
    bomb.file('word/document.xml', '<w:document><w:body><w:p><w:r><w:t>x</w:t></w:r></w:p></w:body></w:document>');
    bomb.file('filler.txt', 'a'.repeat(300_000));
    await expect(
      sourceEvidence.prepareFileIngestion(
        command(
          'bomb.docx',
          'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
          Buffer.from(await bomb.generateAsync({ type: 'uint8array', compression: 'DEFLATE', compressionOptions: { level: 9 } })),
          'import-bomb',
        ),
      ),
    ).rejects.toBeInstanceOf(SourceFileImportInvalid);

    expect(database.get('SELECT COUNT(*) AS count FROM se_sources')).toEqual({ count: 0 });
    expect(database.get('SELECT COUNT(*) AS count FROM se_span_native_locators')).toEqual({ count: 0 });
  });

  it('records EXTERNAL_REFERENCE_SKIPPED instead of fetching the external target', async () => {
    const { sourceEvidence } = harness();
    const bytes = await withExternalRelationship(await buildDocx(['Local only']), 'word/_rels/document.xml.rels');
    const committed = sourceEvidence.commitPreparedFile(
      await sourceEvidence.prepareFileIngestion(command('linked.docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', bytes)),
    );
    expect(sourceEvidence.sourceRepresentation(committed.sourceRevisionId)).toMatchObject({
      parserId: 'docx',
      warnings: ['EXTERNAL_REFERENCE_SKIPPED'],
    });
  });

  it('replays the same import request idempotently with identical spans and locators', async () => {
    const { database, sourceEvidence } = harness();
    const bytes = await buildDocx(['Stable body']);
    const first = sourceEvidence.commitPreparedFile(
      await sourceEvidence.prepareFileIngestion(command('again.docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', bytes)),
    );
    const second = sourceEvidence.commitPreparedFile(
      await sourceEvidence.prepareFileIngestion(command('again.docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', bytes)),
    );
    expect(second).toMatchObject({
      outcome: 'REPLAYED',
      sourceId: first.sourceId,
      evidenceSpanId: first.evidenceSpanId,
    });
    expect(database.get('SELECT COUNT(*) AS count FROM se_evidence_spans')).toEqual({ count: 1 });
    expect(database.get('SELECT COUNT(*) AS count FROM se_span_native_locators')).toEqual({ count: 1 });
  });

  it('keeps locator coordinates while content removal erases payloads', async () => {
    const { database, sourceEvidence } = harness();
    const committed = sourceEvidence.commitPreparedFile(
      await sourceEvidence.prepareFileIngestion(
        command('gone.docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', await buildDocx(['Vanishing body'])),
      ),
    );
    sourceEvidence.markSourceDeletePending(committed.sourceId, 1);
    sourceEvidence.removeSourceContent(committed.sourceId, 2);
    expect(
      database.get(
        `SELECT payload FROM se_content_objects AS content
       JOIN se_source_revisions AS revision USING (content_id)
       WHERE revision.source_revision_id = ?`,
        committed.sourceRevisionId,
      ),
    ).toEqual({ payload: null });
    // Locators are coordinates, not content: they stay, like the span rows.
    expect(database.get('SELECT COUNT(*) AS count FROM se_span_native_locators')).toEqual({ count: 1 });
  });

  it('writes nothing when the parser worker misses its deadline', async () => {
    const timeoutPort: OfficeParsePort = {
      parse: () => Promise.reject(new SourceFileParseTimeout()),
    };
    const { database, sourceEvidence } = harness(timeoutPort);
    await expect(
      sourceEvidence.prepareFileIngestion(
        command('late.docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', Buffer.from('x', 'utf8')),
      ),
    ).rejects.toBeInstanceOf(SourceFileParseTimeout);
    expect(database.get('SELECT COUNT(*) AS count FROM se_sources')).toEqual({ count: 0 });
    expect(database.get('SELECT COUNT(*) AS count FROM se_import_receipts')).toEqual({ count: 0 });
  });

  it('parses a 1 MiB DOCX within the bounded single-file budget', async () => {
    const { sourceEvidence } = harness();
    const paragraphs = Array.from({ length: 4_000 }, (_, index) => `Paragraph ${index} ${'x'.repeat(240)}`);
    const bytes = await buildDocx(paragraphs);
    expect(bytes.byteLength).toBeGreaterThan(900_000);
    const startedAt = performance.now();
    const committed = sourceEvidence.commitPreparedFile(
      await sourceEvidence.prepareFileIngestion(command('big.docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', bytes)),
    );
    expect(performance.now() - startedAt).toBeLessThan(5_000);
    expect(committed.outcome).toBe('COMMITTED');
    expect(sourceEvidence.inspectSource(committed.sourceId)?.evidenceSpanCount).toBe(4_000);
  }, 30_000);

  it('parses through the real worker child and its staged temp files', async () => {
    const pool = realWorkerPool();
    const { database, sourceEvidence } = harness(pool);
    const committed = sourceEvidence.commitPreparedFile(
      await sourceEvidence.prepareFileIngestion(
        command('real.docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', await buildDocx(['Through the real worker'])),
      ),
    );
    expect(committed.outcome).toBe('COMMITTED');
    expect(
      locatorRowsForSpans(
        sourceEvidence,
        sourceEvidence.inspectSource(committed.sourceId)!.spans.map((span) => span.evidenceSpanId),
      ),
    ).toEqual([{ format: 'docx', paragraph: 1 }]);
    const pdf = sourceEvidence.commitPreparedFile(
      await sourceEvidence.prepareFileIngestion(command('real.pdf', 'application/pdf', buildPdf(['Sandboxed PDF text']), 'real-pdf')),
    );
    expect(
      locatorRowsForSpans(
        sourceEvidence,
        sourceEvidence.inspectSource(pdf.sourceId)!.spans.map((span) => span.evidenceSpanId),
      ),
    ).toEqual([{ format: 'pdf', page: 1 }]);
    const xlsx = sourceEvidence.commitPreparedFile(
      await sourceEvidence.prepareFileIngestion(
        command(
          'real.xlsx',
          'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
          await buildXlsx([{ name: 'Summary', cells: [['A1', 'Sandboxed XLSX']] }]),
          'real-xlsx',
        ),
      ),
    );
    expect(
      locatorRowsForSpans(
        sourceEvidence,
        sourceEvidence.inspectSource(xlsx.sourceId)!.spans.map((span) => span.evidenceSpanId),
      ),
    ).toEqual([{ format: 'xlsx', sheet: 'Summary', cell: 'A1' }]);
    const pptx = sourceEvidence.commitPreparedFile(
      await sourceEvidence.prepareFileIngestion(
        command(
          'real.pptx',
          'application/vnd.openxmlformats-officedocument.presentationml.presentation',
          await buildPptx([{ shapes: [['Shape 1', 'Sandboxed PPTX']] }]),
          'real-pptx',
        ),
      ),
    );
    expect(
      locatorRowsForSpans(
        sourceEvidence,
        sourceEvidence.inspectSource(pptx.sourceId)!.spans.map((span) => span.evidenceSpanId),
      ),
    ).toEqual([{ format: 'pptx', slide: 1, shape: 'Shape 1' }]);
    const html = sourceEvidence.commitPreparedFile(
      await sourceEvidence.prepareFileIngestion(command('real.html', 'text/html', Buffer.from('<html><body><p>Sandboxed HTML</p></body></html>'), 'real-html')),
    );
    expect(
      locatorRowsForSpans(
        sourceEvidence,
        sourceEvidence.inspectSource(html.sourceId)!.spans.map((span) => span.evidenceSpanId),
      ),
    ).toEqual([{ format: 'html', elementPath: 'html/body/p[1]' }]);
    expect(locatorRows(database)).toHaveLength(5);
    // The staging directory is empty again after the commit path read back.
    expect(
      readdirSync(pool.stagingDir(), { recursive: true })
        .map(String)
        .filter((name) => /(?:^|[\\/])(?:in|out|loc)-/.test(name)),
    ).toEqual([]);
  }, 30_000);

  it('maps real worker typed failures to typed import errors, never 503s', async () => {
    const pool = realWorkerPool();
    const { database, sourceEvidence } = harness(pool);
    await expect(sourceEvidence.prepareFileIngestion(command('scan.pdf', 'application/pdf', buildPdfWithoutTextLayer(), 'real-scan'))).rejects.toBeInstanceOf(
      SourceFileImportUnsupported,
    );
    await expect(sourceEvidence.prepareFileIngestion(command('scan.pdf', 'application/pdf', buildPdfWithoutTextLayer(), 'real-scan'))).rejects.toMatchObject({
      code: 'SOURCE_FILE_UNSUPPORTED',
      reasonCode: 'SOURCE_FILE_NO_TEXT_LAYER',
    });
    await expect(
      sourceEvidence.prepareFileIngestion(
        command(
          'broken.docx',
          'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
          Buffer.from('definitely not a zip', 'utf8'),
          'real-broken',
        ),
      ),
    ).rejects.toBeInstanceOf(SourceFileImportInvalid);
    // A typed rejection is a prepare-time refusal: zero business writes.
    expect(database.get('SELECT COUNT(*) AS count FROM se_sources')).toEqual({ count: 0 });
    expect(database.get('SELECT COUNT(*) AS count FROM se_import_receipts')).toEqual({ count: 0 });
    expect(database.get('SELECT COUNT(*) AS count FROM se_span_native_locators')).toEqual({ count: 0 });
    expect(
      readdirSync(pool.stagingDir(), { recursive: true })
        .map(String)
        .filter((name) => /(?:^|[\\/])(?:in|out|loc)-/.test(name)),
    ).toEqual([]);
  }, 30_000);
});

function locatorRowsForSpans(sourceEvidence: SourceEvidence, evidenceSpanIds: readonly string[]) {
  return evidenceSpanIds.map((id) => JSON.parse(findLocator(sourceEvidence, id) ?? 'null'));
}

function findLocator(sourceEvidence: SourceEvidence, evidenceSpanId: string): string | null {
  // SourceEvidence exposes no public locator read; tests go through the
  // repository seam the owner itself uses.
  const repository = (
    sourceEvidence as unknown as {
      repository: { findSpanNativeLocator(id: string): string | null };
    }
  ).repository;
  return repository.findSpanNativeLocator(evidenceSpanId);
}
