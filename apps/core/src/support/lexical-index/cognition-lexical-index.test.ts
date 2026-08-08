import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openDatabase, type SqliteDatabase } from '../../adapters/sqlite/database.js';
import { runMigrations } from '../../adapters/sqlite/migrations.js';
import { defaultMigrationsDir } from '../../composition/paths.js';
import type {
  CognitionLexicalProjection,
  CognitionLexicalProjectionPort,
} from '../../modules/cognition/cognition-contract.js';
import { CognitionLexicalIndex, type LexicalTerminalFailure } from './cognition-lexical-index.js';
import { SqliteCognitionLexicalStore } from './cognition-lexical-store.js';

/**
 * F1-06 RED: the Support lexical projection (implementation plan §11 F1-06
 * RED list: watermark stale / fail closed / rebuild, delete exclusion, no
 * resurrection). The Cognition side of the projection port is a narrow test
 * double here; the end-to-end integration with the real Cognition owner is
 * covered by the cognition dedupe/coverage suites.
 */
class FakeProjectionSource implements CognitionLexicalProjectionPort {
  readonly projections = new Map<string, CognitionLexicalProjection>();
  readonly evidenceBySource = new Map<string, string[]>();

  readLexicalProjection(revisionId: string): CognitionLexicalProjection | null {
    return this.projections.get(revisionId) ?? null;
  }

  listCurrentRevisionRefs(): readonly { readonly revisionId: string; readonly cognitionId: string }[] {
    return [...this.projections.values()].map((projection) => ({
      revisionId: projection.revisionId,
      cognitionId: projection.cognitionId,
    }));
  }

  revisionIdsWithEvidenceInSource(sourceId: string): readonly string[] {
    return this.evidenceBySource.get(sourceId) ?? [];
  }
}

describe('CognitionLexicalIndex (F1-06 Support lexical projection)', () => {
  let dir: string;
  let db: SqliteDatabase;
  let store: SqliteCognitionLexicalStore;
  let source: FakeProjectionSource;
  let index: CognitionLexicalIndex;
  let terminalFailures: LexicalTerminalFailure[];

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'sapilume-lexical-'));
    db = openDatabase(join(dir, 'test.db'), 5000);
    runMigrations(db, defaultMigrationsDir);
    store = new SqliteCognitionLexicalStore(db);
    source = new FakeProjectionSource();
    terminalFailures = [];
    index = new CognitionLexicalIndex({
      store,
      projectionSource: () => source,
      retryPolicy: { maxAttempts: 3, delayMs: () => 1 },
      claimLeaseMs: 30_000,
      onTerminalFailure: (failure) => {
        terminalFailures.push(failure);
      },
    });
  });

  afterEach(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  function addProjection(
    revisionId: string,
    statement: string,
    overrides: Partial<CognitionLexicalProjection> = {},
  ): CognitionLexicalProjection {
    const projection: CognitionLexicalProjection = {
      revisionId,
      cognitionId: `cognition-${revisionId}`,
      statement,
      type: 'UserPreference',
      effectiveScope: 'PROJECT',
      scopeProjectId: 'project-1',
      scopeAgentRegistrationId: null,
      temporalValidity: { kind: 'STANDING' },
      ...overrides,
    };
    source.projections.set(revisionId, projection);
    return projection;
  }

  function recordWork(revisionId: string, supersedes: string | null = null): void {
    const projection = source.projections.get(revisionId);
    store.recordProjectionWork({
      revisionId,
      cognitionId: projection?.cognitionId ?? `cognition-${revisionId}`,
      supersedesRevisionId: supersedes,
      createdAtMs: Date.now(),
    });
  }

  async function driveOnce(): Promise<number> {
    const claims = index.claimDue(Date.now(), 8);
    for (const claim of claims) {
      await index.executeClaim(claim, new AbortController().signal);
    }
    return claims.length;
  }

  it('applies a receipt and advances the watermark; candidates then answer', async () => {
    addProjection('revision-1', 'the release freezes on Friday');
    recordWork('revision-1');
    // While the receipt pends the watermark lags: candidates fail closed.
    expect(() =>
      index.relationCandidates({
        statement: 'the release freezes on Friday',
        type: 'UserPreference',
        scopeProjectId: 'project-1',
        scopeAgentRegistrationId: null,
        scopeMatch: 'EXACT',
        limit: 8,
      }),
    ).toThrowError(expect.objectContaining({ code: 'COGNITION_LEXICAL_INDEX_STALE' }));

    expect(await driveOnce()).toBe(1);
    expect(index.projectionStatus()).toMatchObject({
      pendingReceipts: 0,
      processingReceipts: 0,
      failedReceipts: 0,
      appliedReceiptSeq: 1,
      latestWrittenReceiptSeq: 1,
      isCurrent: true,
    });
    const candidates = index.relationCandidates({
      statement: 'the release freezes on Friday',
      type: 'UserPreference',
      scopeProjectId: 'project-1',
      scopeAgentRegistrationId: null,
      scopeMatch: 'EXACT',
      limit: 8,
    });
    expect(candidates).toEqual([{ revisionId: 'revision-1', cognitionId: 'cognition-revision-1' }]);
  });

  it('fails every FTS consumer closed while a claimed batch is only partially applied', async () => {
    addProjection('revision-1', 'shared partial batch marker');
    addProjection('revision-2', 'shared partial batch marker');
    recordWork('revision-1');
    recordWork('revision-2');

    const claims = index.claimDue(Date.now(), 2);
    expect(claims).toHaveLength(2);
    // Complete the later receipt first. MAX(done) now equals the latest
    // written sequence, but receipt 1 is still processing and the FTS view is
    // necessarily partial.
    await index.executeClaim(claims[1]!, new AbortController().signal);

    expect(index.projectionStatus()).toEqual({
      pendingReceipts: 0,
      processingReceipts: 1,
      failedReceipts: 0,
      appliedReceiptSeq: 2,
      latestWrittenReceiptSeq: 2,
      isCurrent: false,
    });
    expect(() =>
      index.relationCandidates({
        statement: 'shared partial batch marker',
        type: 'UserPreference',
        scopeProjectId: 'project-1',
        scopeAgentRegistrationId: null,
        scopeMatch: 'EXACT',
        limit: 8,
      }),
    ).toThrowError(expect.objectContaining({ code: 'COGNITION_LEXICAL_INDEX_STALE' }));
    expect(() =>
      index.contextCandidates({
        terms: ['shared', 'partial'],
        projectId: 'project-1',
        agentRegistrationId: 'registration-1',
        limit: 8,
      }),
    ).toThrowError(expect.objectContaining({ code: 'CONTEXT_LEXICAL_CANDIDATES_STALE' }));

    await index.executeClaim(claims[0]!, new AbortController().signal);
    expect(index.projectionStatus()).toMatchObject({
      processingReceipts: 0,
      appliedReceiptSeq: 2,
      latestWrittenReceiptSeq: 2,
      isCurrent: true,
    });
    expect(
      index.relationCandidates({
        statement: 'shared partial batch marker',
        type: 'UserPreference',
        scopeProjectId: 'project-1',
        scopeAgentRegistrationId: null,
        scopeMatch: 'EXACT',
        limit: 8,
      }),
    ).toHaveLength(2);
  });

  it('scopes candidates by type/scope and caps them at the query limit', async () => {
    for (let index_ = 1; index_ <= 10; index_ += 1) {
      addProjection(`revision-${index_}`, 'shared statement marker alpha');
      recordWork(`revision-${index_}`);
    }
    addProjection('revision-other-type', 'shared statement marker alpha', { type: 'WorldClaim' });
    recordWork('revision-other-type');
    addProjection('revision-other-project', 'shared statement marker alpha', {
      scopeProjectId: 'project-2',
    });
    recordWork('revision-other-project');
    addProjection('revision-agent', 'shared statement marker alpha', {
      scopeAgentRegistrationId: 'registration-1',
    });
    recordWork('revision-agent');
    let applied = 0;
    // The claim bound is 8 per pass; drain every recorded receipt.
    for (let pass = 0; pass < 4; pass += 1) {
      applied += await driveOnce();
    }
    expect(applied).toBe(13);
    const candidates = index.relationCandidates({
      statement: 'shared statement marker alpha',
      type: 'UserPreference',
      scopeProjectId: 'project-1',
      scopeAgentRegistrationId: null,
      scopeMatch: 'EXACT',
      limit: 8,
    });
    // At most 8, and never the other type, Project or agent-scoped rows.
    expect(candidates.length).toBe(8);
    const ids = candidates.map((candidate) => candidate.revisionId);
    expect(ids).not.toContain('revision-other-type');
    expect(ids).not.toContain('revision-other-project');
    expect(ids).not.toContain('revision-agent');
  });

  it('recalls across types and the project-wide/own-agent scope union for a compatible query', async () => {
    addProjection('revision-project', 'shared statement marker beta');
    recordWork('revision-project');
    addProjection('revision-world', 'shared statement marker beta', { type: 'WorldClaim' });
    recordWork('revision-world');
    addProjection('revision-own-agent', 'shared statement marker beta', {
      scopeAgentRegistrationId: 'registration-1',
    });
    recordWork('revision-own-agent');
    addProjection('revision-other-agent', 'shared statement marker beta', {
      scopeAgentRegistrationId: 'registration-2',
    });
    recordWork('revision-other-agent');
    for (let pass = 0; pass < 4; pass += 1) {
      await driveOnce();
    }

    // The F1-07 request-time recall: the type is not judged yet, and the
    // scope union keeps the own-Agent and project-wide heads visible.
    const recalled = index.relationCandidates({
      statement: 'shared statement marker beta',
      type: null,
      scopeProjectId: 'project-1',
      scopeAgentRegistrationId: 'registration-1',
      scopeMatch: 'COMPATIBLE',
      limit: 8,
    });
    const recalledIds = recalled.map((candidate) => candidate.revisionId);
    expect(recalledIds).toContain('revision-project');
    expect(recalledIds).toContain('revision-world');
    expect(recalledIds).toContain('revision-own-agent');
    expect(recalledIds).not.toContain('revision-other-agent');

    // The dedupe close stays exact: an Agent-scoped statement never recalls
    // the project-wide row as a reinforcement target.
    const exact = index.relationCandidates({
      statement: 'shared statement marker beta',
      type: 'UserPreference',
      scopeProjectId: 'project-1',
      scopeAgentRegistrationId: 'registration-1',
      scopeMatch: 'EXACT',
      limit: 8,
    });
    expect(exact.map((candidate) => candidate.revisionId)).toEqual(['revision-own-agent']);

    // A null-Agent query only ever sees project-wide rows.
    const projectWide = index.relationCandidates({
      statement: 'shared statement marker beta',
      type: null,
      scopeProjectId: 'project-1',
      scopeAgentRegistrationId: null,
      scopeMatch: 'COMPATIBLE',
      limit: 8,
    });
    expect(projectWide.map((candidate) => candidate.revisionId).sort()).toEqual([
      'revision-project',
      'revision-world',
    ]);
  });

  it('bounds Context recall to the project-wide and requesting-Agent scope before ranking', async () => {
    addProjection('revision-project', 'release plan is frozen on Friday', {
      type: 'ProjectDecision',
    });
    addProjection('revision-own-agent', 'release plan is frozen on Friday', {
      scopeAgentRegistrationId: 'registration-1',
    });
    addProjection('revision-other-agent', 'release plan is frozen on Friday', {
      scopeAgentRegistrationId: 'registration-2',
    });
    addProjection('revision-other-project', 'release plan is frozen on Friday', {
      scopeProjectId: 'project-2',
    });
    addProjection('revision-no-query-directive', 'always cite the release owner', {
      type: 'UserDirective',
    });
    addProjection('revision-no-query-world-claim', 'the release is annual', {
      type: 'WorldClaim',
    });
    for (const revisionId of source.projections.keys()) {
      recordWork(revisionId);
    }
    while ((await driveOnce()) > 0) {
      // The test deliberately records more than one claim batch.
    }

    const matching = index.contextCandidates({
      terms: ['release', 'Friday'],
      projectId: 'project-1',
      agentRegistrationId: 'registration-1',
      limit: 2,
    });
    expect(matching).toHaveLength(2);
    expect(matching.map((candidate) => candidate.revisionId)).toEqual(
      expect.arrayContaining(['revision-project', 'revision-own-agent']),
    );
    expect(matching.map((candidate) => candidate.revisionId)).not.toContain('revision-other-agent');
    expect(matching.map((candidate) => candidate.revisionId)).not.toContain('revision-other-project');

    const noQuery = index.contextCandidates({
      terms: [],
      projectId: 'project-1',
      agentRegistrationId: 'registration-1',
      limit: 8,
    });
    expect(noQuery.map((candidate) => candidate.revisionId)).toContain(
      'revision-no-query-directive',
    );
    expect(noQuery.map((candidate) => candidate.revisionId)).not.toContain(
      'revision-no-query-world-claim',
    );
  });

  it('keeps USER_GLOBAL projections visible across Projects without widening Project scope', async () => {
    addProjection('revision-user-global', 'global scope repair marker', {
      effectiveScope: 'USER_GLOBAL',
      scopeProjectId: 'project-2',
    });
    addProjection('revision-foreign-project', 'global scope repair marker', {
      scopeProjectId: 'project-2',
    });
    recordWork('revision-user-global');
    recordWork('revision-foreign-project');
    while ((await driveOnce()) > 0) {
      // Drain the bounded projection owner work before querying it.
    }

    expect(
      index.relationCandidates({
        statement: 'global scope repair marker',
        type: 'UserPreference',
        scopeProjectId: 'project-1',
        scopeAgentRegistrationId: null,
        scopeMatch: 'EXACT',
        limit: 8,
      }),
    ).toEqual([{ revisionId: 'revision-user-global', cognitionId: 'cognition-revision-user-global' }]);
    expect(
      index.contextCandidates({
        terms: ['global', 'scope'],
        projectId: 'project-1',
        agentRegistrationId: 'registration-1',
        limit: 8,
      }),
    ).toEqual([{ revisionId: 'revision-user-global', cognitionId: 'cognition-revision-user-global' }]);
  });

  it('replaces the superseded current head when a reinforcement receipt lands', async () => {
    addProjection('revision-1', 'the orchard has three trees');
    addProjection('revision-2', 'the orchard has three trees');
    recordWork('revision-1');
    expect(await driveOnce()).toBe(1);
    recordWork('revision-2', 'revision-1');
    expect(await driveOnce()).toBe(1);
    const candidates = index.relationCandidates({
      statement: 'the orchard has three trees',
      type: 'UserPreference',
      scopeProjectId: 'project-1',
      scopeAgentRegistrationId: null,
      scopeMatch: 'EXACT',
      limit: 8,
    });
    expect(candidates).toEqual([{ revisionId: 'revision-2', cognitionId: 'cognition-revision-2' }]);
  });

  it('a terminally failed receipt fails candidates closed until the rebuild heals them', async () => {
    addProjection('revision-1', 'marker text');
    recordWork('revision-1');
    // The projection source fails mid-claim (injected at the port seam):
    // bounded retries, then a terminal receipt.
    source.readLexicalProjection = () => {
      throw new Error('synthetic projection read failure');
    };
    for (let attempt = 0; attempt < 3; attempt += 1) {
      // The small read-ahead defeats the bounded retry's 1ms test delay.
      const claim = index.claimDue(Date.now() + 10, 1)[0];
      expect(claim).toBeDefined();
      try {
        await index.executeClaim(claim as NonNullable<typeof claim>, new AbortController().signal);
        throw new Error('expected the projection claim to fail');
      } catch {
        index.failClaim(claim as NonNullable<typeof claim>, {
          errorCode: 'PROJECTION_READ_FAILED',
        });
      }
    }
    expect(index.projectionStatus().failedReceipts).toBe(1);
    expect(terminalFailures).toHaveLength(1);
    expect(() =>
      index.relationCandidates({
        statement: 'marker text',
        type: 'UserPreference',
        scopeProjectId: 'project-1',
        scopeAgentRegistrationId: null,
        scopeMatch: 'EXACT',
        limit: 8,
      }),
    ).toThrowError(expect.objectContaining({ code: 'COGNITION_LEXICAL_INDEX_STALE' }));

    // Boot-time rebuild from the owner truth heals the projection.
    source.readLexicalProjection = (revisionId) =>
      source.projections.get(revisionId) ?? null;
    expect(index.rebuildIfFailed(Date.now())).toBe(1);
    expect(await driveOnce()).toBe(1);
    expect(index.projectionStatus()).toMatchObject({ pendingReceipts: 0, failedReceipts: 0 });
    expect(
      index.relationCandidates({
        statement: 'marker text',
        type: 'UserPreference',
        scopeProjectId: 'project-1',
        scopeAgentRegistrationId: null,
        scopeMatch: 'EXACT',
        limit: 8,
      }),
    ).toHaveLength(1);
  });

  it('excludes a deleted source’s revisions immediately and never resurrects them on rebuild', async () => {
    addProjection('revision-1', 'deleted source statement');
    addProjection('revision-2', 'surviving statement');
    recordWork('revision-1');
    recordWork('revision-2');
    source.evidenceBySource.set('source-1', ['revision-1']);
    expect(await driveOnce()).toBe(2);
    expect(
      index.relationCandidates({
        statement: 'deleted source statement',
        type: 'UserPreference',
        scopeProjectId: 'project-1',
        scopeAgentRegistrationId: null,
        scopeMatch: 'EXACT',
        limit: 8,
      }),
    ).toHaveLength(1);

    // The delete barrier participant applies inside the lifecycle transaction.
    await index.apply({
      operationKind: 'DELETE_SOURCE',
      targetIdentityKind: 'SOURCE_ID',
      operationId: 'operation-1',
      targetKey: 'source-1',
      sourceId: 'source-1',
      conversation: {
        turnId: 'turn-1',
        agentRegistrationId: 'registration-1',
        connectorInstallationId: 'installation-1',
        nativeSessionId: 'session-1',
        nativeTurnId: 'native-turn-1',
        projectId: 'project-1',
      },
      deletionGeneration: 1,
      sourceGeneration: 1,
    });
    expect(
      index.relationCandidates({
        statement: 'deleted source statement',
        type: 'UserPreference',
        scopeProjectId: 'project-1',
        scopeAgentRegistrationId: null,
        scopeMatch: 'EXACT',
        limit: 8,
      }),
    ).toHaveLength(0);

    // A rebuild re-asks the owner: the excluded projection reads as null and
    // is never resurrected.
    source.projections.delete('revision-1');
    index.rebuildIfFailed(Date.now());
    store.rebuild(source.listCurrentRevisionRefs(), Date.now());
    expect(await driveOnce()).toBe(1);
    expect(
      index.relationCandidates({
        statement: 'deleted source statement',
        type: 'UserPreference',
        scopeProjectId: 'project-1',
        scopeAgentRegistrationId: null,
        scopeMatch: 'EXACT',
        limit: 8,
      }),
    ).toHaveLength(0);
    expect(
      index.relationCandidates({
        statement: 'surviving statement',
        type: 'UserPreference',
        scopeProjectId: 'project-1',
        scopeAgentRegistrationId: null,
        scopeMatch: 'EXACT',
        limit: 8,
      }),
    ).toHaveLength(1);
  });

  it('recovers an expired claim lease on restart and still applies it exactly once', async () => {
    addProjection('revision-1', 'lease recovery marker');
    recordWork('revision-1');
    const claim = index.claimDue(Date.now(), 1)[0];
    expect(claim).toBeDefined();
    // Crash before execute: nothing is applied and the row keeps its lease.
    expect(index.claimDue(Date.now(), 1)).toHaveLength(0);
    // Restart recovery recycles only the expired lease (the clock reads ahead
    // to the recovery moment).
    const recoveryNow = Date.now() + 60_000;
    expect(index.recoverExpiredClaims(recoveryNow)).toBe(1);
    const recovered = index.claimDue(recoveryNow, 1)[0];
    expect(recovered).toBeDefined();
    await index.executeClaim(recovered as NonNullable<typeof recovered>, new AbortController().signal);
    expect(index.projectionStatus()).toMatchObject({
      pendingReceipts: 0,
      appliedReceiptSeq: 1,
    });
    expect(
      index.relationCandidates({
        statement: 'lease recovery marker',
        type: 'UserPreference',
        scopeProjectId: 'project-1',
        scopeAgentRegistrationId: null,
        scopeMatch: 'EXACT',
        limit: 8,
      }),
    ).toHaveLength(1);
  });
});
