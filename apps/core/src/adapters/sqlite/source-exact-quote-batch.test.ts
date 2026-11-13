import { afterEach, expect, it, vi } from 'vitest';
import { createSourceEvidencePersistenceComposition } from '../../composition/source-evidence-persistence-composition.js';
import { SourceEvidence } from '../../modules/source-evidence/source-evidence.js';
import { ReadModelStore } from '../../support/read-models/read-model-store.js';
import { createGlobalSchemaTestHarness, defaultMigrationsDir, join, runMigrations } from '../../test-support/global-schema-test-support.js';
import { commitFileFixture } from '../../test-support/source-evidence-fixture.js';

const harness = createGlobalSchemaTestHarness();
afterEach(() => {
  vi.restoreAllMocks();
  harness.cleanup();
});

async function fixture() {
  const db = harness.databaseAt(join(harness.temporaryDirectory(), 'synthetic.db'));
  runMigrations(db, defaultMigrationsDir);
  db.run("INSERT INTO uc_users VALUES ('user-1', 'en', 'done', 1, 1)");
  const persistence = createSourceEvidencePersistenceComposition(db, new ReadModelStore(db), 'darwin');
  const source = new SourceEvidence(persistence.repository, { deletionBarrierFor: () => null });
  const text = `${'x'.repeat(8 * 64 * 1024)}unique batch tail`;
  await commitFileFixture(source, {
    importRequestId: 'batch-import',
    fileOriginId: 'batch-origin',
    userId: 'user-1',
    mode: 'IMPORT_ONLY',
    displayName: 'batch.md',
    permissionGeneration: 1,
    originalBytes: Buffer.from(text),
    target: null,
    receivedAtMs: 1,
  });
  const repository = persistence.repository.exactQuoteIndex;
  const execution = persistence.exactQuoteIndex.execution;
  const claim = execution.claimDue(Date.now(), 1, 30_000)[0]!;
  const progress = () =>
    db.get<{ offset: number; chunks: number; status: string }>(
      'SELECT next_utf8_byte_offset AS offset, next_chunk_ordinal AS chunks, status FROM se_exact_quote_index_work',
    )!;
  return { db, source, repository, execution, claim, progress, text };
}

it('publishes four original chunks per bounded transaction and preserves exact quote resolution', async () => {
  const f = await fixture();
  const original = f.db.transaction.bind(f.db);
  const advances: number[] = [];
  vi.spyOn(f.db, 'transaction').mockImplementation((operation) => {
    const before = f.progress().chunks;
    const result = original(operation);
    const advance = f.progress().chunks - before;
    if (advance > 0) advances.push(advance);
    return result;
  });
  await f.execution.executeClaim(f.claim, new AbortController().signal);
  expect(advances).toEqual([4, 4, 1]);
  expect(f.progress()).toEqual({ offset: Buffer.byteLength(f.text), chunks: 9, status: 'done' });
  await expect(f.source.resolveExactQuote({ quote: 'unique batch tail' })).resolves.toMatchObject({ outcome: 'UNIQUE' });
});

it('cancels at the bounded batch edge and resumes the same durable progress without duplicate documents', async () => {
  const f = await fixture();
  const controller = new AbortController();
  const original = f.db.transaction.bind(f.db);
  const transaction = vi.spyOn(f.db, 'transaction').mockImplementation((operation) => {
    const result = original(operation);
    if (f.progress().chunks > 0) controller.abort();
    return result;
  });
  await expect(f.execution.executeClaim(f.claim, controller.signal)).rejects.toThrow('EXACT_QUOTE_INDEX_ABORTED');
  transaction.mockRestore();
  expect(f.progress()).toEqual({ offset: 4 * 64 * 1024, chunks: 4, status: 'processing' });
  f.repository.retryClaim(f.repository.findClaimed(f.claim.receiptId)!, 'SYNTHETIC_CANCEL', 0);
  const resumed = f.execution.claimDue(Date.now(), 1, 30_000)[0]!;
  expect(resumed.claimToken).not.toBe(f.claim.claimToken);
  await f.execution.executeClaim(resumed, new AbortController().signal);
  expect(f.db.get('SELECT count(*) AS count FROM se_exact_quote_documents')).toEqual({ count: 9 });
  expect(f.progress()).toMatchObject({ chunks: 9, status: 'done' });
  await expect(f.source.resolveExactQuote({ quote: 'unique batch tail' })).resolves.toMatchObject({ outcome: 'UNIQUE' });
});

it('rolls back every document and progress field when the third insert in a batch fails', async () => {
  const f = await fixture();
  const original = f.db.run.bind(f.db);
  const failure = new Error('synthetic third FTS insertion failure');
  let inserts = 0;
  const run = vi.spyOn(f.db, 'run').mockImplementation((sql, ...parameters) => {
    if (sql === 'INSERT INTO se_exact_quote_index (rowid, content) VALUES (?, ?)') {
      inserts += 1;
      if (inserts === 3) throw failure;
    }
    return original(sql, ...parameters);
  });
  await expect(f.execution.executeClaim(f.claim, new AbortController().signal)).rejects.toBe(failure);
  run.mockRestore();
  expect(f.progress()).toEqual({ offset: 0, chunks: 0, status: 'processing' });
  expect(f.db.get('SELECT count(*) AS count FROM se_exact_quote_documents')).toEqual({ count: 1 });
  expect(f.db.get('SELECT count(*) AS count FROM se_exact_quote_index')).toEqual({ count: 0 });
  await f.execution.executeClaim(f.claim, new AbortController().signal);
  expect(f.progress()).toMatchObject({ chunks: 9, status: 'done' });
});
