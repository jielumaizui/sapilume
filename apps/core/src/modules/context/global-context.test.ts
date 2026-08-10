import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { SqliteContextRepository } from '../../adapters/sqlite/context-repository.js';
import { openDatabase, type SqliteDatabase } from '../../adapters/sqlite/database.js';
import { runMigrations } from '../../adapters/sqlite/migrations.js';
import { defaultMigrationsDir } from '../../composition/paths.js';
import type { CurrentCognitionRevision } from '../cognition/cognition-contract.js';
import type { ContextRequest } from './context-contract.js';
import { ContextDeadlineExceeded } from './context-contract.js';
import { Context, ContextIndexStale } from './context.js';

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
    revisionCreatedAtMs: 1,
    sourceIds: [],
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
  let revisions: CurrentCognitionRevision[] = [];
  let candidateRefs: Array<{ revisionId: string; cognitionId: string }> = [];
  let appliedWatermark = '7';
  let ownerWatermark = '7';
  let nowMs = 1_700_000_000_000;
  let monotonicNowMs = 0;
  const context = new Context({
    repository: new SqliteContextRepository(database),
    lexicalCandidates: {
      contextCandidates: () => candidateRefs,
      appliedWatermark: () => appliedWatermark,
    },
    cognition: {
      readCurrent: (ids) => revisions.filter((entry) => ids.includes(entry.revisionId)),
      inspectContextCandidate: (revisionId) => {
        const entry = revisions.find((candidate) => candidate.revisionId === revisionId);
        return entry === undefined ? null : { kind: 'CURRENT', revision: entry };
      },
      currentWatermark: () => ownerWatermark,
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
  it('filters temporal and influence facts once and freezes content-safe explanations', () => {
    const { database, context, setNow, setRevisions } = harness();
    const asOf = 1_700_000_000_000;
    setNow(asOf);
    setRevisions([
      revision('directive', { type: 'UserDirective', statement: 'Always use blue.' }),
      revision('expired', {
        temporalValidity: { kind: 'EXPIRES_AT', expiresAtMs: asOf },
      }),
      revision('no-influence', { allowedInfluence: ['EXPRESSION'] }),
    ]);

    const prepared = context.prepare(request());
    expect(prepared.items.map((item) => item.revisionId)).toEqual(['directive']);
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

  it('fails closed on a stale lexical watermark before writing a pack', () => {
    const { database, context, setRevisions, setWatermarks } = harness();
    setRevisions([revision('current')]);
    setWatermarks('6', '7');
    expect(() => context.prepare(request())).toThrow(ContextIndexStale);
    expect(database.get<{ count: number }>('SELECT count(*) AS count FROM ct_context_packs')?.count).toBe(0);
  });

  it('rolls back a pack and its run commit when the cooperative deadline is crossed', () => {
    const { database, context, setDeadlineNow, setRevisions } = harness();
    setRevisions([revision('deadline')]);
    const prepared = context.prepare(request({ deadlineMs: 10 }));
    expect(() => context.commit(prepared, () => {
      setDeadlineNow(10);
    })).toThrow(ContextDeadlineExceeded);
    expect(database.get<{ count: number }>('SELECT count(*) AS count FROM ct_context_packs')?.count).toBe(0);
  });

  it('rolls back a failed run write and invalidates the frozen pack by normalized Source identity', () => {
    const { database, context, setRevisions } = harness();
    database.run(
      `INSERT INTO se_sources (
         source_id, user_id, source_kind, stable_origin_key, source_generation,
         lifecycle_state, created_at_ms
       ) VALUES ('source-1', 'user-1', 'FILE', ?, 1, 'ACTIVE', 1)`,
      Buffer.from('source-origin'),
    );
    setRevisions([revision('source-backed', { sourceIds: ['source-1'] })]);
    const prepared = context.prepare(request());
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
