import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { SqliteContextRepository } from '../../adapters/sqlite/context-repository.js';
import { SqliteAgentRuntimeRepository } from '../../adapters/sqlite/agent-runtime-repository.js';
import { openDatabase, type SqliteDatabase } from '../../adapters/sqlite/database.js';
import { runMigrations } from '../../adapters/sqlite/migrations.js';
import { defaultMigrationsDir } from '../../composition/paths.js';
import {
  canonicalDataUseScopeJson,
  exactDataUseScope,
} from '../data-lifecycle/data-lifecycle-contract.js';
import type { CurrentCognitionRevision } from '../cognition/cognition-contract.js';
import type { ContextRequest } from './context-contract.js';
import { ContextDeadlineExceeded, ContextIndexStale } from './context-contract.js';
import { Context, ContextCommitRejected } from './context.js';

const directories: string[] = [];
const databases: SqliteDatabase[] = [];

const request = (overrides: Partial<ContextRequest> = {}): ContextRequest => ({
  runId: 'run-1',
  userId: 'user-1',
  agentRegistrationId: 'agent-1',
  connectorInstallationId: 'installation-1',
  agentSessionGeneration: 1,
  nativeSessionId: 'session-1',
  nativeTurnId: 'turn-1',
  currentCwd: '/must/not/persist',
  taskText: 'blue deployment policy',
  deadlineMs: 100,
  contextPermissionGeneration: 3,
  deletionGenerationObserved: 0,
  ...overrides,
});

function revision(
  revisionId: string,
  overrides: Partial<CurrentCognitionRevision> = {},
): CurrentCognitionRevision {
  return {
    revisionId,
    cognitionId: `cognition-${revisionId}`,
    statement: `blue policy ${revisionId}`,
    type: 'UserPreference',
    applicability: {
      summary: 'coding work',
      activities: ['coding'],
      objects: [],
      toolsTechnologies: [],
      environments: [],
      audiences: [],
    },
    allowedInfluence: ['RETRIEVAL'],
    temporalValidity: { kind: 'STANDING' },
    uncertainty: 0.1,
    assertion: 'USER_CONFIRMED',
    provenanceHealth: 'HEALTHY',
    conflictNotice: null,
    revisionCreatedAtMs: 1,
    sourceIds: ['source-1'],
    evidenceRefs: [{
      evidenceSpanId: 'span-1', sourceRevisionId: 'source-revision-1',
      linkRole: 'BASIS', ordinal: 0,
    }],
    ...overrides,
  };
}

function harness() {
  const directory = mkdtempSync(join(tmpdir(), 'sapilume-global-context-owner-'));
  directories.push(directory);
  const database = openDatabase(join(directory, 'sapilume.db'), 1_000);
  databases.push(database);
  runMigrations(database, defaultMigrationsDir);
  database.run(`INSERT INTO uc_users VALUES ('user-1', 'en', 'done', 1, 1)`);
  database.run(`INSERT INTO uc_agent_registrations VALUES ('agent-1', 'codex', 'primary', 1, 1)`);
  const payload = Buffer.from('x');
  database.run(
    `INSERT INTO se_sources (
       source_id, user_id, source_kind, stable_origin_key, source_generation,
       lifecycle_state, created_at_ms
     ) VALUES ('source-1', 'user-1', 'FILE', x'01', 1, 'ACTIVE', 1)`,
  );
  database.run(
    `INSERT INTO se_content_objects VALUES ('content-1', ?, 1, ?, 1, NULL)`,
    createHash('sha256').update(payload).digest('hex'), payload,
  );
  database.run(
    `INSERT INTO se_source_revisions (
       source_revision_id, source_id, parent_source_revision_id, revision_seq,
       revision_kind, completeness, content_id, cwd_hint, native_turn_id,
       permission_generation_observed, deletion_generation_observed,
       occurred_at_ms, captured_at_ms, committed_at_ms
     ) VALUES (
       'source-revision-1', 'source-1', NULL, 1, 'FILE_IMPORTED', 'COMPLETE',
       'content-1', NULL, NULL, 0, 0, 1, 1, 1
     )`,
  );
  database.run(`INSERT INTO se_evidence VALUES ('evidence-1', 'source-revision-1', 'DOCUMENT', 0, NULL, 1)`);
  database.run(
    `INSERT INTO se_evidence_spans VALUES ('span-1', 'evidence-1', 0, 1, ?, 1, 1, 1)`,
    createHash('sha256').update(payload).digest('hex'),
  );
  database.run(`UPDATE dl_data_use_generations SET current_generation = 3 WHERE use_kind = 'CONTEXT_DELIVERY'`);
  database.run(
    `INSERT INTO dl_data_use_grants (
       permission_id, use_kind, user_id, scope_json, state, generation,
       retention_policy, created_at_ms, updated_at_ms
     ) VALUES ('context-grant', 'CONTEXT_DELIVERY', 'user-1', ?, 'granted', 3,
               'KEEP_UNTIL_USER_DELETES', 1, 1)`,
    canonicalDataUseScopeJson(exactDataUseScope({ agent: 'agent-1' })),
  );
  database.run(`UPDATE cg_owner_state SET watermark = 7, context_watermark = 0 WHERE owner_id = 1`);
  let revisions: CurrentCognitionRevision[] = [];
  let candidateRefs: Array<{ revisionId: string; cognitionId: string }> = [];
  let appliedWatermark = '7';
  let ownerWatermark = '7';
  let nowMs = 1_700_000_000_000;
  let monotonicNowMs = 0;
  const context = new Context({
    repository: new SqliteContextRepository(database),
    selector: {
      select: async () => {
        if (appliedWatermark !== ownerWatermark) throw new ContextIndexStale();
        return {
          cognitionWatermark: appliedWatermark,
          contextWatermark: 0,
          candidateRefs,
          retrievalTrace: {
            evaluatedAtMs: nowMs,
            cognitionWatermark: appliedWatermark,
            contextWatermark: 0,
            eligibilityDigest: '0'.repeat(64),
            deletionGeneration: 0,
            rejectionCounts: {
              DELIVERY_DENIED: 0,
              INFLUENCE_NOT_RETRIEVAL: 0,
              NOT_YET_EFFECTIVE: 0,
              TEMPORALLY_EXPIRED: 0,
            },
            eligibleCount: candidateRefs.length,
            lexicalCandidateCount: candidateRefs.length,
            lexicalState: 'USED',
            vectorCandidateCount: 0,
            vectorState: 'DISABLED_INDEX',
            relationCandidateCount: 0,
            relationState: candidateRefs.length === 0 ? 'NOT_USED_NO_SEEDS' : 'NOT_USED_NO_MATCHES',
            rerankCandidateCount: 0,
            rerankState: candidateRefs.length === 0 ? 'NOT_USED_NO_CANDIDATES' : 'DISABLED_PROFILE',
            rerankReceipt: null,
          },
        };
      },
      close: async () => undefined,
    },
    evidencePackager: {
      package: (refs) => refs.map((ref) => {
        const entry = revisions.find(({ revisionId, cognitionId }) =>
          revisionId === ref.revisionId && cognitionId === ref.cognitionId);
        if (entry === undefined) throw new ContextIndexStale();
        return {
          revision: entry,
          evidenceSpans: entry.evidenceRefs.map((link) => ({
            evidenceSpanId: link.evidenceSpanId,
            sourceRevisionId: link.sourceRevisionId,
            sourceId: 'source-1',
            revisionSeq: 1,
            fragmentOrdinal: 0,
            role: 'DOCUMENT' as const,
            linkRole: link.linkRole,
            linkOrdinal: link.ordinal,
            startUtf8Byte: 0,
            endUtf8Byte: 1,
            quoteSha256: createHash('sha256').update(payload).digest('hex'),
            lineStart: 1,
            lineEnd: 1,
          })),
        };
      }),
    },
    outputBudgetChars: () => 2200,
    maxItems: () => 20,
    retentionDays: () => 30,
    nowMs: () => nowMs,
    deadlineNowMs: () => monotonicNowMs,
  });
  return {
    database,
    context,
    setRevisions: (value: CurrentCognitionRevision[]) => {
      revisions = value;
      for (const entry of value) {
        database.run(
          `INSERT OR IGNORE INTO cg_triggers (
             trigger_id, kind, target_span_refs_json, context_span_refs_json,
             observed_deletion_generation, processor_version, priority, created_at_ms
           ) VALUES (?, 'USER_REVISION', '[]', '[]', 0, 'context-test', 1, 1)`,
          `trigger-${entry.revisionId}`,
        );
        database.run(
          `INSERT OR IGNORE INTO cg_operations (
             operation_id, trigger_id, state, input_digest, due_at_ms,
             created_at_ms, updated_at_ms, terminal_at_ms
           ) VALUES (?, ?, 'completed', 'context-test', 1, 1, 1, 1)`,
          `operation-${entry.revisionId}`,
          `trigger-${entry.revisionId}`,
        );
        database.run(
          `INSERT OR IGNORE INTO cg_cognitions
             (cognition_id, current_revision_id, lifecycle_state, created_at_ms)
           VALUES (?, NULL, 'ACTIVE', 1)`,
          entry.cognitionId,
        );
        database.run(
          `INSERT OR IGNORE INTO cg_revisions (
             cognitive_revision_id, cognition_id, revision_no, statement, cognition_type,
             applicability_json, allowed_influence_json, temporal_validity, uncertainty,
             assertion_status, created_by_operation_id, lifecycle_state, created_at_ms
           ) VALUES (?, ?, 1, ?, ?, ?, ?, 'STANDING', ?, ?, ?, 'ACTIVE', 1)`,
          entry.revisionId,
          entry.cognitionId,
          entry.statement,
          entry.type,
          JSON.stringify(entry.applicability),
          JSON.stringify(entry.allowedInfluence),
          entry.uncertainty,
          entry.assertion,
          `operation-${entry.revisionId}`,
        );
        database.run(
          'UPDATE cg_cognitions SET current_revision_id = ? WHERE cognition_id = ?',
          entry.revisionId,
          entry.cognitionId,
        );
        for (const link of entry.evidenceRefs) {
          database.run(
            `INSERT OR IGNORE INTO cg_revision_evidence (
               cognitive_revision_id, evidence_span_id, source_revision_id, link_role, ordinal
             ) VALUES (?, ?, ?, ?, ?)`,
            entry.revisionId,
            link.evidenceSpanId,
            link.sourceRevisionId,
            link.linkRole,
            link.ordinal,
          );
        }
      }
      candidateRefs = value.map((entry) => ({
        revisionId: entry.revisionId,
        cognitionId: entry.cognitionId,
      }));
    },
    setWatermarks: (applied: string, owner: string) => {
      appliedWatermark = applied;
      ownerWatermark = owner;
    },
    setNow: (value: number) => { nowMs = value; },
    setDeadlineNow: (value: number) => { monotonicNowMs = value; },
  };
}

afterEach(() => {
  while (databases.length > 0) databases.pop()?.close();
  while (directories.length > 0) rmSync(directories.pop()!, { recursive: true, force: true });
});

describe('global Context owner', () => {
  it('filters temporal and influence facts once and freezes content-safe explanations', async () => {
    const { database, context, setNow, setRevisions } = harness();
    const asOf = 1_700_000_000_000;
    setNow(asOf);
    setRevisions([
      revision('directive', {
        type: 'UserDirective',
        statement: 'Always use blue.',
        conflictNotice: 'CONFLICTING_CURRENT_COGNITION',
      }),
      revision('expired', {
        temporalValidity: { kind: 'EXPIRES_AT', expiresAtMs: asOf },
      }),
      revision('no-influence', { allowedInfluence: ['EXPRESSION'] }),
    ]);

    const prepared = await context.prepare(request());
    expect(prepared.items.map((item) => item.revisionId)).toEqual(['directive']);
    expect(prepared.items[0]?.conflictNotice).toBe('CONFLICTING_CURRENT_COGNITION');
    expect(prepared.items[0]).toMatchObject({
      evidenceState: 'PACKAGED',
      evidenceSpans: [{
        evidenceSpanId: 'span-1', sourceRevisionId: 'source-revision-1', sourceId: 'source-1',
        linkRole: 'BASIS', linkOrdinal: 0,
      }],
    });
    expect(JSON.stringify(prepared)).not.toContain('"quote"');
    expect(prepared.decisions).toEqual(expect.arrayContaining([
      expect.objectContaining({ revisionId: 'expired', reasonCodes: ['EXCLUDED_TEMPORALLY_EXPIRED'] }),
      expect.objectContaining({ revisionId: 'no-influence', reasonCodes: ['EXCLUDED_INFLUENCE_NOT_APPLICABLE'] }),
    ]));
    expect(JSON.stringify(prepared)).not.toContain('/must/not/persist');
    expect(JSON.stringify(prepared)).not.toContain('blue deployment policy');
    context.commit(prepared, () => undefined);
    expect(JSON.stringify(database.all('SELECT * FROM ct_context_packs'))).not.toContain('/must/not/persist');
    expect(JSON.stringify(database.all('SELECT * FROM ct_context_packs'))).not.toContain('blue deployment policy');

    setRevisions([]);
    expect(context.explain({ packId: prepared.packId, cognitionId: 'cognition-expired' }))
      .toMatchObject({
        status: 'FROZEN',
        decisions: [{ outcome: 'EXCLUDED', reasonCodes: ['EXCLUDED_TEMPORALLY_EXPIRED'] }],
      });
    expect(context.explain({ packId: prepared.packId, cognitionId: 'never-evaluated' }))
      .toMatchObject({ status: 'HISTORICAL_DECISION_UNAVAILABLE', decisions: [] });
  });

  it('fails closed on a stale lexical watermark before writing a pack', async () => {
    const { database, context, setRevisions, setWatermarks } = harness();
    setRevisions([revision('current')]);
    setWatermarks('6', '7');
    await expect(context.prepare(request())).rejects.toThrow(ContextIndexStale);
    expect(database.get<{ count: number }>('SELECT count(*) AS count FROM ct_context_packs')?.count).toBe(0);
  });

  it('binds the eligibility snapshot global deletion watermark through commit', async () => {
    const { database, context, setRevisions } = harness();
    setRevisions([revision('deletion-cut')]);
    const prepared = await context.prepare(request({ deletionGenerationObserved: 7 }));
    database.run(
      `UPDATE dl_owner_generation_watermarks SET deletion_generation = 1
       WHERE metadata_id = 1`,
    );
    expect(() => context.commit(prepared, () => undefined)).toThrow(ContextIndexStale);
    expect(database.get<{ count: number }>('SELECT count(*) AS count FROM ct_context_packs')?.count)
      .toBe(0);
  });

  it('repackages exact evidence inside the commit transaction and rejects head drift', async () => {
    const { database, context, setRevisions } = harness();
    setRevisions([revision('evidence-drift')]);
    const prepared = await context.prepare(request());
    setRevisions([]);
    expect(() => context.commit(prepared, () => undefined)).toThrow(ContextIndexStale);
    expect(database.get<{ count: number }>('SELECT count(*) AS count FROM ct_context_packs')?.count)
      .toBe(0);
  });

  it('keeps an exact Agent grant valid across unrelated grant-set generations', async () => {
    const { database, context, setRevisions } = harness();
    database.run(
      `UPDATE dl_data_use_grants SET generation = 2 WHERE permission_id = 'context-grant'`,
    );
    setRevisions([revision('still-granted')]);
    const prepared = await context.prepare(request({ contextPermissionGeneration: 3 }));
    expect(() => context.commit(prepared, () => undefined)).not.toThrow();
    expect(database.get<{ count: number }>('SELECT count(*) AS count FROM ct_context_packs')?.count)
      .toBe(1);
  });

  it('rolls back a pack and its run commit when the cooperative deadline is crossed', async () => {
    const { database, context, setDeadlineNow, setRevisions } = harness();
    setRevisions([revision('deadline')]);
    const prepared = await context.prepare(request({ deadlineMs: 10 }));
    expect(() => context.commit(prepared, () => {
      setDeadlineNow(10);
    })).toThrow(ContextDeadlineExceeded);
    expect(database.get<{ count: number }>('SELECT count(*) AS count FROM ct_context_packs')?.count).toBe(0);
  });

  it('rejects a per-item deny and an organization watermark change during final recheck', async () => {
    const { database, context, setRevisions } = harness();
    setRevisions([revision('changing')]);
    const prepared = await context.prepare(request());
    database.run(
      `INSERT INTO cg_delivery_exceptions (
         cognition_id, agent_registration_id, decision, authorized_by_user_id, created_at_ms, updated_at_ms
       ) VALUES ('cognition-changing', 'agent-1', 'DENY', 'user-1', 1, 1)`,
    );
    expect(() => context.commit(prepared, () => undefined)).toThrow(ContextCommitRejected);
    expect(database.get<{ count: number }>('SELECT count(*) AS count FROM ct_context_packs')?.count).toBe(0);

    database.run(`DELETE FROM cg_delivery_exceptions WHERE cognition_id = 'cognition-changing'`);
    database.run('UPDATE cg_owner_state SET context_watermark = 1 WHERE owner_id = 1');
    expect(() => context.commit(prepared, () => undefined)).toThrow(ContextIndexStale);
    expect(database.get<{ count: number }>('SELECT count(*) AS count FROM ct_context_packs')?.count).toBe(0);
  });

  it.each([
    ['the exact grant is revoked', (database: SqliteDatabase) => {
      database.run(
        `UPDATE dl_data_use_grants SET state = 'revoked', updated_at_ms = 2
         WHERE permission_id = 'context-grant'`,
      );
    }],
    ['the permission generation advances', (database: SqliteDatabase) => {
      database.run(
        `UPDATE dl_data_use_generations SET current_generation = 4
         WHERE use_kind = 'CONTEXT_DELIVERY'`,
      );
    }],
  ] as const)('atomically rejects a prepared pack and Agent Run when %s', async (_label, mutate) => {
    const { database, context, setRevisions } = harness();
    setRevisions([revision('permission-race')]);
    const prepared = await context.prepare(request());
    mutate(database);
    const runtime = new SqliteAgentRuntimeRepository(database);

    expect(() => context.commit(prepared, () => runtime.insertRunWithDeliveryInContextTransaction({
      runId: prepared.runId,
      turnId: 'permission-race-turn',
      agentRegistrationId: prepared.request.agentRegistrationId,
      connectorInstallationId: prepared.request.connectorInstallationId,
      agentSessionGeneration: prepared.request.agentSessionGeneration,
      nativeSessionId: prepared.request.nativeSessionId,
      nativeTurnId: prepared.request.nativeTurnId,
      contextPermissionGeneration: prepared.request.contextPermissionGeneration,
      deletionGenerationObserved: prepared.request.deletionGenerationObserved,
      observability: 'OBSERVABLE',
      state: 'OPEN',
    }, {
      outcome: 'PREPARED',
      contextPackIdentity: prepared.packIdentity,
      durationMs: 1,
      content: prepared.renderedContent,
    }))).toThrow(ContextCommitRejected);

    for (const table of [
      'ct_context_packs',
      'ar_run_coordination_records',
      'ar_context_delivery_results',
    ]) {
      expect(database.get<{ count: number }>(`SELECT COUNT(*) AS count FROM ${table}`)?.count)
        .toBe(0);
    }
  });

  it('rejects a revision that expires after selection but before the commit transaction', async () => {
    const { database, context, setNow, setRevisions } = harness();
    setNow(100);
    setRevisions([revision('expiring', {
      temporalValidity: { kind: 'EXPIRES_AT', expiresAtMs: 101 },
    })]);
    database.run(
      `UPDATE cg_revisions
       SET temporal_validity = 'EXPIRES_AT', expires_at_ms = 101
       WHERE cognitive_revision_id = 'expiring'`,
    );
    const prepared = await context.prepare(request());
    expect(prepared.items).toHaveLength(1);

    setNow(101);
    expect(() => context.commit(prepared, () => undefined)).toThrow(ContextCommitRejected);
    expect(database.get<{ count: number }>('SELECT COUNT(*) AS count FROM ct_context_packs')?.count)
      .toBe(0);
  });

  it('rolls back a failed run write and invalidates the frozen pack by normalized Source identity', async () => {
    const { database, context, setRevisions } = harness();
    setRevisions([revision('source-backed')]);
    const prepared = await context.prepare(request());
    expect(() => context.commit(prepared, () => { throw new Error('run write failed'); }))
      .toThrow('run write failed');
    expect(database.get<{ count: number }>('SELECT count(*) AS count FROM ct_context_packs')?.count).toBe(0);

    context.commit(prepared, () => undefined);
    expect(context.readFrozen({
      runId: 'run-1', nativeTurnId: 'turn-1', packIdentity: prepared.packIdentity,
    })).not.toBeNull();
    context.applySourceDeletion({ sourceId: 'source-1' });
    expect(context.readFrozen({
      runId: 'run-1', nativeTurnId: 'turn-1', packIdentity: prepared.packIdentity,
    })).toBeNull();
  });
});
