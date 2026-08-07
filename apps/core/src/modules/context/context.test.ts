import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openDatabase, type SqliteDatabase } from '../../adapters/sqlite/database.js';
import { SqliteContextRepository } from '../../adapters/sqlite/context-repository.js';
import { runMigrations } from '../../adapters/sqlite/migrations.js';
import { defaultMigrationsDir } from '../../composition/paths.js';
import type { CurrentCognitionRevision } from '../cognition/cognition-contract.js';
import { ContextLexicalCandidateStale, type ContextRequest } from './context-contract.js';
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

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'sapilume-context-'));
    db = openDatabase(join(dir, 'test.db'), 5000);
    runMigrations(db, defaultMigrationsDir);
    revisions = [];
    candidateRefs = [];
    appliedWatermark = '7';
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
        inspectContextCognition: (cognitionId) => {
          const candidate = revisions.find((entry) => entry.cognitionId === cognitionId);
          return candidate === undefined ? null : { kind: 'CURRENT', revision: candidate };
        },
        currentWatermark: () => '7',
      },
      outputBudgetChars: () => 2200,
      maxItems: () => 20,
      retentionDays: () => 30,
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
      decisions: expect.arrayContaining([
        expect.objectContaining({
          cognitionId: 'cognition-r-project',
          revisionId: 'r-project',
          outcome: 'INCLUDED',
          reasonCodes: ['INCLUDED_SCOPE_MATCH', 'INCLUDED_TASK_RELEVANT'],
          onDemand: false,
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
        inspectContextCognition: (cognitionId) => {
          const candidate = revisions.find((entry) => entry.cognitionId === cognitionId);
          return candidate === undefined ? null : { kind: 'CURRENT', revision: candidate };
        },
        currentWatermark: () => '7',
      },
      outputBudgetChars: () => 80,
      maxItems: () => 1,
      retentionDays: () => 30,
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

  it('records deletion/retraction reason producers and evaluates a non-candidate only on demand', () => {
    revisions = [revision('r-on-demand', { type: 'ProjectDecision' })];
    candidateRefs = [{ revisionId: 'r-deleted', cognitionId: 'cognition-r-deleted' }];
    context = new Context({
      repository: new SqliteContextRepository(db),
      lexicalCandidates: { contextCandidates: () => candidateRefs, appliedWatermark: () => '7' },
      cognition: {
        readCurrent: () => [],
        inspectContextCandidate: (revisionId) =>
          revisionId === 'r-deleted'
            ? {
                kind: 'EXCLUDED',
                cognitionId: 'cognition-r-deleted',
                revisionId,
                reasonCode: 'EXCLUDED_SOURCE_DELETED',
              }
            : null,
        inspectContextCognition: (cognitionId) =>
          cognitionId === 'cognition-r-on-demand'
            ? { kind: 'CURRENT', revision: revisions[0]! }
            : null,
        currentWatermark: () => '7',
      },
      outputBudgetChars: () => 2200,
      maxItems: () => 20,
      retentionDays: () => 30,
    });
    const prepared = context.prepare(request());
    context.commit(prepared, () => undefined);

    expect(context.explain({
      packId: prepared.packId,
      projectId: 'project-1',
      cognitionId: 'cognition-r-deleted',
    })?.decisions).toEqual([expect.objectContaining({
      outcome: 'EXCLUDED', reasonCodes: ['EXCLUDED_SOURCE_DELETED'], onDemand: false,
    })]);
    expect(context.explain({
      packId: prepared.packId,
      projectId: 'project-1',
      cognitionId: 'cognition-r-on-demand',
    })?.decisions).toEqual([expect.objectContaining({
      cognitionId: 'cognition-r-on-demand',
      outcome: 'EXCLUDED',
      reasonCodes: ['EXCLUDED_LOW_RELEVANCE'],
      onDemand: true,
    })]);
    expect(context.explain({ packId: prepared.packId, projectId: 'other-project' })).toBeNull();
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
        inspectContextCognition: () => null,
        currentWatermark: () => '7',
      },
      outputBudgetChars: () => 2200,
      maxItems: () => 20,
      retentionDays: () => 30,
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
