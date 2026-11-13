import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SqliteCognitionExternalEvidencePlanStore } from '../../adapters/sqlite/cognition-external-evidence-plan-store.js';
import { WEB_SOURCE_EXPIRY_SQL } from '../../adapters/sqlite/source-evidence-document-store.js';
import { createSourceEvidencePersistenceComposition } from '../../composition/source-evidence-persistence-composition.js';
import { ReadModelStore } from '../../support/read-models/read-model-store.js';
import { createGlobalSchemaTestHarness, defaultMigrationsDir, runMigrations } from '../../test-support/global-schema-test-support.js';
import { SourceEvidence } from './source-evidence.js';
import { SourceWebCommitService } from './source-web-commit-service.js';

const harness = createGlobalSchemaTestHarness();
afterEach(() => {
  try {
    harness.cleanup();
  } finally {
    vi.useRealTimers();
  }
});

const digest = (character: string) => character.repeat(64);
const nowMs = Date.UTC(2026, 8, 23, 4, 0, 0);

function fixture() {
  const database = harness.databaseAt(join(harness.temporaryDirectory(), 'sapilume.db'));
  runMigrations(database, defaultMigrationsDir);
  database.run("INSERT INTO uc_users VALUES ('user-1', 'en', 'done', 1, 1)");
  database.run(
    `INSERT INTO se_external_search_operations (
       operation_id, user_id, trigger_kind, priority_rank, status,
       gap_id, gap_generation, judgment_revision_id, checkpoint_id,
       initial_plan_id, initial_plan_digest, current_plan_id, current_plan_digest,
       current_plan_generation, round_cursor, causal_root_ref, auto_search_depth,
       profile_id, profile_generation, destination_fingerprint, credential_ref,
       credential_slot_ordinal, quota_pool_ref, authorization_id, authorization_generation,
       search_permission_id, fetch_permission_id, data_permission_generation,
       deletion_generation, restore_epoch, reserved_search_requests,
       reserved_search_credits, reserved_fetch_requests, reserved_fetch_bytes,
       reserved_cost_microusd, maximum_fetch_bytes, budget_day_key, budget_month_key,
       not_before_ms, generation, created_at_ms, updated_at_ms
     ) VALUES (
       'operation-1', 'user-1', 'USER_REQUEST', 0, 'FETCHING',
       'gap-1', 1, 'revision-1', 'checkpoint-1',
       'plan-1', ?, 'plan-1', ?, 1, 1, 'user-request:span-1', 0,
       'profile-1', 1, 'destination-1', 'credential-1', 1, 'pool-1',
       'authorization-1', 1, 'search-grant', 'fetch-grant', 2, 0, 0,
       0, 0, 0, 0, 0, 20480, '2026-09-23', '2026-09', ?, 1, ?, ?
     )`,
    digest('a'),
    digest('a'),
    nowMs,
    nowMs,
    nowMs,
  );
  database.run(
    `INSERT INTO se_external_search_results (
       result_id, operation_id, round_ordinal, result_ordinal, title,
       canonical_url, published_at_ms, provider_score, metadata_digest,
       provenance_group_key, fetch_state, rejection_reason, created_at_ms
     ) VALUES ('result-1', 'operation-1', 1, 1, 'Public report',
               'https://example.com/report', ?, 0.9, ?, ?,
               'NOT_ATTEMPTED', NULL, ?)`,
    nowMs - 1_000,
    digest('b'),
    digest('c'),
    nowMs,
  );
  const persistence = createSourceEvidencePersistenceComposition(database, new ReadModelStore(database));
  return {
    database,
    repository: persistence.repository,
    sourceEvidence: new SourceEvidence(persistence.repository, { deletionBarrierFor: () => null }),
    service: new SourceWebCommitService(persistence.repository),
  };
}

function input() {
  return {
    operationId: 'operation-1',
    resultId: 'result-1',
    userId: 'user-1',
    displayName: 'Public report',
    resultUrl: 'https://example.com/report',
    canonicalUrl: 'https://example.com/report',
    originalBytes: Buffer.from('First public paragraph.\n\nSecond public paragraph.'),
    canonicalBytes: Buffer.from('First public paragraph.\n\nSecond public paragraph.'),
    parserId: 'text' as const,
    parserVersion: 1,
    licensingClass: 'DECLARED_CC0' as const,
    warnings: [],
    permissionGeneration: 2,
    deletionGeneration: 0,
    retrievedAtMs: nowMs,
    publishedAtMs: nowMs - 1_000,
    author: 'Researcher',
    publisher: 'Example Institute',
    expiresAtMs: nowMs + 30 * 86_400_000,
    provenanceGroupKey: digest('c'),
  };
}

describe('SourceWebCommitService', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(nowMs);
  });

  it('keeps provider metadata out of Evidence and commits only readable parsed content with exact spans', () => {
    const { database, service, sourceEvidence } = fixture();
    expect(database.get('SELECT count(*) AS count FROM se_sources')).toEqual({ count: 0 });
    expect(database.all<{ name: string }>('PRAGMA table_info(se_external_search_results)').some((column) => column.name === 'snippet')).toBe(false);

    const committed = service.commit(input());
    expect(committed).toMatchObject({ outcome: 'COMMITTED', evidenceSpanIds: [expect.any(String), expect.any(String)] });
    expect(database.get('SELECT source_kind FROM se_sources')).toEqual({ source_kind: 'WEB' });
    expect(database.get('SELECT revision_kind FROM se_source_revisions')).toEqual({ revision_kind: 'WEB_FETCH_V1' });
    expect(database.get('SELECT representation_class, canonical_url, content_sha256 FROM se_web_source_receipts')).toEqual({
      representation_class: 'READABLE_WEB_DOCUMENT_V1',
      canonical_url: 'https://example.com/report',
      content_sha256: committed.contentSha256,
    });
    expect(sourceEvidence.read({ mode: 'EXACT_SPANS', purpose: 'USER_INSPECTION', evidenceSpanIds: [committed.evidenceSpanIds[1]!] }).spans[0]?.quote).toBe(
      'Second public paragraph.',
    );

    expect(service.commit(input())).toMatchObject({ outcome: 'REPLAYED', sourceRevisionId: committed.sourceRevisionId });
    expect(database.get('SELECT count(*) AS count FROM se_source_revisions')).toEqual({ count: 1 });
  });

  it('verifies the whole Web body while batching exact spans by revision', () => {
    const { database, service, sourceEvidence, repository } = fixture();
    const web = service.commit(input());
    const contentReads = vi.spyOn(repository, 'readContentObject');
    const spans = sourceEvidence.read({ mode: 'EXACT_SPANS', purpose: 'USER_INSPECTION', evidenceSpanIds: [...web.evidenceSpanIds] }).spans;
    expect(spans.map((span) => span.quote)).toEqual(['First public paragraph.', 'Second public paragraph.']);
    expect(contentReads).toHaveBeenCalledTimes(1);
    database.run(
      'UPDATE se_content_objects SET payload = ? WHERE content_id IN (SELECT content_id FROM se_source_revisions WHERE source_id = ?)',
      Buffer.from('First public paragraph.\n\nCorrupt second paragraph.'),
      web.sourceId,
    );
    expect(() => sourceEvidence.read({ mode: 'EXACT_SPANS', purpose: 'USER_INSPECTION', evidenceSpanIds: [web.evidenceSpanIds[0]!] })).toThrowError(
      expect.objectContaining({ code: 'SOURCE_EVIDENCE_STATE_CORRUPT' }),
    );
  });

  it('verifies a Web inspection body once for its metadata and spans, without reusing it on later reads', () => {
    const { database, service, sourceEvidence, repository } = fixture();
    const web = service.commit(input());
    const contentReads = vi.spyOn(repository, 'readContentObject');
    const metadataReads = vi.spyOn(repository, 'findWebSourceReadMetadata');
    try {
      const detail = sourceEvidence.inspectSource(web.sourceId);
      expect(detail?.web?.provenance).toBe('LIVE_RECEIPT');
      expect(detail?.spans.map((span) => span.quote)).toEqual(['First public paragraph.', 'Second public paragraph.']);
      expect(contentReads).toHaveBeenCalledTimes(1);
      expect(metadataReads).toHaveBeenCalledTimes(1);
      contentReads.mockClear();
      database.run(
        'UPDATE se_content_objects SET payload = ? WHERE content_id IN (SELECT content_id FROM se_source_revisions WHERE source_id = ?)',
        Buffer.from('First public paragraph.\n\nCorrupt second paragraph.'),
        web.sourceId,
      );
      expect(() => sourceEvidence.inspectSource(web.sourceId)).toThrowError(expect.objectContaining({ code: 'SOURCE_EVIDENCE_STATE_CORRUPT' }));
      expect(contentReads).toHaveBeenCalledTimes(1);
    } finally {
      contentReads.mockRestore();
      metadataReads.mockRestore();
    }
  });

  it('withholds Web quotes when the verified body expires before inspection spans are read', () => {
    const { service, sourceEvidence, repository } = fixture();
    const request = { ...input(), expiresAtMs: nowMs + 1 };
    const web = service.commit(request);
    const findSpans = repository.findSpanJoinsForSource.bind(repository);
    const spansRead = vi.spyOn(repository, 'findSpanJoinsForSource').mockImplementation((query) => {
      vi.setSystemTime(request.expiresAtMs);
      return findSpans(query);
    });
    try {
      const detail = sourceEvidence.inspectSource(web.sourceId);
      expect(detail?.spans).toHaveLength(2);
      expect(detail?.spans.every((span) => span.quote === '' && !span.eligibleForCognition && !span.eligibleForContext)).toBe(true);
    } finally {
      spansRead.mockRestore();
    }
  });

  it('rolls back Source and receipt when a caller cannot supply the licensed-content class', () => {
    const { database, service } = fixture();
    expect(() => service.commit({ ...input(), licensingClass: 'PUBLIC_READABLE' as never })).toThrow();
    expect(database.get('SELECT count(*) AS count FROM se_sources')).toEqual({ count: 0 });
    expect(database.get('SELECT count(*) AS count FROM se_web_source_receipts')).toEqual({ count: 0 });
  });

  it('keeps re-fetches of one URL in separate retention-scoped Sources while folding their provenance', () => {
    const { database, service, sourceEvidence } = fixture();
    database.run(
      `INSERT INTO se_external_search_results (
         result_id, operation_id, round_ordinal, result_ordinal, title,
         canonical_url, published_at_ms, provider_score, metadata_digest,
         provenance_group_key, fetch_state, rejection_reason, created_at_ms
       ) SELECT 'result-2', operation_id, round_ordinal, 2, title, canonical_url,
                published_at_ms, provider_score, metadata_digest,
                provenance_group_key, fetch_state, rejection_reason, created_at_ms
         FROM se_external_search_results WHERE result_id = 'result-1'`,
    );
    const first = service.commit(input());
    const second = service.commit({ ...input(), resultId: 'result-2', expiresAtMs: nowMs + 60 * 86_400_000 });
    expect(second.sourceId).not.toBe(first.sourceId);
    expect(database.get('SELECT count(*) AS count FROM se_sources')).toEqual({ count: 2 });
    const provenance = sourceEvidence.evidenceProvenance([first.evidenceSpanIds[0]!, second.evidenceSpanIds[0]!]);
    expect(new Set(provenance.items.map((item) => item.provenanceGroupKey)).size).toBe(1);
    const cut = new SqliteCognitionExternalEvidencePlanStore(database);
    const currentCut = cut.relations.currentWebSourceCut('gap-1', nowMs + 1);
    expect(currentCut).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ sourceRevisionId: first.sourceRevisionId, evidenceSpanId: first.evidenceSpanIds[0] }),
        expect.objectContaining({ sourceRevisionId: second.sourceRevisionId, evidenceSpanId: second.evidenceSpanIds[0] }),
      ]),
    );
    expect(currentCut.map((ref) => ref.evidenceSpanId).sort()).toEqual([...first.evidenceSpanIds, ...second.evidenceSpanIds].sort());
    expect(database.get('SELECT count(*) AS count FROM se_source_revisions WHERE revision_seq = 1')).toEqual({ count: 2 });
    try {
      vi.setSystemTime(nowMs + 31 * 86_400_000);
      expect(sourceEvidence.web.expiredTargets(Date.now(), 10)).toEqual([{ sourceId: first.sourceId, sourceGeneration: 1 }]);
      const read = sourceEvidence.read({
        mode: 'EXACT_SPANS',
        purpose: 'USER_INSPECTION',
        evidenceSpanIds: [first.evidenceSpanIds[0]!, second.evidenceSpanIds[0]!],
      });
      expect(read.spans[0]?.quote).toBe('');
      expect(read.spans[1]?.quote).toBe('First public paragraph.');
      expect(
        cut.relations
          .currentWebSourceCut('gap-1', Date.now())
          .map((ref) => ref.evidenceSpanId)
          .sort(),
      ).toEqual([...second.evidenceSpanIds].sort());
    } finally {
      vi.setSystemTime(nowMs);
    }
  });

  it('does not expose Web content when its live receipt is absent', () => {
    const { database, service, sourceEvidence } = fixture();
    const committed = service.commit(input());
    database.run('DELETE FROM se_web_source_receipts WHERE source_id = ?', committed.sourceId);
    const span = sourceEvidence.read({
      mode: 'EXACT_SPANS',
      purpose: 'USER_INSPECTION',
      evidenceSpanIds: [committed.evidenceSpanIds[0]!],
    }).spans[0];
    expect(span?.quote).toBe('');
    expect(span?.eligibleForCognition).toBe(false);
    expect(sourceEvidence.inspectSource(committed.sourceId)).toBeNull();
  });

  it('includes portable-restored Web sources in retention expiry cleanup', () => {
    const { database, service, sourceEvidence } = fixture();
    const committed = service.commit(input());
    database.run(
      `INSERT INTO se_portable_web_sources (
         source_id, canonical_url, retrieved_at_ms, published_at_ms,
         author, publisher, content_sha256, expires_at_ms, provenance_group_key
       ) SELECT source_id, canonical_url, retrieved_at_ms, published_at_ms,
                author, publisher, content_sha256, expires_at_ms, provenance_group_key
         FROM se_web_source_receipts WHERE source_id = ?`,
      committed.sourceId,
    );
    database.run('DELETE FROM se_web_source_receipts WHERE source_id = ?', committed.sourceId);
    expect(sourceEvidence.web.expiredTargets(nowMs + 31 * 86_400_000, 10)).toEqual([{ sourceId: committed.sourceId, sourceGeneration: 1 }]);
  });

  it('drives expiry cleanup from due Web receipts instead of scanning unrelated Sources', () => {
    const { database } = fixture();
    const parameterCount = WEB_SOURCE_EXPIRY_SQL.match(/\?/g)?.length ?? 0;
    const bindings = Array.from({ length: parameterCount }, (_, index) => (index === parameterCount - 1 ? 10 : nowMs));
    const plan = database.all<{ detail: string }>(`EXPLAIN QUERY PLAN ${WEB_SOURCE_EXPIRY_SQL}`, ...bindings).map((step) => step.detail);
    expect(plan.join('\n')).not.toMatch(/SCAN source\b/);
    expect(plan.join('\n')).toContain('se_web_source_receipts_expiry');
    expect(plan.join('\n')).toContain('se_portable_web_sources_expiry');
  });

  it('retains a bounded UTF-8 excerpt rather than a fetched whole document', () => {
    const { service, sourceEvidence, database } = fixture();
    const text = `公开摘要。\n\n${'Long public body. '.repeat(1_000)}\n\nPrivate tail marker.`;
    const bytes = Buffer.from(text, 'utf8');
    const committed = service.commit({ ...input(), originalBytes: bytes, canonicalBytes: bytes });
    const quotes = sourceEvidence.read({ mode: 'EXACT_SPANS', purpose: 'USER_INSPECTION', evidenceSpanIds: [...committed.evidenceSpanIds] }).spans;
    expect(quotes.map((span) => span.quote).join(' ')).toContain('公开摘要。');
    expect(quotes.map((span) => span.quote).join(' ')).not.toContain('Private tail marker.');
    expect(database.get('SELECT completeness FROM se_source_revisions WHERE source_revision_id = ?', committed.sourceRevisionId)).toEqual({
      completeness: 'PARTIAL',
    });
    expect(
      database.get<{ byte_length: number }>(
        `SELECT content.byte_length FROM se_content_objects AS content
       JOIN se_source_revisions AS revision ON revision.content_id = content.content_id
       WHERE revision.source_revision_id = ?`,
        committed.sourceRevisionId,
      )?.byte_length,
    ).toBeLessThanOrEqual(4 * 1024);
  });
});
