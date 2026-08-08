import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openDatabase, type SqliteDatabase } from '../../adapters/sqlite/database.js';
import { SqliteContextRepository } from '../../adapters/sqlite/context-repository.js';
import { runMigrations } from '../../adapters/sqlite/migrations.js';
import { defaultMigrationsDir } from '../../composition/paths.js';
import type { CurrentCognitionRevision } from '../cognition/cognition-contract.js';
import {
  ContextDeadlineExceeded,
  ContextLexicalCandidateStale,
  type PreparedContextPack,
  type ContextRequest,
} from './context-contract.js';
import { Context, ContextIndexStale } from './context.js';

const request = (overrides: Partial<ContextRequest> = {}): ContextRequest => ({
  runId: 'run-1',
  userId: 'user-1',
  projectId: 'project-1',
  agentRegistrationId: 'agent-1',
  connectorInstallationId: 'codex-1',
  agentSessionGeneration: 1,
  nativeSessionId: 'session-1',
  nativeTurnId: 'turn-1',
  currentCwd: '/synthetic/project',
  taskText: 'Use the blue deployment policy for this task',
  deadlineMs: Number.MAX_SAFE_INTEGER,
  contextPermissionGeneration: 3,
  deletionGenerationObserved: 0,
  ...overrides,
});

const revision = (
  revisionId: string,
  overrides: Partial<CurrentCognitionRevision> = {},
): CurrentCognitionRevision => ({
  revisionId,
  cognitionId: `cognition-${revisionId}`,
  statement: `${revisionId} statement`,
  type: 'ProjectDecision',
  effectiveScope: 'PROJECT',
  scopeProjectId: 'project-1',
  scopeAgentRegistrationId: null,
  allowedInfluence: ['RETRIEVAL'],
  temporalValidity: { kind: 'STANDING' },
  uncertainty: 'LOW',
  assertion: 'USER_CONFIRMED',
  revisionCreatedAtMs: 10,
  sourceIds: [`source-${revisionId}`],
  ...overrides,
});

describe('Context frozen pack owner (F1-08)', () => {
  let dir: string;
  let db: SqliteDatabase;
  let revisions: CurrentCognitionRevision[];
  let candidateRefs: Array<{ revisionId: string; cognitionId: string }>;
  let appliedWatermark: string;
  let context: Context;
  let contextNowMs: number;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'sapilume-context-'));
    db = openDatabase(join(dir, 'test.db'), 5000);
    runMigrations(db, defaultMigrationsDir);
    revisions = [];
    candidateRefs = [];
    appliedWatermark = '7';
    contextNowMs = 1_700_000_000_000;
    context = new Context({
      repository: new SqliteContextRepository(db),
      lexicalCandidates: {
        contextCandidates: () => candidateRefs,
        appliedWatermark: () => appliedWatermark,
      },
      cognition: {
        readCurrent: (revisionIds) =>
          revisions.filter((candidate) => revisionIds.includes(candidate.revisionId)),
        inspectContextCandidate: (revisionId) => {
          const candidate = revisions.find((entry) => entry.revisionId === revisionId);
          return candidate === undefined ? null : { kind: 'CURRENT', revision: candidate };
        },
        currentWatermark: () => '7',
      },
      outputBudgetChars: () => 2200,
      maxItems: () => 20,
      retentionDays: () => 30,
      nowMs: () => contextNowMs,
      deadlineNowMs: () => 0,
    });
  });

  afterEach(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('confirms current heads, preserves lexical-first ranking, and never persists transient task/path text', () => {
    revisions = [
      revision('r-project', { statement: 'blue deployment policy', revisionCreatedAtMs: 10 }),
      revision('r-agent', {
        statement: 'blue deployment policy for this agent',
        effectiveScope: 'PROJECT_AGENT',
        scopeAgentRegistrationId: 'agent-1',
        revisionCreatedAtMs: 20,
      }),
      revision('r-stale', { scopeProjectId: 'other-project' }),
      revision('r-no-influence', { allowedInfluence: ['EXPRESSION'] }),
    ];
    candidateRefs = [
      { revisionId: 'r-project', cognitionId: 'cognition-r-project' },
      { revisionId: 'r-agent', cognitionId: 'cognition-r-agent' },
      { revisionId: 'r-stale', cognitionId: 'cognition-r-stale' },
      { revisionId: 'r-no-influence', cognitionId: 'cognition-r-no-influence' },
    ];

    const prepared = context.prepare(request());
    expect(prepared.items.map((item) => item.revisionId)).toEqual(['r-project', 'r-agent']);
    expect(prepared.decisions).toEqual(expect.arrayContaining([
      expect.objectContaining({ revisionId: 'r-stale', reasonCodes: ['EXCLUDED_SCOPE_MISMATCH'] }),
      expect.objectContaining({ revisionId: 'r-no-influence', reasonCodes: ['EXCLUDED_INFLUENCE_NOT_APPLICABLE'] }),
    ]));
    expect(prepared.requestIdentity).toContain('run-1:turn-1:project-1:3:0:7');
    expect(JSON.stringify(prepared)).not.toContain('Use the blue deployment policy');
    expect(JSON.stringify(prepared)).not.toContain('/synthetic/project');

    context.commit(prepared, () => undefined);
    expect(JSON.stringify(db.all('SELECT * FROM ct_context_packs'))).not.toContain('Use the blue deployment policy');
    expect(JSON.stringify(db.all('SELECT * FROM ct_context_packs'))).not.toContain('/synthetic/project');
    expect(context.explain({ packId: prepared.packId, projectId: 'project-1' })).toMatchObject({
      packId: prepared.packId,
      evaluatedAtMs: contextNowMs,
      status: 'FROZEN',
      decisions: expect.arrayContaining([
        expect.objectContaining({
          cognitionId: 'cognition-r-project',
          revisionId: 'r-project',
          outcome: 'INCLUDED',
          reasonCodes: ['INCLUDED_SCOPE_MATCH', 'INCLUDED_TEMPORAL_MATCH', 'INCLUDED_TASK_RELEVANT'],
          item: expect.objectContaining({ statement: 'blue deployment policy' }),
        }),
        expect.objectContaining({
          cognitionId: 'cognition-r-no-influence',
          outcome: 'EXCLUDED',
          reasonCodes: ['EXCLUDED_INFLUENCE_NOT_APPLICABLE'],
          item: null,
        }),
      ]),
    });
  });

  it('keeps an authorized USER_GLOBAL head from another Project while rejecting foreign Project scope', () => {
    revisions = [
      revision('r-user-global', {
        statement: 'global blue deployment policy',
        effectiveScope: 'USER_GLOBAL',
        scopeProjectId: 'other-project',
      }),
      revision('r-foreign-project', {
        statement: 'foreign blue deployment policy',
        scopeProjectId: 'other-project',
      }),
    ];
    candidateRefs = revisions.map((candidate) => ({
      revisionId: candidate.revisionId,
      cognitionId: candidate.cognitionId,
    }));

    const prepared = context.prepare(request());

    expect(prepared.items.map((item) => item.revisionId)).toEqual(['r-user-global']);
    expect(prepared.decisions).toEqual(expect.arrayContaining([
      expect.objectContaining({
        revisionId: 'r-foreign-project',
        reasonCodes: ['EXCLUDED_SCOPE_MISMATCH'],
      }),
    ]));
  });

  it('filters all four temporal forms at one as-of time and never re-evaluates a frozen pack', () => {
    revisions = [
      revision('r-standing', { statement: 'standing blue policy' }),
      revision('r-not-yet', {
        statement: 'future blue policy',
        temporalValidity: { kind: 'EFFECTIVE_FROM', effectiveFromMs: contextNowMs + 1 },
      }),
      revision('r-expired', {
        statement: 'expired blue policy',
        temporalValidity: { kind: 'EXPIRES_AT', expiresAtMs: contextNowMs },
      }),
      revision('r-during', {
        statement: 'brief blue policy',
        temporalValidity: {
          kind: 'EFFECTIVE_DURING',
          effectiveFromMs: contextNowMs - 1,
          expiresAtMs: contextNowMs + 1,
        },
      }),
    ];
    candidateRefs = revisions.map((candidate) => ({
      revisionId: candidate.revisionId,
      cognitionId: candidate.cognitionId,
    }));

    const prepared = context.prepare(request({ nativeTurnId: 'temporal-turn-1' }));
    expect(prepared.items.map((item) => item.revisionId)).toEqual(['r-standing', 'r-during']);
    expect(prepared.decisions).toEqual(expect.arrayContaining([
      expect.objectContaining({ revisionId: 'r-not-yet', reasonCodes: ['EXCLUDED_NOT_YET_EFFECTIVE'] }),
      expect.objectContaining({ revisionId: 'r-expired', reasonCodes: ['EXCLUDED_TEMPORALLY_EXPIRED'] }),
      expect.objectContaining({
        revisionId: 'r-during',
        reasonCodes: ['INCLUDED_SCOPE_MATCH', 'INCLUDED_TEMPORAL_MATCH', 'INCLUDED_TASK_RELEVANT'],
      }),
    ]));
    context.commit(prepared, () => undefined);

    // Frozen packs carry their already-filtered decision. A later clock does
    // not rewrite what was delivered; only a fresh prepare sees the new time.
    contextNowMs += 2;
    expect(
      context.explain({ packId: prepared.packId, projectId: 'project-1' })?.decisions,
    ).toEqual(expect.arrayContaining([
      expect.objectContaining({ revisionId: 'r-during', outcome: 'INCLUDED' }),
    ]));
    const refreshed = context.prepare(request({ runId: 'run-temporal-2', nativeTurnId: 'temporal-turn-2' }));
    expect(refreshed.items.map((item) => item.revisionId)).toEqual(['r-standing', 'r-not-yet']);
    expect(refreshed.decisions).toEqual(expect.arrayContaining([
      expect.objectContaining({ revisionId: 'r-during', reasonCodes: ['EXCLUDED_TEMPORALLY_EXPIRED'] }),
    ]));
  });

  it('uses exact half-open temporal boundaries for every non-standing form', () => {
    revisions = [
      revision('r-from-start', {
        temporalValidity: { kind: 'EFFECTIVE_FROM', effectiveFromMs: contextNowMs },
      }),
      revision('r-expires-next', {
        temporalValidity: { kind: 'EXPIRES_AT', expiresAtMs: contextNowMs + 1 },
      }),
      revision('r-expires-at', {
        temporalValidity: { kind: 'EXPIRES_AT', expiresAtMs: contextNowMs },
      }),
      revision('r-during-start', {
        temporalValidity: {
          kind: 'EFFECTIVE_DURING',
          effectiveFromMs: contextNowMs,
          expiresAtMs: contextNowMs + 1,
        },
      }),
      revision('r-during-end', {
        temporalValidity: {
          kind: 'EFFECTIVE_DURING',
          effectiveFromMs: contextNowMs - 1,
          expiresAtMs: contextNowMs,
        },
      }),
    ];
    candidateRefs = revisions.map((candidate) => ({
      revisionId: candidate.revisionId,
      cognitionId: candidate.cognitionId,
    }));

    const prepared = context.prepare(request({ nativeTurnId: 'temporal-boundary-turn' }));

    expect(prepared.items.map((item) => item.revisionId)).toEqual([
      'r-from-start',
      'r-expires-next',
      'r-during-start',
    ]);
    expect(prepared.decisions).toEqual(expect.arrayContaining([
      expect.objectContaining({ revisionId: 'r-expires-at', reasonCodes: ['EXCLUDED_TEMPORALLY_EXPIRED'] }),
      expect.objectContaining({ revisionId: 'r-during-end', reasonCodes: ['EXCLUDED_TEMPORALLY_EXPIRED'] }),
    ]));
  });

  it('uses only continuously applicable types without query terms and enforces a deterministic output budget', () => {
    revisions = [
      revision('r-directive', { type: 'UserDirective', statement: 'Always use blue.' }),
      revision('r-procedure', { type: 'ProcedureHypothesis', statement: 'Maybe use blue.' }),
      revision('r-world', { type: 'WorldClaim', statement: 'Blue is common.' }),
    ];
    candidateRefs = revisions.map((candidate) => ({
      revisionId: candidate.revisionId,
      cognitionId: candidate.cognitionId,
    }));
    const emptyQuery = context.prepare(request({ taskText: '' }));
    expect(emptyQuery.items.map((item) => item.revisionId)).toEqual(['r-directive']);
    expect(emptyQuery.decisions).toEqual(expect.arrayContaining([
      expect.objectContaining({ revisionId: 'r-procedure', reasonCodes: ['EXCLUDED_LOW_RELEVANCE'] }),
      expect.objectContaining({ revisionId: 'r-world', reasonCodes: ['EXCLUDED_LOW_RELEVANCE'] }),
    ]));

    context = new Context({
      repository: new SqliteContextRepository(db),
      lexicalCandidates: { contextCandidates: () => candidateRefs, appliedWatermark: () => '7' },
      cognition: {
        readCurrent: () => revisions,
        inspectContextCandidate: (revisionId) => {
          const candidate = revisions.find((entry) => entry.revisionId === revisionId);
          return candidate === undefined ? null : { kind: 'CURRENT', revision: candidate };
        },
        currentWatermark: () => '7',
      },
      outputBudgetChars: () => 80,
      maxItems: () => 1,
      retentionDays: () => 30,
      nowMs: () => contextNowMs,
      deadlineNowMs: () => 0,
    });
    const bounded = context.prepare(request({ taskText: 'blue'.repeat(500) }));
    expect(bounded.items).toHaveLength(1);
    expect(bounded.truncated).toBe(true);
    expect(bounded.decisions.some((decision) => decision.reasonCodes.includes('QUERY_TRUNCATED'))).toBe(true);
    expect(bounded.decisions.some((decision) => decision.reasonCodes.includes('EXCLUDED_TRUNCATED_BY_BUDGET'))).toBe(true);
  });

  it('fails closed before a pack exists when the FTS watermark lags Cognition', () => {
    appliedWatermark = '6';
    candidateRefs = [{ revisionId: 'r-1', cognitionId: 'cognition-r-1' }];
    revisions = [revision('r-1')];

    expect(() => context.prepare(request())).toThrow(ContextIndexStale);
    expect(db.get<{ count: number }>('SELECT COUNT(*) AS count FROM ct_context_packs')?.count).toBe(0);
  });

  it('finds persisted exclusions and never substitutes current state for a missing frozen decision', () => {
    let explanationPhase = false;
    revisions = [
      revision('r-agent-mismatch', {
        effectiveScope: 'PROJECT_AGENT',
        scopeAgentRegistrationId: 'agent-2',
      }),
      revision('r-expired', {
        temporalValidity: { kind: 'EXPIRES_AT', expiresAtMs: contextNowMs },
      }),
      revision('r-low-relevance', { type: 'ProcedureHypothesis' }),
    ];
    candidateRefs = [
      { revisionId: 'r-deleted', cognitionId: 'cognition-r-deleted' },
      ...revisions.map((candidate) => ({
        revisionId: candidate.revisionId,
        cognitionId: candidate.cognitionId,
      })),
    ];
    context = new Context({
      repository: new SqliteContextRepository(db),
      lexicalCandidates: { contextCandidates: () => candidateRefs, appliedWatermark: () => '7' },
      cognition: {
        readCurrent: (revisionIds) =>
          revisions.filter((candidate) => revisionIds.includes(candidate.revisionId)),
        inspectContextCandidate: (revisionId) => {
          if (explanationPhase) throw new Error('current Cognition state was read for a frozen Pack');
          if (revisionId === 'r-deleted') {
            return {
                kind: 'EXCLUDED',
                cognitionId: 'cognition-r-deleted',
                revisionId,
                reasonCode: 'EXCLUDED_SOURCE_DELETED',
              };
          }
          const candidate = revisions.find((entry) => entry.revisionId === revisionId);
          return candidate === undefined ? null : { kind: 'CURRENT', revision: candidate };
        },
        currentWatermark: () => '7',
      },
      outputBudgetChars: () => 2200,
      maxItems: () => 20,
      retentionDays: () => 30,
      nowMs: () => contextNowMs,
      deadlineNowMs: () => 0,
    });
    const prepared = context.prepare(request());
    context.commit(prepared, () => undefined);
    explanationPhase = true;
    // Simulate revision replacement, scope change and deletion after the Pack.
    // Frozen explanations must now be entirely repository-owned.
    revisions = [];

    const expectedReasons = new Map([
      ['cognition-r-deleted', 'EXCLUDED_SOURCE_DELETED'],
      ['cognition-r-agent-mismatch', 'EXCLUDED_SCOPE_MISMATCH'],
      ['cognition-r-expired', 'EXCLUDED_TEMPORALLY_EXPIRED'],
      ['cognition-r-low-relevance', 'EXCLUDED_LOW_RELEVANCE'],
    ]);
    for (const [cognitionId, reasonCode] of expectedReasons) {
      expect(context.latestPackForCognition({ projectId: 'project-1', cognitionId })).toBe(prepared.packId);
      expect(context.explain({
        packId: prepared.packId,
        projectId: 'project-1',
        cognitionId,
      })).toMatchObject({
        evaluatedAtMs: contextNowMs,
        status: 'FROZEN',
        decisions: [{ outcome: 'EXCLUDED', reasonCodes: [reasonCode] }],
      });
    }

    expect(context.latestPackForCognition({
      projectId: 'project-1',
      cognitionId: 'cognition-never-evaluated',
    })).toBeNull();
    expect(context.explain({
      packId: prepared.packId,
      projectId: 'project-1',
      cognitionId: 'cognition-never-evaluated',
      revisionId: 'current-revision-that-must-not-be-read',
    })).toMatchObject({
      status: 'HISTORICAL_DECISION_UNAVAILABLE',
      decisions: [],
    });
    expect(context.explain({ packId: prepared.packId, projectId: 'other-project' })).toBeNull();
  });

  it('checks the absolute deadline after every synchronous transaction stage and rolls back overruns', () => {
    let monotonicNowMs = 0;
    let overrunCandidateRead = true;
    revisions = [revision('r-deadline')];
    candidateRefs = [{ revisionId: 'r-deadline', cognitionId: 'cognition-r-deadline' }];
    context = new Context({
      repository: new SqliteContextRepository(db),
      lexicalCandidates: {
        contextCandidates: () => {
          if (overrunCandidateRead) monotonicNowMs = 10;
          return candidateRefs;
        },
        appliedWatermark: () => '7',
      },
      cognition: {
        readCurrent: () => revisions,
        inspectContextCandidate: () => null,
        currentWatermark: () => '7',
      },
      outputBudgetChars: () => 2200,
      maxItems: () => 20,
      retentionDays: () => 30,
      nowMs: () => contextNowMs,
      deadlineNowMs: () => monotonicNowMs,
    });

    expect(() => context.prepare(request({ deadlineMs: 10 }))).toThrow(ContextDeadlineExceeded);
    expect(db.get<{ n: number }>('SELECT COUNT(*) AS n FROM ct_context_packs')?.n).toBe(0);

    monotonicNowMs = 0;
    overrunCandidateRead = false;
    const prepared = context.prepare(request({ deadlineMs: 10 }));
    monotonicNowMs = 10;
    expect(() => context.commit(prepared, () => undefined)).toThrow(ContextDeadlineExceeded);
    expect(db.get<{ n: number }>('SELECT COUNT(*) AS n FROM ct_context_packs')?.n).toBe(0);

    monotonicNowMs = 0;
    const committerOverrun = context.prepare(request({
      runId: 'run-committer-overrun',
      nativeTurnId: 'turn-committer-overrun',
      deadlineMs: 10,
    }));
    expect(() => context.commit(committerOverrun, () => {
      monotonicNowMs = 10;
    })).toThrow(ContextDeadlineExceeded);
    expect(db.get<{ n: number }>('SELECT COUNT(*) AS n FROM ct_context_packs')?.n).toBe(0);

    monotonicNowMs = 0;
    const persistenceOverrunRepository = new class extends SqliteContextRepository {
      override persist(value: PreparedContextPack): void {
        super.persist(value);
        monotonicNowMs = 10;
      }
    }(db);
    const persistenceOverrunContext = new Context({
      repository: persistenceOverrunRepository,
      lexicalCandidates: { contextCandidates: () => candidateRefs, appliedWatermark: () => '7' },
      cognition: {
        readCurrent: () => revisions,
        inspectContextCandidate: () => null,
        currentWatermark: () => '7',
      },
      outputBudgetChars: () => 2200,
      maxItems: () => 20,
      retentionDays: () => 30,
      nowMs: () => contextNowMs,
      deadlineNowMs: () => monotonicNowMs,
    });
    const persistenceOverrun = persistenceOverrunContext.prepare(request({
      runId: 'run-persistence-overrun',
      nativeTurnId: 'turn-persistence-overrun',
      deadlineMs: 10,
    }));
    expect(() => persistenceOverrunContext.commit(persistenceOverrun, () => undefined))
      .toThrow(ContextDeadlineExceeded);
    expect(db.get<{ n: number }>('SELECT COUNT(*) AS n FROM ct_context_packs')?.n).toBe(0);
  });

  it('normalizes the Support lexical stale signal into Context fail-open handling', () => {
    context = new Context({
      repository: new SqliteContextRepository(db),
      lexicalCandidates: {
        contextCandidates: () => { throw new ContextLexicalCandidateStale(); },
        appliedWatermark: () => '7',
      },
      cognition: {
        readCurrent: () => [],
        inspectContextCandidate: () => null,
        currentWatermark: () => '7',
      },
      outputBudgetChars: () => 2200,
      maxItems: () => 20,
      retentionDays: () => 30,
      nowMs: () => contextNowMs,
      deadlineNowMs: () => 0,
    });

    expect(() => context.prepare(request())).toThrow(ContextIndexStale);
  });

  it('atomically freezes/replays one pack, rolls back a failed run write, and invalidates on source deletion', async () => {
    revisions = [revision('r-1', { statement: 'blue deployment policy' })];
    candidateRefs = [{ revisionId: 'r-1', cognitionId: 'cognition-r-1' }];
    const prepared = context.prepare(request());

    expect(() => context.commit(prepared, () => {
      throw new Error('simulated AgentRuntime write failure');
    })).toThrow('simulated AgentRuntime write failure');
    expect(db.get<{ count: number }>('SELECT COUNT(*) AS count FROM ct_context_packs')?.count).toBe(0);

    context.commit(prepared, () => undefined);
    expect(context.readFrozen({
      runId: 'run-1', nativeTurnId: 'turn-1', packIdentity: prepared.packIdentity,
    })?.content).toContain('blue deployment policy');
    expect(context.readFrozen({
      runId: 'run-1', nativeTurnId: 'other-turn', packIdentity: prepared.packIdentity,
    })).toBeNull();
    expect(context.apply({
      operationKind: 'DELETE_SOURCE', targetIdentityKind: 'SOURCE_ID', sourceId: 'source-r-1',
      operationId: 'delete-1', targetKey: 'source-r-1',
      deletionGeneration: 1, sourceGeneration: 1, conversation: null,
    })).toEqual({ outcome: 'APPLIED' });
    expect(context.readFrozen({
      runId: 'run-1', nativeTurnId: 'turn-1', packIdentity: prepared.packIdentity,
    })).toBeNull();
    expect(db.get<{ count: number }>(
      "SELECT COUNT(*) AS count FROM ct_projection_work_receipts WHERE receipt_kind = 'INVALIDATION' AND state = 'done'",
    )?.count).toBe(1);
  });

  it('purges expired frozen packs only through explicit Context maintenance', () => {
    revisions = [revision('r-1')];
    candidateRefs = [{ revisionId: 'r-1', cognitionId: 'cognition-r-1' }];
    const prepared = context.prepare(request());
    context.commit(prepared, () => undefined);

    expect(context.purgeExpired(Date.now() + 31 * 24 * 60 * 60 * 1000)).toBe(1);
    expect(context.readFrozen({
      runId: 'run-1', nativeTurnId: 'turn-1', packIdentity: prepared.packIdentity,
    })).toBeNull();
    expect(db.get<{ count: number }>(
      "SELECT COUNT(*) AS count FROM ct_projection_work_receipts WHERE receipt_kind = 'RETENTION_SWEEP' AND state = 'done'",
    )?.count).toBe(1);
  });
});
