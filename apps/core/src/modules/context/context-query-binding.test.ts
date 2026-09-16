import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { SqliteContextRepository } from '../../adapters/sqlite/context-repository.js';
import { openDatabase } from '../../adapters/sqlite/database.js';
import { runMigrations } from '../../adapters/sqlite/migrations.js';
import { defaultMigrationsDir } from '../../composition/paths.js';
import { Context } from './context.js';
import type { ContextRequest } from './context-contract.js';

const roots: string[] = [];
const databases: ReturnType<typeof openDatabase>[] = [];
afterEach(() => {
  while (databases.length > 0) databases.pop()!.close();
  while (roots.length > 0) rmSync(roots.pop()!, { recursive: true, force: true });
});

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'sapilume-query-binding-'));
  roots.push(root);
  const database = openDatabase(join(root, 'sapilume.db'), 1_000);
  databases.push(database);
  runMigrations(database, defaultMigrationsDir);
  database.run(`INSERT INTO uc_users VALUES ('user-1', 'en', 'done', 1, 1)`);
  database.run(`INSERT INTO uc_agent_registrations VALUES ('agent-1', 'codex', 'primary', 1, 1)`);
  database.run(`INSERT INTO ar_run_coordination_records (
    run_id, run_key, turn_id, restore_epoch, fidelity, agent_registration_id,
    connector_installation_id, agent_session_generation, native_session_id,
    native_turn_id, initial_context_eligible, context_permission_generation,
    deletion_generation_observed, observability, state, created_at_ms,
    last_observed_at_ms
  ) VALUES ('run-1', 'key-1', 'turn-1', 0, 'TURN_BOUNDED', 'agent-1',
    'installation', 1, 'session', 'native-turn', 0, 0, 0, 'OBSERVABLE', 'OPEN', 1, 1)`);
  const repository = new SqliteContextRepository(database);
  const bind = (taskText: string, currentCwd: string | null) =>
    repository.bindLiveQuery({
      runId: 'run-1',
      nativeTurnId: 'native-turn',
      taskText,
      currentCwd,
    });
  const addTurn = (id: string, text: string, cwdHint: string | null) => {
    const payload = Buffer.from(text, 'utf8');
    const digest = createHash('sha256').update(payload).digest('hex');
    database.run(
      `INSERT INTO se_sources (
      source_id, user_id, source_kind, stable_origin_key, source_generation,
      lifecycle_state, created_at_ms
    ) VALUES (?, 'user-1', 'AGENT_CONVERSATION', ?, 1, 'ACTIVE', 1)`,
      `source-${id}`,
      Buffer.from(`origin-${id}`),
    );
    database.run(`INSERT INTO se_content_objects VALUES (?, ?, ?, ?, 1, NULL)`, `content-${id}`, digest, payload.length, payload);
    database.run(
      `INSERT INTO se_source_revisions (
      source_revision_id, source_id, revision_seq, revision_kind, completeness,
      content_id, cwd_hint, native_turn_id, permission_generation_observed,
      deletion_generation_observed, occurred_at_ms, captured_at_ms, committed_at_ms
    ) VALUES (?, ?, 1, 'USER_PROMPT_SUBMITTED', 'COMPLETE', ?, ?, 'native-turn', 0, 0, 1, 1, 1)`,
      `revision-${id}`,
      `source-${id}`,
      `content-${id}`,
      cwdHint,
    );
    database.run(
      `INSERT INTO se_evidence (
      evidence_id, source_revision_id, role, fragment_ordinal, agent_registration_id, created_at_ms
    ) VALUES (?, ?, 'USER', 0, 'agent-1', 1)`,
      `evidence-${id}`,
      `revision-${id}`,
    );
    database.run(`INSERT INTO se_evidence_spans VALUES (?, ?, 0, ?, ?, 1, 1, 1)`, `span-${id}`, `evidence-${id}`, payload.length, digest);
    database.run(
      `INSERT INTO ar_run_fact_links (
      link_id, run_id, kind, source_id, source_revision_id, evidence_span_id,
      native_session_id, native_turn_id, created_at_ms
    ) VALUES (?, 'run-1', 'SOURCE_TURN', ?, ?, ?, 'session', 'native-turn', 1)`,
      `link-${id}`,
      `source-${id}`,
      `revision-${id}`,
      `span-${id}`,
    );
  };
  return { repository, bind, addTurn };
}

describe('Context live query binding', () => {
  it('uses only the exact Source user span and cwd from this Run', () => {
    const { bind, addTurn } = fixture();
    expect(bind('Same task', '/workspace')).toEqual({ kind: 'UNAVAILABLE', reason: 'SOURCE_NOT_READY' });
    addTurn('one', 'Same task', '/workspace');
    expect(bind('Same task', '/workspace')).toMatchObject({
      kind: 'EXACT_SOURCE',
      sourceRevisionId: 'revision-one',
      evidenceSpanId: 'span-one',
    });
    expect(bind('Same task', '/other')).toEqual({ kind: 'UNAVAILABLE', reason: 'CWD_UNAVAILABLE' });
    expect(bind('Refresh task', '/workspace')).toEqual({ kind: 'UNAVAILABLE', reason: 'SOURCE_MISMATCH' });
    addTurn('two', 'Same task', '/workspace');
    expect(bind('Same task', '/workspace')).toEqual({ kind: 'UNAVAILABLE', reason: 'AMBIGUOUS_SOURCE' });
  });

  it('does not retroactively bind a Source that arrives while live selection is awaiting', async () => {
    const { repository, addTurn } = fixture();
    const context = new Context({
      repository,
      selector: {
        select: async () => {
          addTurn('late', 'Same task', '/workspace');
          return {
            cognitionWatermark: '0',
            contextWatermark: 0,
            candidateRefs: [],
            protectedCount: 0,
            retrievalTrace: {
              evaluatedAtMs: Date.now(),
              cognitionWatermark: '0',
              contextWatermark: 0,
              eligibilityDigest: '0'.repeat(64),
              deletionGeneration: 0,
              rejectionCounts: { DELIVERY_DENIED: 0, INFLUENCE_NOT_RETRIEVAL: 0, NOT_YET_EFFECTIVE: 0, TEMPORALLY_EXPIRED: 0 },
              eligibleCount: 0,
              lexicalCandidateCount: 0,
              lexicalState: 'USED',
              vectorCandidateCount: 0,
              vectorState: 'DISABLED_INDEX',
              vectorReceipt: null,
              relationCandidateCount: 0,
              relationState: 'NOT_USED_NO_SEEDS',
              rerankCandidateCount: 0,
              rerankState: 'NOT_USED_NO_CANDIDATES',
              rerankReceipt: null,
            },
          };
        },
        close: async () => undefined,
      },
      evidencePackager: { package: () => [] },
      evidenceAnswer: {
        answer: async () => ({ kind: 'EVIDENCE_LIST_ONLY', reasonCode: 'NO_EVIDENCE' }),
        qualify: async () => undefined,
        status: () => ({ state: 'UNQUALIFIED', qualifiedModes: 0, executableModes: 0, modelIdentityKind: null, expiresAtMs: null }),
        isCurrent: () => true,
        listOnlyByUserChoice: () => true,
      },
      retentionDays: () => 30,
      nowMs: () => Date.now(),
      deadlineNowMs: () => performance.now(),
    });
    const request: ContextRequest = {
      runId: 'run-1',
      exposureId: 'exposure-1',
      userId: 'user-1',
      agentRegistrationId: 'agent-1',
      connectorInstallationId: 'installation',
      agentSessionGeneration: 1,
      nativeSessionId: 'session',
      nativeTurnId: 'native-turn',
      currentCwd: '/workspace',
      taskText: 'Same task',
      deadlineMs: performance.now() + 10_000,
      signal: new AbortController().signal,
      contextPermissionGeneration: 0,
      deletionGenerationObserved: 0,
      maxItems: 1,
      outputBudgetChars: 256,
    };
    const prepared = await context.prepare(request);
    expect(prepared.selectionFrame?.queryBinding).toEqual({ kind: 'UNAVAILABLE', reason: 'SOURCE_NOT_READY' });
    expect(repository.bindLiveQuery({ runId: 'run-1', nativeTurnId: 'native-turn', taskText: 'Same task', currentCwd: '/workspace' })).toMatchObject({
      kind: 'EXACT_SOURCE',
      sourceRevisionId: 'revision-late',
    });
    expect(prepared.selectionFrame?.queryBinding).toEqual({ kind: 'UNAVAILABLE', reason: 'SOURCE_NOT_READY' });
  });
});
