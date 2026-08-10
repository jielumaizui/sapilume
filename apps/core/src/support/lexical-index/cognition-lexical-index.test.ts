import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openDatabase, type SqliteDatabase } from '../../adapters/sqlite/database.js';
import { runMigrations } from '../../adapters/sqlite/migrations.js';
import { defaultMigrationsDir } from '../../composition/paths.js';
import {
  CognitionLexicalIndexStale,
  type CognitionLexicalProjection,
  type CognitionLexicalProjectionPort,
} from '../../modules/cognition/cognition-contract.js';
import { ContextLexicalCandidateStale } from '../../modules/context/context-contract.js';
import { CognitionLexicalIndex } from './cognition-lexical-index.js';
import { SqliteCognitionLexicalStore } from './cognition-lexical-store.js';

const applicability = {
  summary: 'global software work',
  activities: ['coding'],
  objects: [],
  toolsTechnologies: [],
  environments: [],
  audiences: [],
};

describe('global Cognition lexical projection', () => {
  let directory: string;
  let database: SqliteDatabase;
  let store: SqliteCognitionLexicalStore;
  let projections: Map<string, CognitionLexicalProjection>;
  let source: CognitionLexicalProjectionPort;

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), 'sapilume-global-lexical-'));
    database = openDatabase(join(directory, 'sapilume.db'), 1_000);
    runMigrations(database, defaultMigrationsDir);
    store = new SqliteCognitionLexicalStore(database);
    projections = new Map();
    source = {
      readLexicalProjection: (revisionId) => projections.get(revisionId) ?? null,
      listCurrentRevisionRefs: () => [...projections.values()].map((entry) => ({
        revisionId: entry.revisionId,
        cognitionId: entry.cognitionId,
      })),
      revisionIdsWithEvidenceInSource: () => [],
    };
  });

  afterEach(() => {
    database.close();
    rmSync(directory, { recursive: true, force: true });
  });

  function projection(
    revisionId: string,
    statement: string,
    type: CognitionLexicalProjection['type'] = 'UserPreference',
  ): CognitionLexicalProjection {
    return {
      revisionId,
      cognitionId: `cognition-${revisionId}`,
      statement,
      type,
      applicability,
      temporalValidity: { kind: 'STANDING' },
    };
  }

  function worker(maxAttempts = 2): CognitionLexicalIndex {
    return new CognitionLexicalIndex({
      store,
      projectionSource: () => source,
      retryPolicy: { maxAttempts, delayMs: () => 1 },
      claimLeaseMs: 1_000,
    });
  }

  async function drain(index: CognitionLexicalIndex, nowMs = Date.now() + 10): Promise<void> {
    for (const claim of index.claimDue(nowMs, 20)) {
      await index.executeClaim(claim, new AbortController().signal);
    }
  }

  it('fails every candidate read closed until the owner receipt is applied', async () => {
    const index = worker();
    const current = projection('revision-1', 'prefer concise canonical code');
    projections.set(current.revisionId, current);
    store.recordProjectionWork({
      revisionId: current.revisionId,
      cognitionId: current.cognitionId,
      supersedesRevisionId: null,
      createdAtMs: 1,
    });

    expect(() => index.relationCandidates({
      statement: 'concise canonical code', type: 'UserPreference', limit: 8,
    })).toThrow(CognitionLexicalIndexStale);
    expect(() => index.contextCandidates({
      terms: ['canonical'], agentRegistrationId: 'agent-1', limit: 8,
    })).toThrow(ContextLexicalCandidateStale);

    await drain(index);
    expect(index.relationCandidates({
      statement: 'concise canonical code', type: 'UserPreference', limit: 8,
    })).toEqual([{ revisionId: 'revision-1', cognitionId: 'cognition-revision-1' }]);
    expect(index.projectionStatus()).toMatchObject({ readiness: 'CURRENT', isCurrent: true });
  });

  it('recalls global directives without query terms and still applies a concrete type filter', async () => {
    const index = worker();
    const directive = projection('revision-directive', 'always verify the owner', 'UserDirective');
    const claim = projection('revision-claim', 'always verify the owner', 'WorldClaim');
    for (const entry of [directive, claim]) {
      projections.set(entry.revisionId, entry);
      store.recordProjectionWork({
        revisionId: entry.revisionId,
        cognitionId: entry.cognitionId,
        supersedesRevisionId: null,
        createdAtMs: 1,
      });
    }
    await drain(index);

    expect(index.contextCandidates({ terms: [], agentRegistrationId: 'agent-1', limit: 8 }))
      .toEqual([{ revisionId: directive.revisionId, cognitionId: directive.cognitionId }]);
    expect(index.relationCandidates({ statement: 'always verify the owner', type: 'WorldClaim', limit: 8 }))
      .toEqual([{ revisionId: claim.revisionId, cognitionId: claim.cognitionId }]);
  });

  it('atomically replaces a superseded head instead of leaving two searchable revisions', async () => {
    const index = worker();
    const first = projection('revision-1', 'old preference');
    projections.set(first.revisionId, first);
    store.recordProjectionWork({
      revisionId: first.revisionId, cognitionId: first.cognitionId,
      supersedesRevisionId: null, createdAtMs: 1,
    });
    await drain(index);

    projections.delete(first.revisionId);
    const next = projection('revision-2', 'new preference');
    projections.set(next.revisionId, next);
    store.recordProjectionWork({
      revisionId: next.revisionId, cognitionId: next.cognitionId,
      supersedesRevisionId: first.revisionId, createdAtMs: 2,
    });
    await drain(index);

    expect(index.relationCandidates({ statement: 'old preference', type: null, limit: 8 })).toEqual([]);
    expect(index.relationCandidates({ statement: 'new preference', type: null, limit: 8 }))
      .toEqual([{ revisionId: next.revisionId, cognitionId: next.cognitionId }]);
  });

  it('reports terminal failure honestly and rebuilds only from current owner truth', async () => {
    const index = worker(1);
    const current = projection('revision-current', 'recover projection');
    projections.set(current.revisionId, current);
    store.recordProjectionWork({
      revisionId: current.revisionId, cognitionId: current.cognitionId,
      supersedesRevisionId: null, createdAtMs: 1,
    });
    const [claim] = index.claimDue(Date.now() + 10, 1);
    index.failClaim(claim!, { errorCode: 'SYNTHETIC_FAILURE' });

    expect(index.projectionStatus()).toMatchObject({ readiness: 'FAILED', failedReceipts: 1 });
    expect(() => index.relationCandidates({ statement: 'recover projection', type: null, limit: 8 }))
      .toThrow(CognitionLexicalIndexStale);
    expect(index.rebuildIfFailed(Date.now() + 20)).toBe(1);
    await drain(index, Date.now() + 30);
    expect(index.relationCandidates({ statement: 'recover projection', type: null, limit: 8 }))
      .toHaveLength(1);
  });

  it('recovers an expired owner claim without duplicating the projection', async () => {
    const index = worker();
    const current = projection('revision-expired', 'lease recovery');
    projections.set(current.revisionId, current);
    store.recordProjectionWork({
      revisionId: current.revisionId, cognitionId: current.cognitionId,
      supersedesRevisionId: null, createdAtMs: 1,
    });
    const [claim] = index.claimDue(10, 1);
    expect(index.recoverExpiredClaims(claim!.leaseUntilMs + 1)).toBe(1);
    await drain(index, claim!.leaseUntilMs + 2);
    expect(database.get<{ count: number }>('SELECT count(*) AS count FROM app_cognition_fts')?.count)
      .toBe(1);
  });
});
