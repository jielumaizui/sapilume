import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { canonicalJson, canonicalJsonScj1 } from '../../support/canonical-json.js';
import type { LearnerExecutionPort, LearnerNodeInput } from '../action/action-method-port.js';
import type { FrozenActionExecution } from '../action/action-persistence-port.js';
import type { DataLifecycle } from '../data-lifecycle/data-lifecycle.js';
import { exactDataUseScope } from '../data-lifecycle/data-lifecycle-contract.js';
import type { CapabilityCandidateProducer } from './capability-candidate-producer.js';
import type { CapabilityEvaluation } from './capability-evaluation.js';
import type { CapabilityLearningRepository, LearningAttempt } from './capability-learning-contract.js';
import { CAPABILITY_MANIFEST_MAX_BYTES, type CapabilityRevision, capabilityDigest } from './capability-revision.js';
import { scoreChangeAnalysisReport } from './change-analysis-cases.js';

const CandidateRef = z.object({ candidateId: z.string().uuid(), digest: z.string().regex(/^[a-f0-9]{64}$/u) }).strict();
const BuiltManifest = z
  .object({
    kind: z.literal('BUILT'),
    manifestJson: z
      .string()
      .max(CAPABILITY_MANIFEST_MAX_BYTES)
      .refine((value) => Buffer.byteLength(value) <= CAPABILITY_MANIFEST_MAX_BYTES),
  })
  .strict();

/** A bounded producer driver; hidden evaluation and activation remain outside these ports. */
export class LearningMethodExecution implements LearnerExecutionPort {
  constructor(
    private readonly dependencies: {
      repository: CapabilityLearningRepository;
      evaluation: CapabilityEvaluation;
      dataLifecycle: DataLifecycle;
      producer: CapabilityCandidateProducer;
      current(execution: FrozenActionExecution): CapabilityRevision | null;
    },
  ) {}

  private attempt(input: LearnerNodeInput): LearningAttempt {
    const { repository } = this.dependencies;
    const method = this.dependencies.current(input.execution);
    const permit = repository.permit(input.execution.trainingPermitId ?? '');
    if (
      input.signal.aborted ||
      method?.role !== 'LEARNING_METHOD' ||
      permit?.kind !== 'LEARNER' ||
      !repository.learnerClaimCurrent(input.claim, permit.learningAttempt.learningAttemptId)
    )
      throw new Error('ACTION_LEARNER_PORT_FORBIDDEN');
    return permit.learningAttempt;
  }

  async infer(input: LearnerNodeInput): Promise<string> {
    const attempt = this.attempt(input);
    const result = await this.dependencies.producer.build(attempt, input.claim, input.signal, 'ACTION_EXECUTION', input.nodeId, input.inputJson);
    if (result.kind !== 'BUILT') {
      if (result.kind === 'REQUIRES_PRODUCT_CHANGE') this.dependencies.repository.productChanges.publish(attempt, result.proposal);
      throw new Error(result.kind);
    }
    return canonicalJsonScj1({ kind: 'BUILT', manifestJson: canonicalJson(result.specification) });
  }

  submitCandidate(input: LearnerNodeInput): string {
    const attempt = this.attempt(input);
    const manifest = BuiltManifest.parse(JSON.parse(input.inputJson));
    return this.dependencies.repository.transact(() => {
      this.attempt(input);
      const revision = this.dependencies.producer.createRevision(attempt, JSON.parse(manifest.manifestJson));
      this.dependencies.repository.publishLearnerCandidate(input.execution, revision);
      return canonicalJsonScj1({ candidateId: revision.revisionId, digest: capabilityDigest(revision) });
    });
  }

  runTrainingTrial(input: LearnerNodeInput): string | null {
    return this.dependencies.repository.transact(() => {
      const attempt = this.attempt(input),
        { repository, evaluation, dataLifecycle } = this.dependencies;
      const ref = CandidateRef.parse(JSON.parse(input.inputJson)),
        revision = repository.storedRevision(ref.candidateId);
      if (
        revision?.role !== 'TASK_METHOD' ||
        revision.learningAttemptId !== attempt.learningAttemptId ||
        capabilityDigest(revision) !== ref.digest ||
        attempt.evaluationId === null
      )
        throw new Error('CAPABILITY_LEARNER_TRAINING_SCOPE_INVALID');
      const cases = evaluation.trainingCases(attempt.evaluationId);
      if (cases.length !== 8) throw new Error('CAPABILITY_LEARNER_TRAINING_CUT_INVALID');
      const children = repository.learnerChildren(input.execution.executionId, input.nodeId);
      if (children.some((child) => child.candidateId !== ref.candidateId || child.caseId !== cases[child.ordinal]?.caseId))
        throw new Error('CAPABILITY_LEARNER_CHILD_BINDING_INVALID');
      if (children.some((child) => ['ACCEPTED', 'RUNNING', 'WAITING_OBSERVATION'].includes(child.state))) {
        repository.parkLearner(input.claim);
        return null;
      }
      if (children.length < cases.length) {
        const item = cases[children.length]!,
          executionId = randomUUID();
        const grant = dataLifecycle.grantUse({
          useKind: 'CAPABILITY_EXECUTION',
          userId: attempt.userId,
          scope: exactDataUseScope({ operation: executionId, source: attempt.inputCutDigest }),
        });
        repository.issueLearnerTrial({
          learningAttempt: attempt,
          revision,
          executionId,
          permitId: randomUUID(),
          permissionId: grant.permissionId,
          permissionGeneration: grant.generation,
          parentExecutionId: input.execution.executionId,
          parentNodeId: input.nodeId,
          caseId: item.caseId,
          ordinal: children.length,
          inputJson: item.inputJson,
        });
        repository.parkLearner(input.claim);
        return null;
      }
      const results = cases.map((item, index) => {
        const child = children[index]!;
        const score =
          child.state === 'SUCCEEDED' && child.outputJson !== null
            ? scoreChangeAnalysisReport(JSON.parse(child.outputJson), item.expectedJson)
            : { score: child.state === 'INTERRUPTED_UNKNOWN' ? null : 0, criticalFailure: false };
        return {
          inputJson: item.inputJson,
          expectedJson: item.expectedJson,
          actualJson: child.outputJson,
          failureCode: child.failureCode ?? (score.score === 1 ? null : 'TRAINING_RESULT_MISMATCH'),
          elapsedMs: child.elapsedMs,
          ...score,
        };
      });
      return canonicalJson({
        ...ref,
        passed:
          results.every((row) => row.score !== null && !row.criticalFailure) && results.reduce((sum, row) => sum + (row.score ?? 0), 0) / cases.length >= 0.8,
        results,
      });
    });
  }

  finish(execution: FrozenActionExecution, artifactRef: string): void {
    const node = this.dependencies.current(execution)?.specification.workflow[execution.stepCursor - 1];
    const output = node?.kind === 'emit_result' ? this.dependencies.repository.artifactOutput(execution.executionId, node.input.nodeId) : null;
    if (output === null || artifactRef.length < 1) throw new Error('CAPABILITY_LEARNER_SELECTION_INVALID');
    const ref = CandidateRef.parse(JSON.parse(output)),
      revision = this.dependencies.repository.storedRevision(ref.candidateId);
    if (revision === null || capabilityDigest(revision) !== ref.digest) throw new Error('CAPABILITY_LEARNER_SELECTION_INVALID');
    this.dependencies.repository.finishLearner(execution, ref.candidateId);
  }
}
