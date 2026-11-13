import { afterEach, describe, expect, it, vi } from 'vitest';
import { createSourceEvidencePersistenceComposition } from '../../composition/source-evidence-persistence-composition.js';
import { CognitionContextReadFacade } from '../../modules/cognition/cognition-context-read-facade.js';
import { distillationSubjectKey } from '../../modules/cognition/cognition-contract.js';
import { CognitionRelationTypeSchema, TYPE_ALLOWED_INFLUENCE } from '../../modules/cognition/cognition-domain-contract.js';
import { CognitionClaimLost } from '../../modules/cognition/cognition-orchestration-internals.js';
import { CognitionRelationPolicy } from '../../modules/cognition/cognition-relation-policy.js';
import { CognitionSourceProvenancePolicy } from '../../modules/cognition/cognition-source-provenance-policy.js';
import { ContextEvidencePackager } from '../../modules/context/context-evidence-packager.js';
import { SourceEvidence } from '../../modules/source-evidence/source-evidence.js';
import { ReadModelStore } from '../../support/read-models/read-model-store.js';
import { createFixtureBoundedDriver } from '../../test-support/fixture-bounded-driver.js';
import {
  type AdmittedInterpretation,
  broadApplicability,
  COGNITION_TYPES,
  CognitionAdmissionPolicy,
  type CognitionDependencies,
  type CognitionOrchestrationOwnerPort,
  CognitionStateCorrupt,
  createGlobalCognitionTestHarness,
  createHash,
  digestOfStatement,
  insertFinalRevision,
} from '../../test-support/global-cognition-test-support.js';

const harness = createGlobalCognitionTestHarness();
const { setup } = harness;
afterEach(harness.cleanup);

const BASIS_REFERENCE_BOUNDARY = 101;
const BASIS_REFERENCE_ASSERTION_POINTS = new Set([99, 100, BASIS_REFERENCE_BOUNDARY]);
// This is a hang watchdog, not a performance budget. The test deliberately
// commits through file-backed WAL/FULL SQLite once per reference; scale only
// the Windows fence with that frozen I/O denominator and retain the Vitest
// default everywhere else.
const BASIS_REFERENCE_TEST_OPTIONS = process.platform === 'win32' ? { timeout: BASIS_REFERENCE_BOUNDARY * 150 } : {};

describe('global Cognition owner', () => {
  it('reads the frozen operation digest without loading mutable execution payloads', () => {
    const { database, repository } = setup();
    const operation = repository.getOperation('operation-1')!;
    expect(repository.getOperationInputDigest('unknown')).toBeNull();
    expect(repository.getOperationInputDigest(operation.operationId)).toBe(operation.inputDigest);
    database.run("UPDATE cg_operations SET input_digest = 'changed-digest' WHERE operation_id = ?", operation.operationId);
    expect(repository.getOperationInputDigest(operation.operationId)).toBe('changed-digest');
    const read = vi.spyOn(database, 'get');
    for (const input_digest of [null, '', 123, Buffer.from('digest')]) {
      read.mockReturnValueOnce({ input_digest });
      expect(() => repository.getOperationInputDigest(operation.operationId)).toThrow(CognitionStateCorrupt);
    }
    read.mockRestore();
  });

  it('reads the complete current head at one SQLite cut and preserves its original validation', () => {
    const { database, repository } = setup();
    insertFinalRevision(repository, 'single-cut-cognition', 'single-cut-revision', 'WorldClaim');
    const expected = repository.getRevisionHead('single-cut-revision');
    expect(expected).not.toBeNull();
    const read = vi.spyOn(database, 'get');
    expect(repository.getCurrentHead('single-cut-cognition')).toEqual(expected);
    expect(read).toHaveBeenCalledTimes(1);
    read.mockRestore();
    expect(repository.getCurrentHead('missing')).toBeNull();
    database.run("UPDATE cg_revisions SET applicability_json = '{}' WHERE cognitive_revision_id = 'single-cut-revision'");
    expect(() => repository.getCurrentHead('single-cut-cognition')).toThrow(CognitionStateCorrupt);
  });

  it('reads the current operation state without decoding its model input and still rejects invalid states', () => {
    const { database, repository } = setup();
    const operation = repository.getOperation('operation-1')!;
    expect(repository.getOperationState('unknown')).toBeNull();
    expect(repository.getOperationState(operation.operationId)).toBe(operation.state);
    expect(repository.transitionOperation(operation.operationId, operation.claimToken!, { state: 'target_resolved' })).toBe(true);
    const read = vi.spyOn(database, 'get');
    expect(repository.getOperationState(operation.operationId)).toBe('target_resolved');
    expect(read.mock.calls).toEqual([['SELECT state FROM cg_operations WHERE operation_id = ?', operation.operationId]]);
    read.mockReturnValueOnce({ state: 'invalid-state' });
    expect(() => repository.getOperationState(operation.operationId)).toThrow(CognitionStateCorrupt);
    read.mockRestore();
  });

  it('keeps 99, 100 and 101 unique BASIS refs readable, reinforceable and packageable through the real owners', BASIS_REFERENCE_TEST_OPTIONS, () => {
    const { database, repository } = setup();
    const payload = Buffer.from(`test${'a'.repeat(BASIS_REFERENCE_BOUNDARY - 1)}`);
    database.run(
      `UPDATE se_content_objects SET sha256 = ?, byte_length = ?, payload = ? WHERE content_id = 'content-1'`,
      createHash('sha256').update(payload).digest('hex'),
      payload.byteLength,
      payload,
    );
    for (let index = 2; index <= BASIS_REFERENCE_BOUNDARY; index += 1) {
      database.run(
        `INSERT INTO se_evidence_spans (
           evidence_span_id, evidence_id, start_utf8_byte, end_utf8_byte,
           quote_sha256, created_at_ms
         ) VALUES (?, 'evidence-1', ?, ?, ?, 1)`,
        `span-${index}`,
        index + 2,
        index + 3,
        createHash('sha256').update('a').digest('hex'),
      );
    }
    const sourcePersistence = createSourceEvidencePersistenceComposition(database, new ReadModelStore(database), 'win32');
    const sourceEvidence = new SourceEvidence(sourcePersistence.repository, { deletionBarrierFor: () => null });
    let currentRevisionId: string | null = null;
    let cognitionId: string | null = null;
    const owner = {
      ensureSubject: () => {
        throw new Error('not used');
      },
      insertAutomaticOperation: () => {
        throw new Error('not used');
      },
      scheduleConsolidation: () => [],
      readLexicalProjection: () => null,
      renewClaim: () => false,
    } satisfies CognitionOrchestrationOwnerPort;
    const dependencies = {
      repository,
      sourceEvidence,
      dataLifecycle: { deletionBarrierFor: () => null },
      relationCandidates: {
        relationCandidates: () => (currentRevisionId === null || cognitionId === null ? [] : [{ revisionId: currentRevisionId, cognitionId }]),
      },
      lexicalReceipts: { recordProjectionWork: () => undefined, recordRetractionBatch: () => undefined },
    } as unknown as CognitionDependencies;
    const provenance = new CognitionSourceProvenancePolicy(dependencies);
    const relations = new CognitionRelationPolicy(dependencies, owner, provenance);
    const admission = new CognitionAdmissionPolicy(dependencies, owner, provenance);
    const reader = new CognitionContextReadFacade({ repository, sourceEvidence });
    const packager = new ContextEvidencePackager({ cognition: reader });
    const operation = repository.getOperation('operation-1')!;

    for (let index = 1; index <= BASIS_REFERENCE_BOUNDARY; index += 1) {
      const evidenceSpanId = index === 1 ? 'span-1' : `span-${index}`;
      const admitted: AdmittedInterpretation = {
        interpretation: {
          interpretationId: `reinforcement-${index}`,
          operationId: operation.operationId,
          modelCallId: `model-call-${index}`,
          roundNo: index,
          statement: 'One repeatedly reinforced fact.',
          proposedType: 'WorldClaim',
          applicability: broadApplicability,
          proposedAllowedInfluence: ['RETRIEVAL'],
          temporalValidity: { kind: 'STANDING' },
          uncertainty: 0.1,
          assertionStatus: 'AUTO_DERIVED',
          rationaleSummary: 'reinforcement boundary test',
          targetSpanIds: [evidenceSpanId],
          sourceRevisionIds: ['source-revision-1'],
          relationJudgments: [],
          createdAtMs: index + 2,
        },
        citedSpanIds: [evidenceSpanId],
        citedRevisionIds: ['source-revision-1'],
        influence: ['RETRIEVAL'],
      };
      repository.insertModelCall({
        modelCallId: admitted.interpretation.modelCallId,
        operationId: operation.operationId,
        roundNo: index,
        httpAttempts: 1,
        repairUsed: 0,
        latencyMs: 1,
        status: 'SUCCEEDED',
        errorCode: null,
        callKind: 'INTERPRETATION',
        modelProfileFingerprint: null,
        inputTokenCount: null,
        outputTokenCount: null,
        costMicrounits: null,
        windowContentResult: null,
        windowBoundaryReview: null,
        consolidationJudgment: null,
        createdAtMs: index + 2,
      });
      repository.insertInterpretation(admitted.interpretation);
      const decision = relations.decideProposalCommit(
        {
          operation,
          admitted,
          assertion: 'AUTO_DERIVED',
          refsById: new Map([[evidenceSpanId, { evidenceSpanId, sourceRevisionId: 'source-revision-1', sourceId: 'source-1' }]]),
        },
        { byIdentity: new Map(), byDigest: new Map() },
      );
      currentRevisionId = admission.applyProposalDecision(operation, decision, index + 2, { spent: 0, max: 1 });
      cognitionId = decision.cognitionId;

      if (BASIS_REFERENCE_ASSERTION_POINTS.has(index)) {
        expect(currentRevisionId).not.toBeNull();
        const current = reader.readCurrent([currentRevisionId!]);
        expect(current).toHaveLength(1);
        expect(current[0]).toMatchObject({ provenanceHealth: 'HEALTHY' });
        expect(current[0]!.evidenceRefs).toHaveLength(index);
        const packaged = packager.package([{ revisionId: currentRevisionId!, cognitionId }]);
        expect(packaged[0]!.evidenceSpans).toHaveLength(index);
        expect(packaged[0]!.evidenceContents).toHaveLength(index);
      }
    }
  });

  it('reclaims target-resolved work after lease expiry and rejects the old token', () => {
    const { repository } = setup();
    const first = repository.getOperation('operation-1')!;
    if (first.claimToken === null || first.leaseUntilMs === null) throw new Error('fixture operation must start claimed');
    expect(
      repository.transitionOperation(first.operationId, first.claimToken, {
        state: 'target_resolved',
        nextRunAtMs: null,
      }),
    ).toBe(true);

    expect(repository.recoverExpiredClaims(first.leaseUntilMs, 'COGNITION_OPERATION_LEASE_EXPIRED')).toBe(1);
    expect(repository.renewClaim(first.operationId, first.claimToken, first.leaseUntilMs + 1_000)).toBe(false);
    const reclaimed = repository.claimDue(first.leaseUntilMs, 1, 1_000)[0]!;
    expect(reclaimed.operationId).toBe(first.operationId);
    expect(reclaimed.claimToken).not.toBe(first.claimToken);
  });

  it('rolls back prior transaction writes when terminal CAS loses its claim and preserves the new claimant', () => {
    const { database, repository } = setup();
    const first = repository.getOperation('operation-1')!;
    if (first.claimToken === null || first.leaseUntilMs === null) throw new Error('fixture operation must start claimed');
    repository.transitionOperation(first.operationId, first.claimToken, { state: 'target_resolved', nextRunAtMs: null });
    expect(repository.recoverExpiredClaims(first.leaseUntilMs, 'COGNITION_OPERATION_LEASE_EXPIRED')).toBe(1);
    const second = repository.claimDue(first.leaseUntilMs, 1, 1_000)[0]!;
    const current = repository.getOperation(first.operationId)!;
    const admission = new CognitionAdmissionPolicy(
      { repository } as unknown as CognitionDependencies,
      {} as CognitionOrchestrationOwnerPort,
      {} as CognitionSourceProvenancePolicy,
    );
    const finalization = { state: 'failed', finalResult: 'FAILED', detailCode: 'TEST_TERMINAL_FAILURE' } as const;
    expect(() =>
      repository.transact(() => {
        database.run('UPDATE cg_operations SET last_error_code = ? WHERE operation_id = ?', 'SHOULD_ROLL_BACK', first.operationId);
        admission.transitionTerminalLocked(first, first.claimToken!, null, finalization);
      }),
    ).toThrow(CognitionClaimLost);
    expect(repository.getOperation(first.operationId)).toEqual(current);
    expect(admission.terminate(first, first.claimToken, finalization)).toBe(false);
    expect(repository.getOperation(first.operationId)).toEqual(current);
    expect(admission.terminate(current, second.claimToken, finalization)).toBe(true);
    expect(repository.getOperation(first.operationId)).toMatchObject({ state: 'failed', claimToken: null, failureCode: 'TEST_TERMINAL_FAILURE' });
  });

  it('admits only one non-terminal direct command per cognition target', () => {
    const { repository } = setup();
    insertFinalRevision(repository, 'target-cognition', 'target-r1', 'UserDirective');
    const command = (commandId: string, operationId: string) => ({
      commandId,
      operationId,
      channel: 'BROWSER' as const,
      kind: 'CORRECT' as const,
      commandText: 'correct this',
      useForEvolution: false,
      callerIdempotencyKey: commandId,
      agentRegistrationId: null,
      targetHint: {
        kind: 'COGNITION_ID' as const,
        cognitionId: 'target-cognition',
        expectedRevisionId: 'target-r1',
      },
      targetCognitionId: 'target-cognition',
      finalResult: null,
      finalCognitionId: null,
      finalDetailCode: null,
      notificationDeliveredAtMs: null,
      createdAtMs: 3,
      finalizedAtMs: null,
    });
    repository.insertExplicitCommand(command('command-1', 'operation-1'));
    expect(repository.findActiveCommandByTarget('target-cognition')?.commandId).toBe('command-1');
    repository.insertTrigger({
      triggerId: 'trigger-2',
      kind: 'EXPLICIT_COMMAND',
      sourceRevisionId: null,
      observedDeletionGeneration: 0,
      processorVersion: 'test',
      priority: 1,
      createdAtMs: 4,
      requestIdFingerprint: null,
      subjectKey: null,
    });
    repository.insertOperation({
      operationId: 'operation-2',
      operationKind: 'INTERPRETATION',
      triggerId: 'trigger-2',
      state: 'received',
      inputDigest: 'second',
      permissionSnapshot: null,
      interpretationRounds: 0,
      retryCount: 0,
      nextRunAtMs: 4,
      waitingDeadlineMs: null,
      lastErrorCode: null,
      claimToken: null,
      claimedAtMs: null,
      leaseUntilMs: null,
      resultRevisionId: null,
      failureCode: null,
      createdAtMs: 4,
      updatedAtMs: 4,
      terminalAtMs: null,
    });
    expect(() => repository.insertExplicitCommand(command('command-2', 'operation-2'))).toThrow(/UNIQUE constraint failed/u);
    expect(
      repository.finalizeCommand('command-1', {
        finalResult: 'NO_CHANGE',
        finalCognitionId: 'target-cognition',
        finalDetailCode: null,
        finalizedAtMs: 5,
      }),
    ).toBe(true);
    expect(() => repository.insertExplicitCommand(command('command-2', 'operation-2'))).not.toThrow();
  });

  it('advances the owner watermark once per committed head mutation', () => {
    const { repository } = setup();
    const invalidate = vi.fn();
    repository.attachWithdrawalInvalidation(invalidate);
    expect(repository.cognitionHeadIdentity()).toEqual({
      watermark: 0,
      currentHeadDigest: createHash('sha256').digest('hex'),
      activeHeadCount: 0,
    });
    insertFinalRevision(repository, 'watermark-cognition', 'watermark-r1', 'WorldClaim');
    expect(repository.cognitionHeadIdentity().watermark).toBe(1);
    const firstHead = repository.cognitionHeadIdentity();
    expect(firstHead).toMatchObject({ watermark: 1, activeHeadCount: 1 });
    expect(firstHead.currentHeadDigest).toMatch(/^[0-9a-f]{64}$/u);
    expect(firstHead.currentHeadDigest).not.toBe(createHash('sha256').digest('hex'));

    repository.insertRevisionSuccessor({
      revisionId: 'watermark-r2',
      cognitionId: 'watermark-cognition',
      revisionNo: 2,
      statement: 'revised statement',
      type: 'WorldClaim',
      applicability: broadApplicability,
      allowedInfluence: ['RETRIEVAL'],
      temporalValidity: { kind: 'STANDING' },
      uncertainty: 0.1,
      assertion: 'AUTO_DERIVED',
      createdByOperationId: 'operation-1',
      parentRevisionId: 'watermark-r1',
      parentRelation: 'REVISES',
      revisionLifecycle: 'ACTIVE',
      basisSpanRefs: [
        {
          evidenceSpanId: 'span-1',
          sourceRevisionId: 'source-revision-1',
          ordinal: 0,
        },
      ],
      createdAtMs: 3,
    });
    expect(repository.cognitionHeadIdentity().watermark).toBe(1);
    expect(repository.compareAndSwapHead('watermark-cognition', 'not-the-current-head', 'watermark-r2')).toBe(false);
    expect(invalidate).not.toHaveBeenCalled();
    expect(repository.cognitionHeadIdentity()).toEqual(firstHead);
    expect(repository.compareAndSwapHead('watermark-cognition', 'watermark-r1', 'watermark-r2')).toBe(true);
    expect(invalidate).not.toHaveBeenCalled();
    const secondHead = repository.cognitionHeadIdentity();
    expect(secondHead).toMatchObject({ watermark: 2, activeHeadCount: 1 });
    expect(secondHead.currentHeadDigest).not.toBe(firstHead.currentHeadDigest);
  });

  it('rolls back every merge write when one secondary parent is no longer current', () => {
    const { database, repository } = setup();
    insertFinalRevision(repository, 'merge-a', 'merge-a-r1', 'WorldClaim');
    insertFinalRevision(repository, 'merge-b', 'merge-b-r1', 'WorldClaim');
    repository.insertRevisionSuccessor({
      revisionId: 'merge-b-r2',
      cognitionId: 'merge-b',
      revisionNo: 2,
      statement: 'moved claim',
      type: 'WorldClaim',
      applicability: broadApplicability,
      allowedInfluence: ['RETRIEVAL'],
      temporalValidity: { kind: 'STANDING' },
      uncertainty: 0.1,
      assertion: 'AUTO_DERIVED',
      createdByOperationId: 'operation-1',
      parentRevisionId: 'merge-b-r1',
      parentRelation: 'REVISES',
      revisionLifecycle: 'ACTIVE',
      basisSpanRefs: [{ evidenceSpanId: 'span-1', sourceRevisionId: 'source-revision-1', ordinal: 0 }],
      createdAtMs: 3,
    });
    expect(repository.compareAndSwapHead('merge-b', 'merge-b-r1', 'merge-b-r2')).toBe(true);
    expect(() =>
      repository.transact(() =>
        repository.commitMultiHeadMerge({
          revisionId: 'merge-result',
          cognitionId: 'merge-a',
          revisionNo: 2,
          statement: 'merged claim',
          type: 'WorldClaim',
          applicability: broadApplicability,
          allowedInfluence: ['RETRIEVAL'],
          temporalValidity: { kind: 'STANDING' },
          uncertainty: 0.1,
          assertion: 'AUTO_DERIVED',
          createdByOperationId: 'operation-1',
          parents: [
            { cognitionId: 'merge-a', revisionId: 'merge-a-r1' },
            { cognitionId: 'merge-b', revisionId: 'merge-b-r1' },
          ],
          basisSpanRefs: [{ evidenceSpanId: 'span-1', sourceRevisionId: 'source-revision-1', ordinal: 0 }],
          createdAtMs: 4,
        }),
      ),
    ).toThrow();
    expect(database.get(`SELECT COUNT(*) AS count FROM cg_revisions WHERE cognitive_revision_id='merge-result'`)).toEqual({ count: 0 });
    expect(
      database.all(
        `SELECT cognition_id AS id,lifecycle_state AS lifecycle,current_revision_id AS revision
       FROM cg_cognitions WHERE cognition_id LIKE 'merge-%' ORDER BY cognition_id`,
      ),
    ).toEqual([
      { id: 'merge-a', lifecycle: 'ACTIVE', revision: 'merge-a-r1' },
      { id: 'merge-b', lifecycle: 'ACTIVE', revision: 'merge-b-r2' },
    ]);
  });

  it('persists an explicit resolved target with an empty context window', () => {
    const { database, repository } = setup();
    database.run(
      `UPDATE cg_triggers SET source_id = NULL, source_revision_id = NULL
       WHERE trigger_id = 'trigger-1'`,
    );
    repository.updateTriggerTargetRefs(
      'trigger-1',
      'source-revision-1',
      [
        {
          evidenceSpanId: 'span-1',
          sourceRevisionId: 'source-revision-1',
          sourceId: 'source-1',
        },
      ],
      [],
      0,
    );

    expect(
      database.get(
        `SELECT source_id AS sourceId, target_span_refs_json AS targetRefs,
              context_span_refs_json AS contextRefs
       FROM cg_triggers WHERE trigger_id = 'trigger-1'`,
      ),
    ).toEqual({
      sourceId: 'source-1',
      targetRefs: JSON.stringify([
        {
          evidenceSpanId: 'span-1',
          sourceRevisionId: 'source-revision-1',
          sourceId: 'source-1',
        },
      ]),
      contextRefs: '[]',
    });
  });

  it('records the actual explicit handling outcome without advancing automatic coverage', () => {
    const { database, repository } = setup();
    const subject = { kind: 'FILE_DISTILLATION' as const, sourceRevisionId: 'source-revision-1' };
    const owner = {
      ensureSubject: () =>
        repository.ensureDistillationState({
          subjectKey: distillationSubjectKey(subject),
          subjectKind: subject.kind,
          agentRegistrationId: null,
          connectorInstallationId: null,
          nativeSessionId: null,
          sourceRevisionId: subject.sourceRevisionId,
          processorVersion: 'p2-test',
          nowMs: 2,
        }),
      insertAutomaticOperation: () => {
        throw new Error('not used');
      },
      scheduleConsolidation: () => [],
      readLexicalProjection: () => null,
      renewClaim: () => false,
    } satisfies CognitionOrchestrationOwnerPort;
    const policy = new CognitionAdmissionPolicy(
      {
        repository,
        sourceEvidence: {
          distillationSubjectForRevision: () => ({ sourceKind: 'FILE', acceptanceSeq: 1 }),
        },
      } as unknown as CognitionDependencies,
      owner,
      {} as CognitionSourceProvenancePolicy,
    );
    policy.recordExplicitSegments([{ evidenceSpanId: 'span-1', sourceRevisionId: 'source-revision-1', sourceId: 'source-1' }], 'operation-1', 3, {
      kind: 'EXPLICIT_HANDLED',
      committedCognitionIds: ['cognition-1'],
      reinforcedCognitionIds: [],
      reviewCandidateCount: 2,
    });

    expect(
      database.get(
        `SELECT contract_version AS contractVersion, channel,
              json_extract(window_result_json, '$.kind') AS resultKind,
              json_extract(window_result_json, '$.committedCognitionIds[0]') AS cognitionId,
              json_extract(window_result_json, '$.reviewCandidateCount') AS reviewCount
       FROM cg_coverage_segments`,
      ),
    ).toEqual({
      contractVersion: 'P2_EXPLICIT_V1',
      channel: 'EXPLICIT',
      resultKind: 'EXPLICIT_HANDLED',
      cognitionId: 'cognition-1',
      reviewCount: 2,
    });
    expect(repository.getDistillationState(distillationSubjectKey(subject))).toMatchObject({
      contiguousCoveredThroughSeq: 0,
    });
  });

  it('rejects a multi-head SAME set outside the consolidation operation kind', () => {
    const policy = new CognitionAdmissionPolicy({} as CognitionDependencies, {} as CognitionOrchestrationOwnerPort, {} as CognitionSourceProvenancePolicy);
    expect(() =>
      policy.validateModelBatch(
        {
          interpretations: [
            {
              statement: 'one claim',
              type: 'WorldClaim',
              targetSpanIds: ['span-1'],
              sourceRevisionIds: ['source-revision-1'],
              applicability: broadApplicability,
              allowedInfluence: ['RETRIEVAL'],
              temporalValidity: { kind: 'STANDING' },
              assertionStatus: 'AUTO_DERIVED',
              confidence: 0.9,
              rationaleSummary: 'test',
              relations: [
                { revisionId: 'head-a', kind: 'SAME', confidence: 0.9, explanation: null },
                { revisionId: 'head-b', kind: 'SAME', confidence: 0.9, explanation: null },
              ],
            },
          ],
        },
        {
          requestId: 'explicit:1',
          modelPurpose: 'COGNITION_INTERPRETATION',
          referenceTimeMs: 1,
          triggerKind: 'EXPLICIT_COMMAND',
          spans: [
            {
              spanId: 'span-1',
              sourceRevisionId: 'source-revision-1',
              role: 'USER',
              evidenceTime: { occurredAtMs: null, capturedAtMs: null, receivedAtMs: 1 },
              bodyText: 'one claim',
            },
          ],
          candidateRevisions: [
            { revisionId: 'head-a', statement: 'one claim', temporalValidity: { kind: 'STANDING' } },
            { revisionId: 'head-b', statement: 'one claim', temporalValidity: { kind: 'STANDING' } },
          ],
          allowedTypes: ['WorldClaim'],
          allowedInfluenceCaps: TYPE_ALLOWED_INFLUENCE,
          explicitCommand: { operation: 'REMEMBER', commandText: 'remember' },
        },
        1,
      ),
    ).toThrow();
  });

  it('never reinforces an equal statement across different applicability', () => {
    const { database, repository } = setup();
    const windowsApplicability = { ...broadApplicability, summary: 'Windows only', environments: ['Windows'] };
    const linuxApplicability = { ...broadApplicability, summary: 'Linux only', environments: ['Linux'] };
    insertFinalRevision(repository, 'applicability-cognition', 'applicability-r1', 'WorldClaim');
    database.run(`UPDATE cg_revisions SET applicability_json = ? WHERE cognitive_revision_id = 'applicability-r1'`, JSON.stringify(windowsApplicability));
    const owner = {
      ensureSubject: () => {
        throw new Error('not used');
      },
      insertAutomaticOperation: () => {
        throw new Error('not used');
      },
      scheduleConsolidation: () => [],
      readLexicalProjection: () => null,
      renewClaim: () => false,
    } satisfies CognitionOrchestrationOwnerPort;
    const provenance = {
      resolve: (links: readonly { readonly evidenceSpanId: string; readonly sourceRevisionId: string }[]) =>
        links.map((link) => ({ ...link, sourceId: 'source-1' })),
      barrierTripped: () => false,
    } as unknown as CognitionSourceProvenancePolicy;
    const policy = new CognitionRelationPolicy(
      {
        repository,
        relationCandidates: {
          relationCandidates: () => [{ revisionId: 'applicability-r1', cognitionId: 'applicability-cognition' }],
        },
      } as unknown as CognitionDependencies,
      owner,
      provenance,
    );
    const admitted = (
      applicability: typeof windowsApplicability,
      relationJudgments: AdmittedInterpretation['interpretation']['relationJudgments'] = [],
    ): AdmittedInterpretation => ({
      interpretation: {
        interpretationId: 'applicability-interpretation',
        operationId: 'operation-1',
        modelCallId: 'applicability-model-call',
        roundNo: 1,
        statement: 'WorldClaim statement',
        proposedType: 'WorldClaim',
        applicability,
        proposedAllowedInfluence: ['RETRIEVAL'],
        temporalValidity: { kind: 'STANDING' },
        uncertainty: 0.1,
        assertionStatus: 'AUTO_DERIVED',
        rationaleSummary: 'applicability test',
        targetSpanIds: ['span-1'],
        sourceRevisionIds: ['source-revision-1'],
        relationJudgments,
        createdAtMs: 3,
      },
      citedSpanIds: ['span-1'],
      citedRevisionIds: ['source-revision-1'],
      influence: ['RETRIEVAL'],
    });
    const input = (candidate: AdmittedInterpretation) => ({
      operation: repository.getOperation('operation-1')!,
      admitted: candidate,
      assertion: 'AUTO_DERIVED' as const,
      refsById: new Map([['span-1', { evidenceSpanId: 'span-1', sourceRevisionId: 'source-revision-1', sourceId: 'source-1' }]]),
    });
    const batch = (): Parameters<CognitionRelationPolicy['decideProposalCommit']>[1] => ({ byIdentity: new Map(), byDigest: new Map() });

    expect(policy.decideProposalCommit(input(admitted(linuxApplicability)), batch()).outcome).toBe('COMMITTED_NEW');
    expect(policy.decideProposalCommit(input(admitted(windowsApplicability)), batch()).outcome).toBe('REINFORCED');
    expect(() =>
      policy.decideProposalCommit(
        input(admitted(linuxApplicability, [{ revisionId: 'applicability-r1', kind: 'SAME', confidence: 0.9, explanation: null }])),
        batch(),
      ),
    ).toThrow(CognitionStateCorrupt);
  });

  it('admits exactly six final types and keeps ProcedureHypothesis out of final truth', () => {
    const { database, repository } = setup();
    COGNITION_TYPES.forEach((type, index) => {
      insertFinalRevision(repository, `cognition-${index}`, `revision-${index}`, type);
    });
    expect(database.get<{ count: number }>('SELECT COUNT(*) AS count FROM cg_revisions')?.count).toBe(6);

    database.run(
      `INSERT INTO cg_cognitions (
         cognition_id, current_revision_id, lifecycle_state, created_at_ms
       ) VALUES ('procedure-cognition', NULL, 'ACTIVE', 3)`,
    );
    expect(() =>
      database.run(
        `INSERT INTO cg_revisions
         (cognitive_revision_id, cognition_id, revision_no, statement, cognition_type,
          applicability_json, allowed_influence_json, temporal_validity, uncertainty,
          assertion_status, created_by_operation_id, lifecycle_state, created_at_ms)
       VALUES ('procedure-revision', 'procedure-cognition', 1, 'draft procedure',
         'ProcedureHypothesis', ?, '["EVOLUTION_INPUT"]', 'STANDING', 0.2,
         'AUTO_DERIVED', 'operation-1', 'ACTIVE', 3)`,
        JSON.stringify(broadApplicability),
      ),
    ).toThrow();
  });

  it('persists ProcedureHypothesis as one DEFERRED Workshop proposal and decision only', () => {
    const { database, repository } = setup();
    const operation = repository.getOperation('operation-1');
    expect(operation).not.toBeNull();
    const policy = new CognitionAdmissionPolicy(
      { repository } as unknown as CognitionDependencies,
      {} as CognitionOrchestrationOwnerPort,
      {} as CognitionSourceProvenancePolicy,
    );
    const candidate: AdmittedInterpretation = {
      interpretation: {
        interpretationId: 'interpretation-1',
        operationId: 'operation-1',
        modelCallId: 'model-call-1',
        roundNo: 1,
        statement: 'Try a two-pass review process',
        proposedType: 'ProcedureHypothesis',
        applicability: broadApplicability,
        proposedAllowedInfluence: ['EVOLUTION_INPUT'],
        temporalValidity: { kind: 'STANDING' },
        uncertainty: 0.2,
        assertionStatus: 'AUTO_DERIVED',
        rationaleSummary: 'candidate procedure',
        targetSpanIds: ['span-1'],
        sourceRevisionIds: ['source-revision-1'],
        relationJudgments: [],
        createdAtMs: 2,
      },
      citedSpanIds: ['span-1'],
      citedRevisionIds: ['source-revision-1'],
      influence: ['EVOLUTION_INPUT'],
    };
    expect(
      policy.admitAutomaticInterpretations(
        [candidate.interpretation],
        new Map([['span-1', { evidenceSpanId: 'span-1', sourceRevisionId: 'source-revision-1', sourceId: 'source-1' }]]),
        new Map([['span-1', 'USER']]),
      ),
    ).toEqual({ admitted: [], workshop: [candidate], skipped: 0 });
    repository.insertModelCall({
      modelCallId: 'model-call-1',
      operationId: 'operation-1',
      roundNo: 1,
      httpAttempts: 1,
      repairUsed: 0,
      latencyMs: 10,
      status: 'SUCCEEDED',
      errorCode: null,
      callKind: 'INTERPRETATION',
      modelProfileFingerprint: null,
      inputTokenCount: null,
      outputTokenCount: null,
      costMicrounits: null,
      windowContentResult: null,
      windowBoundaryReview: null,
      consolidationJudgment: null,
      createdAtMs: 2,
    });
    repository.insertInterpretation(candidate.interpretation);
    policy.deferWorkshopProposal(operation!, candidate, 2);
    policy.deferWorkshopProposal(operation!, candidate, 3);

    expect(database.get('SELECT disposition, cognition_id, statement_digest FROM cg_proposals')).toEqual({
      disposition: 'DEFERRED',
      cognition_id: null,
      statement_digest: digestOfStatement(candidate.interpretation.statement),
    });
    expect(database.all('SELECT decision FROM cg_admission_decisions ORDER BY created_at_ms')).toEqual([{ decision: 'DEFERRED' }, { decision: 'DUPLICATE' }]);
    expect(database.get<{ count: number }>('SELECT COUNT(*) AS count FROM cg_cognitions')?.count).toBe(0);

    insertFinalRevision(repository, 'committed-cognition', 'committed-revision', 'OperationalLearning');
    const operationReceiptCount = (projectionKind: 'WORKSHOP' | 'GARDEN') =>
      database.get<{ count: number }>(
        `SELECT COUNT(*) AS count FROM app_projection_work_receipts
         WHERE projection_kind = ? AND owner_kind = 'OPERATION'
           AND owner_object_id = 'operation-1'`,
        projectionKind,
      )!.count;
    const workshopBeforeCommit = operationReceiptCount('WORKSHOP');
    const gardenBeforeCommit = operationReceiptCount('GARDEN');

    expect(
      repository.commitExistingProposal(database.get<{ proposal_id: string }>('SELECT proposal_id FROM cg_proposals')!.proposal_id, 'committed-cognition', 4),
    ).toBe(true);
    expect(database.get('SELECT disposition, cognition_id FROM cg_proposals')).toEqual({
      disposition: 'COMMITTED',
      cognition_id: 'committed-cognition',
    });
    expect(operationReceiptCount('WORKSHOP')).toBe(workshopBeforeCommit + 1);
    expect(operationReceiptCount('GARDEN')).toBe(gardenBeforeCommit + 1);
  });

  it('paginates Workshop artifacts by stable keyset without gaps or duplicates', () => {
    const { repository, workshopRepository } = setup();
    for (let index = 1; index <= 17; index += 1) {
      repository.insertModelCall({
        modelCallId: `model-call-${String(index).padStart(2, '0')}`,
        operationId: 'operation-1',
        roundNo: index,
        httpAttempts: 1,
        repairUsed: 0,
        latencyMs: index,
        status: 'SUCCEEDED',
        errorCode: null,
        callKind: 'INTERPRETATION',
        modelProfileFingerprint: 'f'.repeat(64),
        inputTokenCount: index,
        outputTokenCount: index,
        costMicrounits: null,
        windowContentResult: null,
        windowBoundaryReview: null,
        consolidationJudgment: null,
        createdAtMs: index,
      });
    }
    repository.insertInterpretation({
      interpretationId: 'interpretation-01',
      operationId: 'operation-1',
      modelCallId: 'model-call-02',
      roundNo: 2,
      statement: 'Workshop pagination interpretation',
      proposedType: 'ProcedureHypothesis',
      applicability: broadApplicability,
      proposedAllowedInfluence: ['EVOLUTION_INPUT'],
      temporalValidity: { kind: 'STANDING' },
      uncertainty: 0.2,
      assertionStatus: 'AUTO_DERIVED',
      rationaleSummary: 'same timestamp as its model call',
      targetSpanIds: ['span-1'],
      sourceRevisionIds: ['source-revision-1'],
      relationJudgments: [],
      createdAtMs: 2,
    });
    repository.insertProposal({
      proposalId: 'proposal-01',
      proposalIdentity: 'proposal-identity-01',
      operationId: 'operation-1',
      interpretationId: 'interpretation-01',
      canonicalStatement: 'Workshop pagination proposal',
      statementDigest: digestOfStatement('Workshop pagination proposal'),
      type: 'ProcedureHypothesis',
      applicability: broadApplicability,
      effectiveAllowedInfluence: ['EVOLUTION_INPUT'],
      temporalValidity: { kind: 'STANDING' },
      uncertainty: 0.2,
      assertionStatus: 'AUTO_DERIVED',
      disposition: 'DEFERRED',
      cognitionId: null,
      createdAtMs: 2,
    });
    insertFinalRevision(repository, 'pagination-target', 'pagination-target-r1', 'WorldClaim');
    repository.insertRelationCandidate({
      candidateId: 'candidate-01',
      interpretationId: 'interpretation-01',
      operationId: 'operation-1',
      fromProposalId: 'proposal-01',
      fromCognitionId: null,
      fromRevisionId: null,
      toRevisionId: 'pagination-target-r1',
      relationType: 'SUPPORTS',
      confidence: 0.8,
      explanation: null,
      state: 'PROPOSED',
      decisionReasonCode: null,
      createdAtMs: 2,
    });
    repository.insertAdmissionDecision({
      admissionDecisionId: 'admission-01',
      operationId: 'operation-1',
      proposalId: 'proposal-01',
      decision: 'DEFERRED',
      reasonCode: 'WORKSHOP_REVIEW_REQUIRED',
      explanation: null,
      resultCognitionId: null,
      resultRevisionId: null,
      createdAtMs: 2,
    });
    const artifactIds: string[] = [];
    const paginationDriver = createFixtureBoundedDriver({
      label: 'workshop process pagination',
      fixtureItemCount: 21,
      batchSize: 2,
    });
    let cursor = null;
    let appendedDuringPagination = false;
    try {
      do {
        const process = workshopRepository.readWorkshopProcess('operation-1', cursor, 2);
        expect(process).not.toBeNull();
        paginationDriver.recordPage({
          itemCount: process!.artifacts.length,
          nextCursor: process!.nextCursor === null ? null : JSON.stringify(process!.nextCursor),
        });
        artifactIds.push(
          ...process!.artifacts.map((artifact) => {
            switch (artifact.kind) {
              case 'EPISODE':
                return artifact.record.episodeId;
              case 'COVERAGE_WINDOW':
                return artifact.record.segmentId;
              case 'CONSOLIDATION_CUT':
                return artifact.record.cutId;
              case 'MODEL_CALL':
                return artifact.record.modelCallId;
              case 'INTERPRETATION':
                return artifact.record.interpretationId;
              case 'PROPOSAL':
                return artifact.record.proposalId;
              case 'RELATION_CANDIDATE':
                return artifact.record.candidateId;
              case 'ADMISSION':
                return artifact.record.admissionId;
            }
          }),
        );
        const proposal = process!.artifacts.find((artifact) => artifact.kind === 'PROPOSAL');
        if (proposal?.kind === 'PROPOSAL') {
          expect(proposal.record.evidenceSpans).toEqual([{ evidenceSpanId: 'span-1', sourceId: 'source-1' }]);
        }
        cursor = process!.nextCursor;
        if (cursor !== null && !appendedDuringPagination) {
          appendedDuringPagination = true;
          repository.insertModelCall({
            modelCallId: 'model-call-00',
            operationId: 'operation-1',
            roundNo: 18,
            httpAttempts: 1,
            repairUsed: 0,
            latencyMs: 1,
            status: 'SUCCEEDED',
            errorCode: null,
            callKind: 'INTERPRETATION',
            modelProfileFingerprint: 'f'.repeat(64),
            inputTokenCount: 1,
            outputTokenCount: 1,
            costMicrounits: null,
            windowContentResult: null,
            windowBoundaryReview: null,
            consolidationJudgment: null,
            createdAtMs: 1,
          });
        }
      } while (cursor !== null);
    } finally {
      paginationDriver.dispose();
    }

    const expectedIds = Array.from({ length: 17 }, (_, index) => `model-call-${String(index + 1).padStart(2, '0')}`);
    expectedIds.splice(2, 0, 'interpretation-01', 'proposal-01', 'candidate-01', 'admission-01');
    expect(artifactIds).toEqual(expectedIds);
    expect(new Set(artifactIds).size).toBe(21);
    expect(artifactIds).not.toContain('model-call-00');
    expect(
      workshopRepository
        .readWorkshopProcess('operation-1', null, 2)
        ?.artifacts.map((artifact) => (artifact.kind === 'MODEL_CALL' ? artifact.record.modelCallId : artifact.kind)),
    ).toEqual(['model-call-00', 'model-call-01']);
    expect(() => workshopRepository.readWorkshopProcess('operation-1', null, 101)).toThrow();
  });

  it('persists exactly seven accepted relation types and canonicalizes symmetric pairs', () => {
    const { database, repository } = setup();
    insertFinalRevision(repository, 'cognition-a', 'revision-a', 'WorldClaim');
    insertFinalRevision(repository, 'cognition-b', 'revision-b', 'WorldClaim');
    database.run(
      `INSERT INTO cg_proposals
         (proposal_id, proposal_identity, operation_id, canonical_statement, statement_digest,
          cognition_type, applicability_json, allowed_influence_json, temporal_validity,
          uncertainty, assertion_status, disposition, cognition_id, created_at_ms)
       VALUES ('proposal-1', 'identity-1', 'operation-1', 'claim', 'digest', 'WorldClaim',
         ?, '["RETRIEVAL"]', 'STANDING', 0.1, 'AUTO_DERIVED', 'COMMITTED', 'cognition-a', 3)`,
      JSON.stringify(broadApplicability),
    );
    database.run(
      `INSERT INTO cg_admission_decisions
         (admission_decision_id, operation_id, proposal_id, decision, reason_code,
          result_cognition_id, result_revision_id, created_at_ms)
       VALUES ('decision-1', 'operation-1', 'proposal-1', 'ACCEPT', 'TEST',
         'cognition-a', 'revision-a', 3)`,
    );
    CognitionRelationTypeSchema.options.forEach((relation, index) =>
      repository.insertSemanticRelation({
        relationId: `relation-${index}`,
        fromRevisionId: 'revision-b',
        toRevisionId: 'revision-a',
        relation,
        explanation: `explanation-${relation}`,
        admissionDecisionId: 'decision-1',
        createdByOperationId: 'operation-1',
        createdAtMs: 3,
      }),
    );
    expect(
      database
        .all('SELECT relation_type FROM cg_relations ORDER BY relation_type')
        .map((row) => (row as { relation_type: string }).relation_type)
        .sort(),
    ).toEqual([...CognitionRelationTypeSchema.options].sort());
    expect(
      database.all(
        `SELECT relation_type, from_revision_id, to_revision_id FROM cg_relations
       WHERE relation_type IN ('CONTRADICTS', 'RELATED') ORDER BY relation_type`,
      ),
    ).toEqual([
      { relation_type: 'CONTRADICTS', from_revision_id: 'revision-a', to_revision_id: 'revision-b' },
      { relation_type: 'RELATED', from_revision_id: 'revision-a', to_revision_id: 'revision-b' },
    ]);
    expect(() =>
      repository.insertSemanticRelation({
        relationId: 'relation-reverse-duplicate',
        fromRevisionId: 'revision-a',
        toRevisionId: 'revision-b',
        relation: 'CONTRADICTS',
        explanation: null,
        admissionDecisionId: 'decision-1',
        createdByOperationId: 'operation-1',
        createdAtMs: 4,
      }),
    ).toThrow();
  });
});
