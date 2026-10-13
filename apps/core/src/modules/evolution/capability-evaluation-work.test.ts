import { randomUUID } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { syntheticCapabilityBuild } from '../../test-support/capability-learning-http-fixture.js';
import { capabilityProtocolFixture } from '../../test-support/capability-protocol-fixture.js';
import { parseCapabilityBuildResult } from './capability-build-model.js';
import type { CapabilityTrial } from './capability-evaluation-protocol.js';
import { CapabilityEvaluationWork, capabilityEvaluationSequence } from './capability-evaluation-work.js';
import type { CapabilityRevision } from './capability-revision.js';
import type { CapabilityTrialExecution } from './capability-trial-execution.js';
import type { LearningMethodEvaluation } from './learning-method-evaluation.js';

it('waits for all 24 stochastic training results and scores eight groups, rather than stopping after eight trials', async () => {
  const { protocol, cases } = capabilityProtocolFixture();
  const built = parseCapabilityBuildResult(syntheticCapabilityBuild());
  if (built.kind !== 'BUILT') throw new Error('Expected method');
  const candidate: CapabilityRevision = {
    role: 'TASK_METHOD',
    capabilityId: randomUUID(),
    revisionId: randomUUID(),
    parentRevisionId: null,
    specification: {
      ...built.specification,
      workflow: [
        { nodeId: 1, kind: 'read_evidence', next: 2 },
        { nodeId: 2, kind: 'infer', input: { nodeId: 1 }, instruction: 'Analyze', outputSchema: built.specification.outputSchema, next: 3 },
        { nodeId: 3, kind: 'emit_result', input: { nodeId: 2 }, next: null },
      ],
    },
    programDigests: {},
    producerCutRef: 'a'.repeat(64),
    learningAttemptId: randomUUID(),
    lineageRefs: [],
    runtimeContract: 'JSON_PURE_V1',
    digestContract: 'CANONICAL_JSON_V1',
    createdAtMs: 1,
  };
  const allTraining: CapabilityTrial[] = capabilityEvaluationSequence(protocol, cases)
    .slice(0, 24)
    .map((trial) => ({ ...trial, score: 0, criticalFailure: false, tokens: 1, elapsedMs: 1 }));
  let results = allTraining.slice(0, 8);
  const settle = vi.fn(),
    issue = vi.fn(),
    revise = vi.fn();
  const repository: ConstructorParameters<typeof CapabilityEvaluationWork>[0] = {
    transact: (fn) => fn(),
    claimCapabilityEvaluation: () => null,
    recoverCapabilityEvaluationClaims: () => 0,
    renewEvaluationClaim: () => true,
    capabilityEvaluationForClaim: () => protocol.evaluationId,
    releaseCapabilityEvaluation: vi.fn(),
    capabilityProtocol: () => protocol,
    capabilityEvaluationCandidate: () => ({ candidateId: candidate.revisionId }),
    capabilityTrialMethod: () => candidate,
    learningMethodProtocol: () => null,
    isLearningMethodTrainingLeaf: () => false,
    capabilityCaseIdentities: () => cases,
    capabilityTrials: () => results,
    capabilityProtocolUsage: () => ({ modelCalls: 16, tokens: 16, elapsedMs: 16 }),
    settleCapabilityProtocol: settle,
  };
  const work = new CapabilityEvaluationWork(
    repository,
    { evaluationCurrent: () => true, issueTrial: issue } as unknown as CapabilityTrialExecution,
    { revise, holdEvaluation: vi.fn() },
    vi.fn(),
    {} as LearningMethodEvaluation,
  );
  const claim = { ownerId: work.participantId, workId: 'work', claimToken: 'token', leaseUntilMs: Date.now() + 1000, deadlineMs: Date.now() + 2000 };
  await work.executeClaim(claim, new AbortController().signal);
  expect(settle).not.toHaveBeenCalled();
  expect(issue).toHaveBeenCalledWith({ evaluationId: protocol.evaluationId, caseId: allTraining[8]!.caseId, arm: 'C', repeatIndex: 2 });
  results = allTraining;
  await work.executeClaim(claim, new AbortController().signal);
  expect(settle).toHaveBeenCalledWith(claim, 'FAIL', expect.objectContaining({ reasonCode: 'TRAINING_FAILED', trainingGroups: 8, correctTrainingGroups: 0 }));
  expect(revise).toHaveBeenCalledWith(protocol.evaluationId, 'TRAINING_FAILED');
});
