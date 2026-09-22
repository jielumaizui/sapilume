import { createHash } from 'node:crypto';
import { productionResourceCleanupPolicy } from '../support/resource-cleanup.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { SqliteDataLifecycleRepository } from '../adapters/sqlite/data-lifecycle-repository.js';
import { openDatabase, type SqliteDatabase } from '../adapters/sqlite/database.js';
import { runMigrations } from '../adapters/sqlite/migrations.js';
import { SqliteSourceEvidenceRepository } from '../adapters/sqlite/source-evidence-repository.js';
import { defaultMigrationsDir } from '../composition/paths.js';
import { DataLifecycle } from '../modules/data-lifecycle/data-lifecycle.js';
import { exactDataUseScope } from '../modules/data-lifecycle/data-lifecycle-contract.js';
import { SourceEvidence } from '../modules/source-evidence/source-evidence.js';
import { ReadModelStore } from '../support/read-models/read-model-store.js';
import { type ImportManualFileCommand, SourceIngestion } from './source-ingestion.js';

const directories: string[] = [];
const databases: SqliteDatabase[] = [];

function harness() {
  const directory = mkdtempSync(join(tmpdir(), 'sapilume-global-ingestion-'));
  directories.push(directory);
  const database = openDatabase(join(directory, 'sapilume.db'), 1_000);
  databases.push(database);
  runMigrations(database, defaultMigrationsDir);
  database.run(`INSERT INTO uc_users VALUES ('user-1', 'en', 'done', 1, 1)`);
  const dataLifecycle = new DataLifecycle(new SqliteDataLifecycleRepository(database, new ReadModelStore(database)));
  const sourceEvidence = new SourceEvidence(new SqliteSourceEvidenceRepository(database, new ReadModelStore(database)), dataLifecycle);
  let enqueueCount = 0;
  let distillationTerminalResult: string | null = null;
  const ingestion = new SourceIngestion(sourceEvidence, {
    transact: <T>(operation: () => T) => database.transaction(operation),
    grantFileImportUse: ({ userId, operationId }) =>
      dataLifecycle.grantUse({
        useKind: 'NEW_FILE_IMPORT',
        userId,
        scope: exactDataUseScope({ operation: operationId }),
      }),
    enqueueDistillation: ({ sourceRevisionId }) => {
      enqueueCount += 1;
      const operationId = `distillation-${enqueueCount}`;
      const triggerId = `distillation-trigger-${enqueueCount}`;
      database.run(
        `INSERT INTO cg_triggers (
           trigger_id, kind, source_revision_id, target_span_refs_json,
           context_span_refs_json, observed_deletion_generation, processor_version,
           priority, subject_key, created_at_ms
         ) VALUES (?, 'AUTOMATIC_WINDOW', ?, '[]', '[]', 0, 'test', 50, ?, 1)`,
        triggerId,
        sourceRevisionId,
        `file:${sourceRevisionId}`,
      );
      database.run(
        `INSERT INTO cg_operations (
           operation_id, trigger_id, state, input_digest, due_at_ms, created_at_ms, updated_at_ms
         ) VALUES (?, ?, 'received', 'digest', 1, 1, 1)`,
        operationId,
        triggerId,
      );
      return operationId;
    },
    readDistillationTerminalResult: () => distillationTerminalResult,
  });
  return {
    database,
    ingestion,
    enqueueCount: () => enqueueCount,
    setDistillationTerminalResult: (value: string | null) => {
      distillationTerminalResult = value;
    },
  };
}

function command(overrides: Partial<ImportManualFileCommand> = {}): ImportManualFileCommand {
  return {
    importRequestId: 'import-1',
    userId: 'user-1',
    mode: 'IMPORT_ONLY' as const,
    fileName: '/untrusted/path/notes.md',
    declaredContentType: 'text/markdown',
    bytes: Buffer.from('same bytes', 'utf8'),
    maxSizeBytes: 10 * 1024 * 1024,
    target: null,
    ...overrides,
  };
}

afterEach(() => {
  productionResourceCleanupPolicy.run('source ingestion fixture cleanup failed', [
    ...databases.map(() => () => databases.pop()?.close()),
    ...directories.map(() => () => rmSync(directories.pop()!, { recursive: true, force: true })),
  ]);
});

describe('global SourceIngestion composition', () => {
  it('preserves every canonical UTF-8 byte except the BOM and stores exact paragraph spans', async () => {
    const { database, ingestion } = harness();
    const canonicalText = 'A\u0301\r\n\r\n中文🙂\n\nlast\r\n';
    const canonical = Buffer.from(canonicalText, 'utf8');
    const original = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), canonical]);

    const result = await ingestion.importManualFile(
      command({
        fileName: 'C:\\untrusted\\nested\\evidence.md',
        bytes: original,
      }),
    );

    expect(result).toMatchObject({
      outcome: 'COMMITTED',
      originalByteLength: original.byteLength,
      canonicalByteLength: canonical.byteLength,
      transformCode: 'UTF8_BOM_STRIPPED',
    });
    expect(database.get<{ display_name: string }>('SELECT display_name FROM se_source_organizations WHERE source_id = ?', result.sourceId)?.display_name).toBe(
      'evidence.md',
    );
    expect(
      database.get<{ payload: Buffer }>(
        `SELECT content.payload
       FROM se_content_objects AS content
       JOIN se_source_revisions AS revision ON revision.content_id = content.content_id
       WHERE revision.source_revision_id = ?`,
        result.sourceRevisionId,
      )?.payload,
    ).toEqual(canonical);
    expect(
      database.get(
        `SELECT parser_id, parser_version, input_byte_length, input_sha256,
              output_sha256, warnings_json
       FROM se_source_representations WHERE source_revision_id = ?`,
        result.sourceRevisionId,
      ),
    ).toEqual({
      parser_id: 'markdown',
      parser_version: 1,
      input_byte_length: original.byteLength,
      input_sha256: createHash('sha256').update(original).digest('hex'),
      output_sha256: createHash('sha256').update(canonical).digest('hex'),
      warnings_json: '["UTF8_BOM_STRIPPED"]',
    });

    const parts = ['A\u0301', '中文🙂', 'last\r\n'];
    const firstEnd = Buffer.byteLength(parts[0]!, 'utf8');
    const secondStart = firstEnd + Buffer.byteLength('\r\n\r\n', 'utf8');
    const secondEnd = secondStart + Buffer.byteLength(parts[1]!, 'utf8');
    const thirdStart = secondEnd + Buffer.byteLength('\n\n', 'utf8');
    expect(
      database.all<{
        start_utf8_byte: number;
        end_utf8_byte: number;
        quote_sha256: string;
        line_start: number;
        line_end: number;
      }>(
        `SELECT start_utf8_byte, end_utf8_byte, quote_sha256, line_start, line_end
       FROM se_evidence_spans WHERE evidence_id = ? ORDER BY start_utf8_byte`,
        result.evidenceId,
      ),
    ).toEqual([
      {
        start_utf8_byte: 0,
        end_utf8_byte: firstEnd,
        quote_sha256: createHash('sha256').update(parts[0]!, 'utf8').digest('hex'),
        line_start: 1,
        line_end: 1,
      },
      {
        start_utf8_byte: secondStart,
        end_utf8_byte: secondEnd,
        quote_sha256: createHash('sha256').update(parts[1]!, 'utf8').digest('hex'),
        line_start: 3,
        line_end: 3,
      },
      {
        start_utf8_byte: thirdStart,
        end_utf8_byte: canonical.byteLength,
        quote_sha256: createHash('sha256').update(parts[2]!, 'utf8').digest('hex'),
        line_start: 5,
        line_end: 6,
      },
    ]);
  });

  it('rejects invalid files before committing Source, receipt, or authorization state', async () => {
    const { database, ingestion } = harness();
    const cases: Array<{ input: ImportManualFileCommand; code: string }> = [
      {
        input: command({ importRequestId: 'bad-utf8', bytes: Buffer.from([0xff]) }),
        code: 'SOURCE_FILE_IMPORT_INVALID',
      },
      { input: command({ importRequestId: 'empty', bytes: Buffer.alloc(0) }), code: 'SOURCE_FILE_IMPORT_INVALID' },
      {
        input: command({ importRequestId: 'bom-only', bytes: Buffer.from([0xef, 0xbb, 0xbf]) }),
        code: 'SOURCE_FILE_IMPORT_INVALID',
      },
      {
        input: command({ importRequestId: 'large', bytes: Buffer.from('xx'), maxSizeBytes: 1 }),
        code: 'FILE_TOO_LARGE',
      },
      {
        input: command({ importRequestId: 'extension', fileName: 'image.png', declaredContentType: 'image/png' }),
        code: 'SOURCE_FILE_IMPORT_INVALID',
      },
      {
        input: command({ importRequestId: 'mime', declaredContentType: 'image/png' }),
        code: 'SOURCE_FILE_IMPORT_INVALID',
      },
      {
        input: command({ importRequestId: 'name-bytes', fileName: `${'界'.repeat(170)}.md` }),
        code: 'SOURCE_FILE_IMPORT_INVALID',
      },
      {
        input: command({ importRequestId: 'name-characters', fileName: `${'a'.repeat(510)}.md` }),
        code: 'SOURCE_FILE_IMPORT_INVALID',
      },
    ];
    for (const testCase of cases) {
      await expect(ingestion.importManualFile(testCase.input)).rejects.toThrowError(expect.objectContaining({ code: testCase.code }));
    }
    for (const table of ['se_sources', 'se_import_receipts', 'se_source_representations', 'dl_data_use_grants'] as const) {
      expect(database.get<{ count: number }>(`SELECT count(*) AS count FROM ${table}`)?.count).toBe(0);
    }
  });

  it('accepts the Chromium markdown media type without weakening extension pairing', async () => {
    const { ingestion } = harness();

    await expect(ingestion.importManualFile(command({ importRequestId: 'chromium-markdown', declaredContentType: 'text/x-markdown' }))).resolves.toMatchObject({
      outcome: 'COMMITTED',
      transformCode: 'IDENTITY',
    });
  });

  it('rejects a replay whose durable request facts changed without creating side effects', async () => {
    const { database, ingestion, enqueueCount } = harness();
    const first = await ingestion.importManualFile(command());

    await expect(ingestion.importManualFile(command({ mode: 'IMPORT_AND_DISTILL' }))).rejects.toThrowError(
      expect.objectContaining({ code: 'IMPORT_REQUEST_CONFLICT' }),
    );

    // A changed upload name does not redefine request identity or silently
    // mutate SourceOrganization; rename is a separate SourceEvidence command.
    await expect(ingestion.importManualFile(command({ fileName: '/other/location/renamed.md' }))).resolves.toMatchObject({
      outcome: 'REPLAYED',
      sourceId: first.sourceId,
    });
    expect(database.get<{ display_name: string }>('SELECT display_name FROM se_source_organizations WHERE source_id = ?', first.sourceId)?.display_name).toBe(
      'notes.md',
    );

    await expect(ingestion.importManualFile(command())).resolves.toMatchObject({
      outcome: 'REPLAYED',
      sourceId: first.sourceId,
      mode: 'IMPORT_ONLY',
      distillationOperationId: null,
    });
    expect(enqueueCount()).toBe(0);
    expect(database.get<{ count: number }>('SELECT count(*) AS count FROM se_sources')?.count).toBe(1);
    expect(database.get<{ count: number }>('SELECT count(*) AS count FROM se_import_receipts')?.count).toBe(1);
    expect(database.get<{ count: number }>('SELECT count(*) AS count FROM dl_data_use_grants')?.count).toBe(1);
  });

  it('replays a committed import after its response is lost, while a new intent creates a new Source', async () => {
    const { database, ingestion, enqueueCount } = harness();
    const input = command({ mode: 'IMPORT_AND_DISTILL' });
    await expect(
      (async () => {
        await ingestion.importManualFile(input);
        throw new Error('response lost after commit');
      })(),
    ).rejects.toThrow('response lost after commit');

    const replay = await ingestion.importManualFile(input);
    expect(replay.outcome).toBe('REPLAYED');
    expect(replay.distillationOperationId).toBe('distillation-1');
    expect(enqueueCount()).toBe(1);
    for (const table of ['se_sources', 'se_import_receipts', 'dl_data_use_grants'] as const) {
      expect(database.get<{ count: number }>(`SELECT count(*) AS count FROM ${table}`)?.count).toBe(1);
    }
    const next = await ingestion.importManualFile({ ...input, importRequestId: 'explicit-new-import' });
    expect(next.outcome).toBe('COMMITTED');
    expect(next.sourceId).not.toBe(replay.sourceId);
    expect(enqueueCount()).toBe(2);
    expect(database.get<{ count: number }>('SELECT count(*) AS count FROM se_sources')?.count).toBe(2);
  });

  it('freezes the original distillation terminal result on replay without enqueuing again', async () => {
    const { database, ingestion, enqueueCount, setDistillationTerminalResult } = harness();
    const input = command({ mode: 'IMPORT_AND_DISTILL' });
    const first = await ingestion.importManualFile(input);
    expect(first.distillationOperationId).toBe('distillation-1');
    expect(enqueueCount()).toBe(1);

    setDistillationTerminalResult('completed');
    await expect(ingestion.importManualFile(input)).resolves.toMatchObject({
      outcome: 'REPLAYED',
      distillationOperationId: 'distillation-1',
    });
    expect(enqueueCount()).toBe(1);
    expect(
      database.get<{ terminal_result: string }>('SELECT terminal_result FROM se_import_receipts WHERE import_request_id = ?', input.importRequestId)
        ?.terminal_result,
    ).toBe('completed');
  });

  it('serializes concurrent replay at the owner transaction without a second grant or MODEL work item', async () => {
    const { database, ingestion, enqueueCount } = harness();
    const input = command({ mode: 'IMPORT_AND_DISTILL' });

    const results = await Promise.all([ingestion.importManualFile(input), ingestion.importManualFile(input)]);

    expect(results.map(({ outcome }) => outcome).sort()).toEqual(['COMMITTED', 'REPLAYED']);
    expect(new Set(results.map(({ sourceId }) => sourceId)).size).toBe(1);
    expect(new Set(results.map(({ distillationOperationId }) => distillationOperationId))).toEqual(new Set(['distillation-1']));
    expect(enqueueCount()).toBe(1);
    expect(database.get<{ count: number }>('SELECT COUNT(*) AS count FROM se_import_receipts')?.count).toBe(1);
    expect(database.get<{ count: number }>('SELECT COUNT(*) AS count FROM dl_data_use_grants')?.count).toBe(1);
  });
});
