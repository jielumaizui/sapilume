import { Buffer } from 'node:buffer';
import { describe, expect, it, vi } from 'vitest';
import { WorkshopDetailResponseSchema } from '../../adapters/loopback-http/contracts/workshop.js';
import { CognitionWorkshop, CognitionWorkshopCursorInvalid } from './cognition-workshop.js';
import type { CognitionWorkshopProcessPage, CognitionWorkshopRepository } from './cognition-workshop-contract.js';

const longUtf8 = (scalar: string, bytes: number): string => scalar.repeat(Math.ceil(bytes / Buffer.byteLength(scalar, 'utf8')));

const process: CognitionWorkshopProcessPage = {
  operation: {
    operationId: 'operation-1',
    operationKind: 'INTERPRETATION',
    modelPurpose: 'COGNITION_INTERPRETATION',
    triggerId: 'trigger-1',
    state: 'completed',
    inputDigest: 'SECRET_INPUT_DIGEST',
    permissionSnapshot: {
      generation: 1,
      matchedPermissionIds: ['SECRET_PERMISSION'],
      processingLocation: 'REMOTE',
      providerId: 'SECRET_PROVIDER',
      profileGeneration: 1,
      destinationFingerprint: `sha256:${'d'.repeat(64)}`,
      capabilityFingerprint: `sha256:${'c'.repeat(64)}`,
    },
    policyEvaluationId: null,
    policyCandidateId: null,
    policyValidityGeneration: null,
    policyPayloadDigest: null,
    guidanceAssetId: null,
    userMaxRounds: null,
    effectiveMaxRounds: null,
    modelPreparation: null,
    interpretationRounds: 1,
    retryCount: 0,
    nextRunAtMs: null,
    waitingDeadlineMs: null,
    lastErrorCode: null,
    claimToken: 'SECRET_CLAIM_TOKEN',
    claimedAtMs: 2,
    leaseUntilMs: 3,
    resultRevisionId: 'revision-1',
    failureCode: null,
    createdAtMs: 1,
    updatedAtMs: 3,
    terminalAtMs: 3,
    terminalSeq: 1,
    startedAtMs: 2,
    finishedAtMs: 3,
    triggerKind: 'EXPLICIT_COMMAND',
    sourceId: 'source-1',
    sourceRevisionId: 'source-revision-1',
    triggerCreatedAtMs: 1,
    requestIdFingerprint: 'a'.repeat(64),
    targetSpanRefs: [],
    contextSpanRefs: [],
    observedDeletionGeneration: 3,
    processorVersion: 'processor-v1',
    priority: 100,
    subjectKey: null,
    windowPlan: null,
  },
  unknownAttemptCount: 0,
  finalDetailCode: 'PROCEDURE_HYPOTHESIS_DEFERRED_TO_WORKSHOP',
  artifacts: [
    {
      kind: 'MODEL_CALL',
      record: {
        modelCallId: 'model-call-1',
        roundNo: 1,
        httpAttempts: 2,
        usageCompleteness: 'COMPLETE',
        latencyMs: 10,
        status: 'SUCCEEDED',
        callKind: 'INTERPRETATION',
        modelPurpose: 'COGNITION_INTERPRETATION',
        consolidationJudgment: null,
        modelProfileFingerprint: 'f'.repeat(64),
        inputTokenCount: 20,
        outputTokenCount: 10,
        costMicrounits: 5,
        createdAtMs: 1,
      },
    },
    {
      kind: 'INTERPRETATION',
      record: {
        interpretationId: 'interpretation-1',
        operationId: 'operation-1',
        modelCallId: 'model-call-1',
        roundNo: 1,
        statement: 'SECRET_INTERPRETATION_STATEMENT',
        proposedType: 'ProcedureHypothesis',
        applicability: {
          summary: longUtf8('界', 600),
          activities: ['review'],
          objects: [],
          toolsTechnologies: [],
          environments: [],
          audiences: [],
        },
        proposedAllowedInfluence: ['EVOLUTION_INPUT'],
        temporalValidity: { kind: 'STANDING' },
        uncertainty: 0.2,
        assertionStatus: 'AUTO_DERIVED',
        rationaleSummary: longUtf8('界', 600),
        targetSpanIds: ['span-1'],
        sourceRevisionIds: ['source-revision-1'],
        relationJudgments: [],
        createdAtMs: 1,
      },
    },
    {
      kind: 'PROPOSAL',
      record: {
        proposalId: 'proposal-1',
        statement: longUtf8('界', 4_500),
        type: 'ProcedureHypothesis',
        applicability: {
          summary: 'reviews',
          activities: ['review'],
          objects: [],
          toolsTechnologies: [],
          environments: [],
          audiences: [],
        },
        allowedInfluence: ['EVOLUTION_INPUT'],
        temporalValidity: { kind: 'STANDING' },
        uncertainty: 0.2,
        assertionStatus: 'AUTO_DERIVED',
        evidenceSpans: [{ evidenceSpanId: 'span-1', sourceId: 'source-1' }],
        disposition: 'COMMITTED',
        judgmentStandard: null,
        createdAtMs: 1,
      },
    },
    {
      kind: 'RELATION_CANDIDATE',
      record: {
        candidateId: 'candidate-1',
        fromCognitionId: 'cognition-1',
        fromRevisionId: 'revision-1',
        toCognitionId: 'cognition-2',
        toRevisionId: 'revision-2',
        relationType: 'SUPPORTS',
        confidence: 0.7,
        explanation: longUtf8('界', 1_200),
        state: 'PROPOSED',
        createdAtMs: 1,
      },
    },
    {
      kind: 'ADMISSION',
      record: {
        admissionId: 'admission-1',
        decision: 'ACCEPT',
        reasonCode: 'ADMITTED_NEW_COGNITION',
        explanation: longUtf8('界', 1_200),
        resultCognitionId: 'cognition-1',
        resultRevisionId: 'revision-1',
        createdAtMs: 1,
      },
    },
  ],
  nextCursor: {
    version: 1,
    operationId: 'operation-1',
    snapshot: {
      episodeHighRowId: '0',
      coverageWindowHighRowId: '0',
      consolidationCutHighRowId: '0',
      modelCallHighRowId: '1',
      interpretationHighRowId: '1',
      proposalHighRowId: '1',
      relationCandidateHighRowId: '1',
      admissionHighRowId: '1',
    },
    createdAtMs: 1,
    artifactKind: 'ADMISSION',
    artifactId: 'admission-1',
  },
};

describe('Cognition Workshop content-safe owner read', () => {
  it('exposes only the strict process allowlist and byte-bounds every content field', () => {
    const readWorkshopProcess = vi.fn(() => process);
    const workshop = new CognitionWorkshop(
      {
        readWorkshopProcess,
      } satisfies CognitionWorkshopRepository,
      () => 0,
      {
        evidenceProvenance: () => {
          throw new Error('not used');
        },
      },
    );

    const detail = workshop.inspect('operation-1', { limit: 5 });

    expect(readWorkshopProcess).toHaveBeenCalledWith('operation-1', null, 5);
    expect(detail).toMatchObject({
      operationId: 'operation-1',
      trigger: {
        triggerId: 'trigger-1',
        triggerKind: 'EXPLICIT_COMMAND',
        sourceId: 'source-1',
      },
      operation: {
        state: 'completed',
        attempt: 1,
        terminalReasonCode: 'PROCEDURE_HYPOTHESIS_DEFERRED_TO_WORKSHOP',
      },
      failure: null,
      artifacts: [
        { kind: 'MODEL_CALL', attempt: 2 },
        { kind: 'INTERPRETATION', proposedType: 'ProcedureHypothesis', confidence: 0.8 },
        { kind: 'PROPOSAL', evidenceSpans: [{ evidenceSpanId: 'span-1', sourceId: 'source-1' }] },
        { kind: 'RELATION_CANDIDATE', relationType: 'SUPPORTS' },
        { kind: 'ADMISSION', resultCognitionId: 'cognition-1' },
      ],
    });
    const serialized = JSON.stringify(detail);
    for (const secret of ['SECRET_INPUT_DIGEST', 'SECRET_PERMISSION', 'SECRET_PROVIDER', 'SECRET_CLAIM_TOKEN', 'SECRET_INTERPRETATION_STATEMENT'])
      expect(serialized).not.toContain(secret);

    const bounded = detail!.artifacts.flatMap((artifact) => {
      switch (artifact.kind) {
        case 'INTERPRETATION':
          return [artifact.applicabilitySummary, artifact.rationaleSummary];
        case 'PROPOSAL':
          return [artifact.statement, artifact.applicabilitySummary];
        case 'RELATION_CANDIDATE':
          return [artifact.explanation];
        case 'ADMISSION':
          return [artifact.explanation];
        default:
          return [];
      }
    });
    expect(bounded.filter((text) => text.truncated)).toHaveLength(5);
    for (const text of bounded) {
      if (text.value !== null) expect(Buffer.byteLength(text.value, 'utf8')).toBeLessThanOrEqual(4_096);
    }

    const response = { ...detail!, judgmentStandard: null };
    expect(WorkshopDetailResponseSchema.safeParse(response).success).toBe(true);
    expect(WorkshopDetailResponseSchema.safeParse({ ...response, prompt: 'leak' }).success).toBe(false);
    expect(
      WorkshopDetailResponseSchema.safeParse({
        ...response,
        artifacts: [{ ...detail!.artifacts[0], providerResponse: 'leak' }],
      }).success,
    ).toBe(false);
    const proposal = detail!.artifacts.find((artifact) => artifact.kind === 'PROPOSAL');
    expect(
      WorkshopDetailResponseSchema.safeParse({
        ...response,
        artifacts: [
          {
            ...proposal,
            statement: { value: longUtf8('界', 4_500), truncated: false },
          },
        ],
      }).success,
    ).toBe(false);
    const admission = detail!.artifacts.find((artifact) => artifact.kind === 'ADMISSION');
    expect(
      WorkshopDetailResponseSchema.safeParse({
        ...response,
        artifacts: [{ ...admission, reasonCode: 'UNBOUNDED_INTERNAL_REASON' }],
      }).success,
    ).toBe(false);
  });

  it('maps an unknown internal failure to one closed content-safe code', () => {
    const workshop = new CognitionWorkshop(
      {
        readWorkshopProcess: () => ({
          ...process,
          finalDetailCode: 'SECRET_INTERNAL_FAILURE_CLASS',
          nextCursor: null,
        }),
      },
      () => 0,
      {
        evidenceProvenance: () => {
          throw new Error('not used');
        },
      },
    );

    const detail = workshop.inspect('operation-1');
    expect(detail?.operation.terminalReasonCode).toBe('OPERATION_FAILED_UNCLASSIFIED');
    expect(JSON.stringify(detail)).not.toContain('SECRET_INTERNAL_FAILURE_CLASS');
    expect(WorkshopDetailResponseSchema.safeParse({ ...detail!, judgmentStandard: null }).success).toBe(true);
  });

  it('rejects malformed and out-of-contract cursors before repository access', () => {
    const readWorkshopProcess = vi.fn(() => process);
    const workshop = new CognitionWorkshop({ readWorkshopProcess }, () => 0, {
      evidenceProvenance: () => {
        throw new Error('not used');
      },
    });

    expect(() => workshop.inspect('operation-1', { cursor: 'not-a-cursor' })).toThrow(CognitionWorkshopCursorInvalid);
    expect(() => workshop.inspect('operation-1', { limit: 101 })).toThrow(CognitionWorkshopCursorInvalid);
    expect(() =>
      workshop.inspect('operation-2', {
        cursor: Buffer.from(JSON.stringify(process.nextCursor), 'utf8').toString('base64url'),
      }),
    ).toThrow(CognitionWorkshopCursorInvalid);
    expect(() => workshop.inspect('operation-1', { cursor: 'a'.repeat(2_049) })).toThrow(CognitionWorkshopCursorInvalid);
    expect(readWorkshopProcess).not.toHaveBeenCalled();
  });
});
