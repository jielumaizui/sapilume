import { afterEach, describe, expect, it, vi } from 'vitest';
import { COGNITION_TERMINAL_STATES, CognitionOperationStateSchema, type CognitionOperationState } from '../../modules/cognition/cognition-contract.js';
import { createGlobalCognitionTestHarness } from '../../test-support/global-cognition-test-support.js';
import type { SqliteCognitionRepository } from './cognition-repository.js';

const harness = createGlobalCognitionTestHarness();
afterEach(harness.cleanup);

function insertOperation(
  repository: SqliteCognitionRepository,
  operationId: string,
  state: CognitionOperationState,
  dueAtMs: number | null,
  createdAtMs: number,
  claimed = false,
  triggerId = 'trigger-1',
): void {
  repository.insertOperation({
    operationId,
    triggerId,
    operationKind: 'INTERPRETATION',
    state,
    inputDigest: operationId,
    permissionSnapshot: null,
    interpretationRounds: 0,
    retryCount: 0,
    nextRunAtMs: dueAtMs,
    waitingDeadlineMs: null,
    lastErrorCode: null,
    claimToken: claimed ? `held-${operationId}` : null,
    claimedAtMs: claimed ? createdAtMs : null,
    leaseUntilMs: claimed ? 10_000 : null,
    resultRevisionId: null,
    failureCode: null,
    createdAtMs,
    updatedAtMs: createdAtMs,
    terminalAtMs: COGNITION_TERMINAL_STATES.some((terminal) => terminal === state) ? createdAtMs : null,
  });
}

describe('Cognition operation claims', () => {
  it('preserves due-state eligibility and never reclaims a held operation', () => {
    const { database, repository } = harness.setup();
    const claimable = new Set<CognitionOperationState>(['received', 'waiting_for_evidence', 'retry_pending', 'target_resolved', 'applying']);
    const cases = [
      { name: 'past', due: 999, created: 1, claimed: false, dueNow: true },
      { name: 'boundary', due: 1_000, created: 2, claimed: false, dueNow: true },
      { name: 'created-fallback', due: null, created: 3, claimed: false, dueNow: true },
      { name: 'future', due: 1_001, created: 4, claimed: false, dueNow: false },
      { name: 'future-fallback', due: null, created: 1_001, claimed: false, dueNow: false },
      { name: 'held', due: 1, created: 5, claimed: true, dueNow: true },
    ];
    const expected: string[] = [];
    database.transaction(() => {
      for (const state of CognitionOperationStateSchema.options) {
        for (const input of cases) {
          const id = `${state}-${input.name}`;
          insertOperation(repository, id, state, input.due, input.created, input.claimed);
          if (claimable.has(state) && input.dueNow && !input.claimed) expected.push(id);
        }
      }
    });

    const claims = repository.claimDue(1_000, 100, 2_000);
    expect(claims.map((claim) => claim.operationId).sort()).toEqual(expected.sort());
    expect(new Set(claims.map((claim) => claim.claimToken)).size).toBe(expected.length);
    for (const claim of claims) {
      expect(claim.leaseUntilMs - claim.claimedAtMs).toBe(2_000);
      expect(repository.getOperation(claim.operationId)).toMatchObject({
        claimToken: claim.claimToken,
        claimedAtMs: claim.claimedAtMs,
        leaseUntilMs: claim.leaseUntilMs,
      });
    }
    expect(repository.claimDue(1_000, 100, 2_000)).toEqual([]);
  });

  it('claims by trigger priority then creation time while preserving the limit', () => {
    const { database, repository } = harness.setup();
    repository.insertTrigger({
      triggerId: 'high-priority',
      kind: 'EXPLICIT_COMMAND',
      sourceRevisionId: null,
      observedDeletionGeneration: 0,
      processorVersion: 'claim-order-test',
      priority: 100,
      createdAtMs: 1,
      requestIdFingerprint: null,
      subjectKey: null,
    });
    database.transaction(() => {
      insertOperation(repository, 'low-priority-oldest', 'received', null, 1);
      insertOperation(repository, 'high-priority-newer', 'applying', null, 30, false, 'high-priority');
      insertOperation(repository, 'high-priority-older', 'target_resolved', null, 20, false, 'high-priority');
      insertOperation(repository, 'high-priority-future', 'retry_pending', 1_001, 10, false, 'high-priority');
    });
    expect(repository.claimDue(1_000, 0, 2_000)).toEqual([]);
    expect(repository.claimDue(1_000, 2, 2_000).map((claim) => claim.operationId)).toEqual(['high-priority-older', 'high-priority-newer']);
    expect(repository.claimDue(1_000, 2, 2_000).map((claim) => claim.operationId)).toEqual(['low-priority-oldest']);
    expect(repository.claimDue(1_001, 2, 2_000).map((claim) => claim.operationId)).toEqual(['high-priority-future']);
  });

  it('uses the existing partial index instead of scanning operation history', () => {
    const { database, repository } = harness.setup();
    const read = vi.spyOn(database, 'all');
    expect(repository.claimDue(1_000, 1, 2_000)).toEqual([]);
    const [sql, ...parameters] = read.mock.calls[0]!;
    read.mockRestore();
    const plan = database.all<{ detail: string }>(`EXPLAIN QUERY PLAN ${sql}`, ...parameters).map((row) => row.detail);
    expect(plan.some((detail) => detail.includes('SEARCH operation USING INDEX cg_operations_diagnostics_summary'))).toBe(true);
    expect(plan.some((detail) => detail.startsWith('SCAN operation'))).toBe(false);
  });
});
