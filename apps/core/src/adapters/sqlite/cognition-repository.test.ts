import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openDatabase, type SqliteDatabase } from './database.js';
import { runMigrations } from './migrations.js';
import { SqliteCognitionRepository } from './cognition-repository.js';
import { SqliteUserControlRepository } from './user-control-repository.js';
import { defaultMigrationsDir } from '../../composition/paths.js';
import { UserControl } from '../../modules/user-control/user-control.js';
import { CognitionStateCorrupt } from '../../modules/cognition/cognition-contract.js';

/**
 * F1-05: the cg_* SQLite adapter — claim CAS, lease recovery, state-machine
 * boundary and the command final-result projection. It only touches cg_*.
 */
describe('SqliteCognitionRepository', () => {
  let dir: string;
  let db: SqliteDatabase;
  let repository: SqliteCognitionRepository;
  let projectId: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'sapilume-cg-repository-'));
    db = openDatabase(join(dir, 'test.db'), 5000);
    runMigrations(db, defaultMigrationsDir);
    repository = new SqliteCognitionRepository(db);
    projectId = new UserControl(new SqliteUserControlRepository(db)).createProject('Alpha').projectId;
  });

  afterEach(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  function seedCommand(operationId = 'operation-1', key = 'caller-key-1'): void {
    repository.transact(() => {
      repository.insertTrigger({
        triggerId: `trigger-${operationId}`,
        kind: 'EXPLICIT_COMMAND',
        sourceRevisionId: null,
        observedDeletionGeneration: 0,
        processorVersion: 'f1-explicit-cognition-v1',
        priority: 100,
        createdAtMs: 1,
      });
      repository.insertOperation({
        operationId,
        triggerId: `trigger-${operationId}`,
        state: 'received',
        inputDigest: 'sha256:test',
        permissionSnapshot: null,
        interpretationRounds: 0,
        retryCount: 0,
        nextRunAtMs: 1,
        waitingDeadlineMs: null,
        lastErrorCode: null,
        claimToken: null,
        claimedAtMs: null,
        leaseUntilMs: null,
        resultRevisionId: null,
        failureCode: null,
        createdAtMs: 1,
        updatedAtMs: 1,
        terminalAtMs: null,
      });
      repository.insertExplicitCommand({
        commandId: `command-${operationId}`,
        operationId,
        channel: 'MCP',
        kind: 'REMEMBER',
        commandText: 'remember this',
        projectId,
        callerIdempotencyKey: key,
        agentRegistrationId: 'registration-1',
        targetHint: { kind: 'EXACT_QUOTE', quote: 'marker' },
        finalResult: null,
        finalCognitionId: null,
        finalDetailCode: null,
        notificationDeliveredAtMs: null,
        createdAtMs: 1,
        finalizedAtMs: null,
      });
    });
  }

  it('round-trips the trigger/operation/command join and the idempotency lookup', () => {
    seedCommand();
    const operation = repository.getOperation('operation-1');
    expect(operation).toMatchObject({
      operationId: 'operation-1',
      state: 'received',
      triggerKind: 'EXPLICIT_COMMAND',
      priority: 100,
      targetSpanRefs: [],
    });
    expect(
      repository.findCommandByIdempotency('MCP', 'caller-key-1'),
    ).toMatchObject({ commandId: 'command-operation-1', operationId: 'operation-1' });
    expect(repository.findCommandByIdempotency('MCP', 'other-key')).toBeNull();
    expect(repository.findCommandByIdempotency('BROWSER', 'caller-key-1')).toBeNull();
    expect(repository.findCommandByOperationId('operation-1')).toMatchObject({
      commandId: 'command-operation-1',
    });
  });

  it('claims due rows atomically and never hands the same row out twice', () => {
    seedCommand('operation-1', 'key-1');
    seedCommand('operation-2', 'key-2');
    const first = repository.claimDue(Date.now(), 2, 30_000);
    expect(first.map((claim) => claim.operationId).sort()).toEqual(['operation-1', 'operation-2']);
    expect(repository.claimDue(Date.now(), 2, 30_000)).toEqual([]);
    const stored = repository.getOperation('operation-1');
    expect(stored?.claimToken).toBe(first[0]?.claimToken ?? first[1]?.claimToken);
  });

  it('claims one specific row only while it is claimable', () => {
    seedCommand();
    const claim = repository.claimSpecific('operation-1', 30_000);
    expect(claim?.operationId).toBe('operation-1');
    expect(repository.claimSpecific('operation-1', 30_000)).toBeNull();
    expect(repository.claimSpecific('absent', 30_000)).toBeNull();
  });

  it('renews a lease only for the exact claim token', () => {
    seedCommand();
    const claim = repository.claimSpecific('operation-1', 30_000);
    expect(claim).not.toBeNull();
    expect(repository.renewClaim('operation-1', 'wrong-token', 999)).toBe(false);
    expect(repository.renewClaim('operation-1', claim?.claimToken ?? '', 999)).toBe(true);
    expect(repository.getOperation('operation-1')?.leaseUntilMs).toBe(999);
  });

  it('recovers expired leases: interpreting becomes retry_pending, applying stays committable', () => {
    seedCommand('operation-interpret', 'key-i');
    seedCommand('operation-apply', 'key-a');
    const [claimI] = [repository.claimSpecific('operation-interpret', 30_000)];
    const [claimA] = [repository.claimSpecific('operation-apply', 30_000)];
    expect(claimI).not.toBeNull();
    expect(claimA).not.toBeNull();
    repository.transitionOperation(
      'operation-interpret',
      claimI?.claimToken ?? '',
      { state: 'interpreting', interpretationRounds: 1 },
    );
    repository.transitionOperation('operation-apply', claimA?.claimToken ?? '', {
      state: 'applying',
    });
    db.run('UPDATE cg_operations SET lease_until_ms = 1');

    const recovered = repository.recoverExpiredClaims(Date.now(), 'COGNITION_OPERATION_LEASE_EXPIRED');

    expect(recovered).toBe(2);
    expect(repository.getOperation('operation-interpret')).toMatchObject({
      state: 'retry_pending',
      claimToken: null,
      lastErrorCode: 'COGNITION_OPERATION_LEASE_EXPIRED',
    });
    const applying = repository.getOperation('operation-apply');
    expect(applying).toMatchObject({ state: 'applying', claimToken: null });
    // An applying operation is immediately re-claimable for its commit redrive.
    expect(repository.claimSpecific('operation-apply', 30_000)).not.toBeNull();
  });

  it('CASes state transitions on the held claim token', () => {
    seedCommand();
    const claim = repository.claimSpecific('operation-1', 30_000);
    expect(
      repository.transitionOperation('operation-1', 'wrong-token', { state: 'target_resolved' }),
    ).toBe(false);
    expect(
      repository.transitionOperation('operation-1', claim?.claimToken ?? '', {
        state: 'target_resolved',
      }),
    ).toBe(true);
    expect(repository.getOperation('operation-1')).toMatchObject({
      state: 'target_resolved',
      claimToken: claim?.claimToken,
    });
    // Releasing the claim clears the lease fields.
    expect(
      repository.transitionOperation('operation-1', claim?.claimToken ?? '', {
        state: 'retry_pending',
        nextRunAtMs: 10,
        releaseClaim: true,
      }),
    ).toBe(true);
    expect(repository.getOperation('operation-1')).toMatchObject({
      state: 'retry_pending',
      claimToken: null,
      leaseUntilMs: null,
    });
  });

  it('finalizes the command result once and delivers its notification once', () => {
    seedCommand();
    expect(
      repository.finalizeCommand('command-operation-1', {
        finalResult: 'SAVED',
        finalCognitionId: 'cognition-1',
        finalDetailCode: null,
        finalizedAtMs: 10,
      }),
    ).toBe(true);
    // A later final answer never overwrites the first.
    expect(
      repository.finalizeCommand('command-operation-1', {
        finalResult: 'FAILED',
        finalCognitionId: null,
        finalDetailCode: 'X',
        finalizedAtMs: 11,
      }),
    ).toBe(false);
    expect(repository.findCommandByOperationId('operation-1')).toMatchObject({
      finalResult: 'SAVED',
    });
    expect(repository.markCommandNotificationDelivered('command-operation-1', 12)).toBe(true);
    expect(repository.markCommandNotificationDelivered('command-operation-1', 13)).toBe(false);
  });

  it('persists the resolved target span refs on the trigger', () => {
    seedCommand();
    repository.updateTriggerTargetRefs(
      'trigger-operation-1',
      'revision-1',
      [{ evidenceSpanId: 'span-1', sourceRevisionId: 'revision-1', sourceId: 'source-1' }],
      null,
      2,
    );
    const operation = repository.getOperation('operation-1');
    expect(operation).toMatchObject({
      sourceRevisionId: 'revision-1',
      observedDeletionGeneration: 2,
    });
    expect(operation?.targetSpanRefs).toEqual([
      { evidenceSpanId: 'span-1', sourceRevisionId: 'revision-1', sourceId: 'source-1' },
    ]);
  });

  it('discards non-terminal operations of a deleted source and leaves terminal rows alone', () => {
    seedCommand('operation-live', 'key-live');
    seedCommand('operation-done', 'key-done');
    repository.updateTriggerTargetRefs(
      'trigger-operation-live',
      'revision-1',
      [{ evidenceSpanId: 'span-1', sourceRevisionId: 'revision-1', sourceId: 'source-1' }],
      null,
      0,
    );
    const claim = repository.claimSpecific('operation-done', 30_000);
    repository.transitionOperation('operation-done', claim?.claimToken ?? '', {
      state: 'failed',
      failureCode: 'MODEL_OUTPUT_INVALID',
      terminalAtMs: 5,
      releaseClaim: true,
    });
    repository.updateTriggerTargetRefs(
      'trigger-operation-done',
      'revision-1',
      [{ evidenceSpanId: 'span-1', sourceRevisionId: 'revision-1', sourceId: 'source-1' }],
      null,
      0,
    );

    const nonTerminal = repository.listNonTerminalOperationTargets();
    expect(nonTerminal.map((entry) => entry.operationId)).toEqual(['operation-live']);
    expect(nonTerminal[0]?.targetSpanRefs[0]?.sourceId).toBe('source-1');

    expect(repository.discardOperationForDeletedSource('operation-live', 20)).toBe(true);
    expect(repository.discardOperationForDeletedSource('operation-done', 20)).toBe(false);
    expect(repository.getOperation('operation-live')).toMatchObject({
      state: 'discarded_deleted_generation',
      claimToken: null,
      terminalAtMs: 20,
    });
    expect(repository.finalizeCommandForOperation('operation-live', {
      finalResult: 'REFUSED',
      finalCognitionId: null,
      finalDetailCode: 'DISCARDED_DELETED_GENERATION',
      finalizedAtMs: 20,
    })).toBe(true);
    expect(repository.getOperation('operation-done')).toMatchObject({ state: 'failed' });
  });

  it('rejects malformed temporal truth at every Cognition persistence entry point', () => {
    seedCommand();
    const malformed = {
      kind: 'EFFECTIVE_FROM',
      effectiveFromMs: 1.5,
    } as never;

    expect(() =>
      repository.insertInterpretation({
        interpretationId: 'interpretation-invalid-time',
        operationId: 'operation-1',
        modelCallId: 'model-call-1',
        roundNo: 1,
        statement: 'Invalid temporal truth.',
        proposedType: 'UserPreference',
        proposedScope: 'PROJECT',
        proposedAllowedInfluence: ['RETRIEVAL'],
        persistence: 'DURABLE',
        temporalValidity: malformed,
        uncertainty: 'LOW',
        targetSpanIds: ['span-1'],
        sourceRevisionIds: ['source-revision-1'],
        relationKind: null,
        relationRevisionId: null,
        createdAtMs: 2,
      }),
    ).toThrow(CognitionStateCorrupt);
    expect(() =>
      repository.insertProposal({
        proposalId: 'proposal-invalid-time',
        proposalIdentity: 'sha256:proposal-invalid-time',
        operationId: 'operation-1',
        canonicalStatement: 'Invalid temporal truth.',
        statementDigest: 'sha256:statement-invalid-time',
        type: 'UserPreference',
        effectiveScope: 'PROJECT',
        scopeProjectId: projectId,
        scopeAgentRegistrationId: null,
        effectiveAllowedInfluence: ['RETRIEVAL'],
        temporalValidity: malformed,
        disposition: 'DEFERRED',
        cognitionId: null,
        createdAtMs: 2,
      }),
    ).toThrow(CognitionStateCorrupt);
    expect(() =>
      repository.insertCognitionWithFirstRevision({
        cognitionId: 'cognition-invalid-time',
        revisionId: 'revision-invalid-time',
        statement: 'Invalid temporal truth.',
        type: 'UserPreference',
        effectiveScope: 'PROJECT',
        scopeProjectId: projectId,
        scopeAgentRegistrationId: null,
        allowedInfluence: ['RETRIEVAL'],
        temporalValidity: malformed,
        uncertainty: 'LOW',
        assertion: 'USER_CONFIRMED',
        createdByOperationId: 'operation-1',
        basisSpanRefs: [],
        createdAtMs: 2,
      }),
    ).toThrow(CognitionStateCorrupt);
    expect(() =>
      repository.insertRevisionSuccessor({
        revisionId: 'revision-successor-invalid-time',
        cognitionId: 'cognition-missing',
        revisionNo: 2,
        statement: 'Invalid temporal truth.',
        type: 'UserPreference',
        effectiveScope: 'PROJECT',
        scopeProjectId: projectId,
        scopeAgentRegistrationId: null,
        allowedInfluence: ['RETRIEVAL'],
        temporalValidity: malformed,
        uncertainty: 'LOW',
        assertion: 'USER_CONFIRMED',
        createdByOperationId: 'operation-1',
        parentRevisionId: 'revision-missing',
        basisSpanRefs: [],
        createdAtMs: 2,
      }),
    ).toThrow(CognitionStateCorrupt);
    expect(
      db.get<{ n: number }>(
        `SELECT
           (SELECT COUNT(*) FROM cg_interpretations) +
           (SELECT COUNT(*) FROM cg_proposals) +
           (SELECT COUNT(*) FROM cg_cognitions) +
           (SELECT COUNT(*) FROM cg_revisions) AS n`,
      ),
    ).toEqual({ n: 0 });
  });

  it('round-trips relation claims, semantic relations and the current-head read (F1-07)', () => {
    seedCommand();
    repository.transact(() => {
      repository.insertCognitionWithFirstRevision({
        cognitionId: 'cognition-1',
        revisionId: 'revision-1',
        statement: 'The orchard has three trees.',
        type: 'UserPreference',
        effectiveScope: 'PROJECT',
        scopeProjectId: projectId,
        scopeAgentRegistrationId: null,
        allowedInfluence: ['RETRIEVAL'],
        temporalValidity: { kind: 'STANDING' },
        uncertainty: 'LOW',
        assertion: 'USER_CONFIRMED',
        createdByOperationId: 'operation-1',
        basisSpanRefs: [
          {
            evidenceSpanId: 'span-1',
            sourceRevisionId: 'source-revision-1',
            sourceId: 'source-1',
            ordinal: 0,
          },
        ],
        createdAtMs: 1,
      });
      repository.insertCognitionWithFirstRevision({
        cognitionId: 'cognition-2',
        revisionId: 'revision-2',
        statement: 'The orchard has three trees for this agent.',
        type: 'UserPreference',
        effectiveScope: 'PROJECT_AGENT',
        scopeProjectId: projectId,
        scopeAgentRegistrationId: 'registration-1',
        allowedInfluence: ['RETRIEVAL'],
        temporalValidity: { kind: 'STANDING' },
        uncertainty: 'LOW',
        assertion: 'USER_CONFIRMED',
        createdByOperationId: 'operation-1',
        basisSpanRefs: [
          {
            evidenceSpanId: 'span-2',
            sourceRevisionId: 'source-revision-2',
            sourceId: 'source-2',
            ordinal: 0,
          },
        ],
        createdAtMs: 2,
      });
      repository.insertSemanticRelation({
        relationId: 'relation-1',
        revisionId: 'revision-2',
        relatedRevisionId: 'revision-1',
        relation: 'NARROWS',
        createdByOperationId: 'operation-1',
        createdAtMs: 2,
      });
      repository.insertInterpretation({
        interpretationId: 'interpretation-1',
        operationId: 'operation-1',
        modelCallId: 'call-1',
        roundNo: 1,
        statement: 'The orchard has three trees for this agent.',
        proposedType: 'UserPreference',
        proposedScope: 'PROJECT_AGENT',
        proposedAllowedInfluence: ['RETRIEVAL'],
        persistence: 'DURABLE',
        temporalValidity: { kind: 'STANDING' },
        uncertainty: 'LOW',
        targetSpanIds: ['span-2'],
        sourceRevisionIds: ['source-revision-2'],
        relationKind: 'NARROWS',
        relationRevisionId: 'revision-1',
        createdAtMs: 2,
      });
    });

    // The relation claim round-trips as an all-or-nothing pair.
    const interpretations = repository.listInterpretations('operation-1');
    expect(interpretations).toHaveLength(1);
    expect(interpretations[0]).toMatchObject({
      relationKind: 'NARROWS',
      relationRevisionId: 'revision-1',
    });
    // The relation row links the two revisions; the head read follows the CAS.
    expect(
      db.get<{ relation: string }>(
        `SELECT relation FROM cg_semantic_relations
         WHERE revision_id = 'revision-2' AND related_revision_id = 'revision-1'`,
      )?.relation,
    ).toBe('NARROWS');
    expect(repository.getCurrentHead('cognition-1')?.revisionId).toBe('revision-1');
    repository.insertRevisionSuccessor({
      revisionId: 'revision-3',
      cognitionId: 'cognition-1',
      revisionNo: 2,
      statement: 'The orchard has three trees.',
      type: 'UserPreference',
      effectiveScope: 'PROJECT',
      scopeProjectId: projectId,
      scopeAgentRegistrationId: null,
      allowedInfluence: ['RETRIEVAL'],
      temporalValidity: { kind: 'STANDING' },
      uncertainty: 'LOW',
      assertion: 'USER_CONFIRMED',
      createdByOperationId: 'operation-1',
      parentRevisionId: 'revision-1',
      basisSpanRefs: [
        {
          evidenceSpanId: 'span-1',
          sourceRevisionId: 'source-revision-1',
          sourceId: 'source-1',
          ordinal: 0,
        },
      ],
      createdAtMs: 3,
    });
    expect(repository.compareAndSwapHead('cognition-1', 'revision-1', 'revision-3')).toBe(true);
    expect(repository.getCurrentHead('cognition-1')).toMatchObject({
      revisionId: 'revision-3',
      revisionNo: 2,
      isCurrentHead: true,
    });
    expect(repository.getCurrentHead('cognition-unknown')).toBeNull();
  });
});
