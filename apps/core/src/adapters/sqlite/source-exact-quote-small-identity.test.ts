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
  for (let index = 0; index < 2; index += 1) {
    await commitFileFixture(source, {
      importRequestId: `small-import-${index}`,
      fileOriginId: `small-origin-${index}`,
      userId: 'user-1',
      mode: 'IMPORT_ONLY',
      displayName: `small-${index}.md`,
      permissionGeneration: 1,
      originalBytes: Buffer.from(`distinct small identity ${index}`),
      target: null,
      receivedAtMs: 1,
    });
  }
  const execution = persistence.exactQuoteIndex.execution;
  const claim = execution.claimDue(Date.now(), 1, 30_000)[0]!;
  return { db, source, execution, claim };
}

it('does not resolve the selected work receipt again while reading small-document index content', async () => {
  const f = await fixture();
  const run = f.db.run.bind(f.db);
  const plans: string[] = [];
  vi.spyOn(f.db, 'run').mockImplementation((sql, ...parameters) => {
    if (sql.includes('INSERT INTO se_exact_quote_index (rowid, content)')) {
      plans.push(...f.db.all<{ detail: string }>(`EXPLAIN QUERY PLAN ${sql}`, ...parameters).map((row) => row.detail));
    }
    return run(sql, ...parameters);
  });
  await f.execution.executeClaim(f.claim, new AbortController().signal);
  expect(plans.length).toBeGreaterThan(0);
  expect(plans.join('\n')).not.toMatch(/(?:SEARCH|SCAN) work\b/u);
  expect(f.db.get('SELECT count(*) AS count FROM se_exact_quote_index')).toEqual({ count: 2 });
  await expect(f.source.resolveExactQuote({ quote: 'distinct small identity 1' })).resolves.toMatchObject({ outcome: 'UNIQUE' });
});

it('rejects a work identity paired with another valid revision without indexing or retaining its empty document', async () => {
  const f = await fixture();
  const other = f.db.get<{ source_revision_id: string }>('SELECT source_revision_id FROM se_exact_quote_index_work WHERE receipt_id <> ?', f.claim.receiptId)!;
  f.db.run('UPDATE se_exact_quote_index_work SET source_revision_id = ? WHERE receipt_id = ?', other.source_revision_id, f.claim.receiptId);
  await f.execution.executeClaim(f.claim, new AbortController().signal);
  expect(f.db.get('SELECT count(*) AS count FROM se_exact_quote_index')).toEqual({ count: 1 });
  expect(f.db.get('SELECT count(*) AS count FROM se_exact_quote_documents WHERE evidence_id = ?', f.claim.evidenceId)).toEqual({ count: 0 });
  expect(f.db.get("SELECT count(*) AS count FROM se_exact_quote_index_work WHERE status = 'done'")).toEqual({ count: 2 });
});

it('rolls back indexed content and both receipts when settlement fails, then retries the same claim', async () => {
  const f = await fixture();
  const run = f.db.run.bind(f.db);
  const failure = new Error('synthetic settlement failure');
  const spy = vi.spyOn(f.db, 'run').mockImplementation((sql, ...parameters) => {
    if (sql.includes('UPDATE se_exact_quote_index_work AS work NOT INDEXED')) throw failure;
    return run(sql, ...parameters);
  });
  await expect(f.execution.executeClaim(f.claim, new AbortController().signal)).rejects.toBe(failure);
  spy.mockRestore();
  expect(f.db.get('SELECT count(*) AS count FROM se_exact_quote_index')).toEqual({ count: 0 });
  expect(f.db.get("SELECT count(*) AS count FROM se_exact_quote_index_work WHERE status = 'done'")).toEqual({ count: 0 });
  await f.execution.executeClaim(f.claim, new AbortController().signal);
  expect(f.db.get('SELECT count(*) AS count FROM se_exact_quote_index')).toEqual({ count: 2 });
});

it('settles the selected rows by integer identity without a second text-key lookup', async () => {
  const f = await fixture();
  const run = f.db.run.bind(f.db);
  const plans: string[] = [];
  vi.spyOn(f.db, 'run').mockImplementation((sql, ...parameters) => {
    if (sql.includes('UPDATE se_exact_quote_index_work AS work NOT INDEXED')) {
      plans.push(...f.db.all<{ detail: string }>(`EXPLAIN QUERY PLAN ${sql}`, ...parameters).map((row) => row.detail));
    }
    return run(sql, ...parameters);
  });
  await f.execution.executeClaim(f.claim, new AbortController().signal);
  expect(plans.length).toBeGreaterThan(0);
  expect(plans.join('\n')).toContain('USING INTEGER PRIMARY KEY (rowid=?)');
  expect(plans.join('\n')).not.toContain('sqlite_autoindex_se_exact_quote_index_work_1');
  expect(plans.join('\n')).not.toMatch(/SCAN work\b/u);
  expect(f.db.get("SELECT count(*) AS count FROM se_exact_quote_index_work WHERE status = 'done'")).toEqual({ count: 2 });
});

it('preserves a full-width SQLite row identity without rounding through JavaScript numbers', async () => {
  const f = await fixture();
  f.db.run('UPDATE se_exact_quote_index_work SET rowid = 9223372036854775806 WHERE receipt_id = ?', f.claim.receiptId);
  f.db.run('UPDATE se_exact_quote_index_work SET rowid = 9223372036854775807 WHERE receipt_id <> ?', f.claim.receiptId);
  await f.execution.executeClaim(f.claim, new AbortController().signal);
  expect(f.db.get("SELECT count(*) AS count FROM se_exact_quote_index_work WHERE status = 'done'")).toEqual({ count: 2 });
  expect(f.db.get('SELECT count(*) AS count FROM se_exact_quote_index')).toEqual({ count: 2 });
});
