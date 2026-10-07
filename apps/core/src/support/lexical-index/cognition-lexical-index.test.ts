import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { openDatabase, type SqliteDatabase } from '../../adapters/sqlite/database.js';
import { runMigrations } from '../../adapters/sqlite/migrations.js';
import { defaultMigrationsDir } from '../../composition/paths.js';
import {
  CognitionLexicalIndexStale,
  type CognitionLexicalProjection,
  type CognitionLexicalProjectionPort,
} from '../../modules/cognition/cognition-contract.js';
import { productionResourceCleanupPolicy } from '../resource-cleanup.js';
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
      listCurrentRevisionRefs: () =>
        [...projections.values()].map((entry) => ({
          revisionId: entry.revisionId,
          cognitionId: entry.cognitionId,
        })),
    };
  });

  afterEach(() => {
    productionResourceCleanupPolicy.run('cognition lexical fixture cleanup failed', [
      () => database.close(),
      () => rmSync(directory, { recursive: true, force: true }),
    ]);
  });

  function projection(revisionId: string, statement: string, type: CognitionLexicalProjection['type'] = 'UserPreference'): CognitionLexicalProjection {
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

    expect(() =>
      index.relationCandidates({
        statement: 'concise canonical code',
        type: 'UserPreference',
        limit: 8,
      }),
    ).toThrow(CognitionLexicalIndexStale);
    await drain(index);
    expect(
      index.relationCandidates({
        statement: 'concise canonical code',
        type: 'UserPreference',
        limit: 8,
      }),
    ).toEqual([{ revisionId: 'revision-1', cognitionId: 'cognition-revision-1' }]);
    expect(index.projectionStatus()).toMatchObject({ readiness: 'CURRENT', isCurrent: true });
  });

  it('removes a large retraction cut with one bounded operation receipt', async () => {
    const index = worker();
    const retired = projection('revision-retired', 'retired indexed statement');
    projections.set(retired.revisionId, retired);
    store.recordProjectionWork({
      revisionId: retired.revisionId,
      cognitionId: retired.cognitionId,
      supersedesRevisionId: null,
      createdAtMs: 1,
    });
    await drain(index);
    projections.delete(retired.revisionId);
    const previousRevisionIds = [retired.revisionId, ...Array.from({ length: 2_047 }, (_, ordinal) => `revision-unindexed-${ordinal}`)];
    const run = vi.spyOn(database, 'run');

    store.recordRetractionBatch({ operationId: 'operation-retract-many', previousRevisionIds, createdAtMs: 2 });

    expect(run).toHaveBeenCalledTimes(3);
    expect(database.get<{ count: number }>('SELECT count(*) AS count FROM app_cognition_fts')?.count).toBe(0);
    expect(database.get('SELECT owner_kind, owner_object_id FROM app_cognition_fts_work_receipts WHERE status = ?', 'pending')).toEqual({
      owner_kind: 'COGNITION_OPERATION',
      owner_object_id: 'operation-retract-many',
    });
    expect(store.projectionStatus()).toMatchObject({
      pendingReceipts: 1,
      latestWrittenOwnerWatermark: 2,
      readiness: 'UPDATING',
    });
    await drain(index);
    expect(store.projectionStatus()).toMatchObject({ readiness: 'CURRENT', isCurrent: true });
  });

  it('applies a concrete type filter without owning Context selection', async () => {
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

    expect(index.relationCandidates({ statement: 'always verify the owner', type: 'WorldClaim', limit: 8 })).toEqual([
      { revisionId: claim.revisionId, cognitionId: claim.cognitionId },
    ]);
  });

  it('atomically replaces a superseded head instead of leaving two searchable revisions', async () => {
    const index = worker();
    const first = projection('revision-1', 'old preference');
    projections.set(first.revisionId, first);
    store.recordProjectionWork({
      revisionId: first.revisionId,
      cognitionId: first.cognitionId,
      supersedesRevisionId: null,
      createdAtMs: 1,
    });
    await drain(index);

    projections.delete(first.revisionId);
    const next = projection('revision-2', 'new preference');
    projections.set(next.revisionId, next);
    store.recordProjectionWork({
      revisionId: next.revisionId,
      cognitionId: next.cognitionId,
      supersedesRevisionId: first.revisionId,
      createdAtMs: 2,
    });
    await drain(index);

    expect(index.relationCandidates({ statement: 'old preference', type: null, limit: 8 })).toEqual([]);
    expect(index.relationCandidates({ statement: 'new preference', type: null, limit: 8 })).toEqual([
      { revisionId: next.revisionId, cognitionId: next.cognitionId },
    ]);
  });

  it('reports terminal failure honestly and rebuilds only from current owner truth', async () => {
    const index = worker(1);
    const current = projection('revision-current', 'recover projection');
    projections.set(current.revisionId, current);
    database.run('UPDATE cg_owner_state SET watermark = 1, active_head_count = 1 WHERE owner_id = 1');
    store.recordProjectionWork({
      revisionId: current.revisionId,
      cognitionId: current.cognitionId,
      supersedesRevisionId: null,
      createdAtMs: 1,
    });
    const [claim] = index.claimDue(Date.now() + 10, 1);
    index.failClaim(claim!, { errorCode: 'SYNTHETIC_FAILURE' });

    expect(index.projectionStatus()).toMatchObject({ readiness: 'FAILED', failedReceipts: 1 });
    expect(() => index.relationCandidates({ statement: 'recover projection', type: null, limit: 8 })).toThrow(CognitionLexicalIndexStale);
    expect(index.rebuildIfFailed(Date.now() + 20)).toBe(1);
    await drain(index, Date.now() + 30);
    expect(index.relationCandidates({ statement: 'recover projection', type: null, limit: 8 })).toHaveLength(1);
  });

  it('rebuilds to the canonical watermark even when historical revisions outnumber current heads', async () => {
    const index = worker();
    const current = projection('revision-current', 'current judgment after correction');
    projections.set(current.revisionId, current);
    database.run('UPDATE cg_owner_state SET watermark = 4, active_head_count = 1 WHERE owner_id = 1');

    expect(store.rebuild(source.listCurrentRevisionRefs(), 1)).toBe(1);
    await drain(index);
    expect(index.projectionStatus()).toMatchObject({ appliedOwnerWatermark: 4, latestWrittenOwnerWatermark: 4, isCurrent: true });
    expect(index.relationCandidates({ statement: 'current judgment after correction', type: null, limit: 8 })).toHaveLength(1);

    projections.clear();
    database.run('UPDATE cg_owner_state SET watermark = 5, active_head_count = 0 WHERE owner_id = 1');
    expect(store.rebuild(source.listCurrentRevisionRefs(), 2)).toBe(0);
    expect(index.projectionStatus()).toMatchObject({ appliedOwnerWatermark: 5, latestWrittenOwnerWatermark: 5, isCurrent: true });
    expect(index.relationCandidates({ statement: 'current judgment after correction', type: null, limit: 8 })).toEqual([]);
  });

  it('recovers an expired owner claim without duplicating the projection', async () => {
    const index = worker();
    const current = projection('revision-expired', 'lease recovery');
    projections.set(current.revisionId, current);
    store.recordProjectionWork({
      revisionId: current.revisionId,
      cognitionId: current.cognitionId,
      supersedesRevisionId: null,
      createdAtMs: 1,
    });
    const [claim] = index.claimDue(10, 1);
    expect(index.recoverExpiredClaims(claim!.leaseUntilMs + 1)).toBe(1);
    await drain(index, claim!.leaseUntilMs + 2);
    expect(database.get<{ count: number }>('SELECT count(*) AS count FROM app_cognition_fts')?.count).toBe(1);
  });
  it('yields between offline batches, releases held claims and resumes after cancellation', async () => {
    database.transaction(() => {
      for (let ordinal = 0; ordinal < 2_501; ordinal += 1) {
        store.recordProjectionWork({
          revisionId: `offline-${ordinal}`,
          cognitionId: `cognition-${ordinal}`,
          supersedesRevisionId: null,
          createdAtMs: 1,
        });
      }
    });
    const controller = new AbortController();
    const reason = new Error('cancel offline batch');
    const scheduled = setImmediate(() => controller.abort(reason));
    const index = worker();
    try {
      await expect(index.drainRebuild(Date.now(), controller.signal)).rejects.toBe(reason);
    } finally {
      clearImmediate(scheduled);
    }
    expect(store.projectionStatus()).toMatchObject({ pendingReceipts: 1_501, processingReceipts: 0, failedReceipts: 0 });
    expect(await index.drainRebuild(Date.now(), new AbortController().signal)).toBe(1_501);
    expect(store.projectionStatus()).toMatchObject({ isCurrent: true, pendingReceipts: 0, processingReceipts: 0, failedReceipts: 0 });
  });
});
