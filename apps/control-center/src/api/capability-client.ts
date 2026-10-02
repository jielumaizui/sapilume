import {
  ActionExecutionSchema,
  CapabilityActivationResultSchema,
  CapabilityLearningViewSchema,
  CapabilityLibraryPageSchema,
  CapabilityStatusSchema,
  LearningMethodOpportunitySchema,
  LearningMethodActivationResultSchema,
  LearningMethodSlotResultSchema,
  ProblemDetailSchema,
  ProblemOutcomeSchema,
  ProblemPageSchema,
  type ProblemSourceRef,
  ProblemThreadSchema,
  type ProductChangeContinuation,
} from '@sapilume/core/control-center/capability-contract';
import { queryOf, browserSessionTransport as transport } from './transport';

type UserAnswer = { kind: 'USER_TEXT'; text: string } | { kind: 'USER_SOURCE'; sourceRef: ProblemSourceRef };
export const capabilityClient = {
  library(signal?: AbortSignal) {
    return transport.read(CapabilityLibraryPageSchema, '/api/v1/improvements/capabilities', queryOf({ limit: 30, activeOnly: 'true' }), signal);
  },
  activate(candidateId: string, input: { commandId: string; evaluationId: string; expectedSlotRevision: number; expectedUcChoiceRevision: number }) {
    return transport.enqueueCommand(`capability-activate:${candidateId}`, async () =>
      CapabilityActivationResultSchema.parse(await transport.command(`/api/v1/improvements/capabilities/${encodeURIComponent(candidateId)}/activate`, input)),
    );
  },
  learn(input: {
    requestId: string;
    evaluationWindowDays?: number;
    target: { kind: 'USER_REQUEST' | 'LEARNING_METHOD'; problemId: string; goalEvidenceRefs: readonly ProblemSourceRef[] };
  }) {
    return transport.enqueueCommand(`capability-learning:${input.requestId}`, async () =>
      CapabilityLearningViewSchema.parse(await transport.command('/api/v1/improvements/capability-learning-attempts', input)),
    );
  },
  learning(id: string, signal?: AbortSignal) {
    return transport.read(CapabilityLearningViewSchema, `/api/v1/improvements/capability-learning-attempts/${encodeURIComponent(id)}`, undefined, signal);
  },
  learningMethodOpportunity(signal?: AbortSignal) {
    return transport.read(LearningMethodOpportunitySchema, '/api/v1/improvements/learning-method-opportunity', undefined, signal);
  },
  activateLearningMethod(candidateId: string, input: { commandId: string; evaluationId: string; expectedSlotRevision: number }) {
    return transport.enqueueCommand('learning-method-slot', async () =>
      LearningMethodActivationResultSchema.parse(
        await transport.command(`/api/v1/improvements/learning-methods/${encodeURIComponent(candidateId)}/activate`, input),
      ),
    );
  },
  rollbackLearningMethod(input: { commandId: string; expectedSlotRevision: number }) {
    return transport.enqueueCommand('learning-method-slot', async () =>
      LearningMethodSlotResultSchema.parse(await transport.command('/api/v1/improvements/learning-methods/rollback', input)),
    );
  },
  linkProductChange(id: string, input: ProductChangeContinuation) {
    return transport.enqueueCommand(`capability-learning:${id}`, async () =>
      CapabilityLearningViewSchema.parse(
        await transport.command(`/api/v1/improvements/capability-learning-attempts/${encodeURIComponent(id)}/product-change-result`, input),
      ),
    );
  },
  cancelLearning(id: string, expectedRevision: number) {
    return transport.enqueueCommand(`capability-learning:${id}`, async () =>
      CapabilityLearningViewSchema.parse(
        await transport.command(`/api/v1/improvements/capability-learning-attempts/${encodeURIComponent(id)}/cancel`, { expectedRevision }),
      ),
    );
  },
  problems(cursor?: string, signal?: AbortSignal) {
    return transport.read(ProblemPageSchema, '/api/v1/problems', queryOf({ cursor, limit: 20 }), signal);
  },
  problem(problemId: string, signal?: AbortSignal) {
    return transport.read(ProblemDetailSchema, `/api/v1/problems/${encodeURIComponent(problemId)}`, undefined, signal);
  },
  status(executionId: string, signal?: AbortSignal) {
    return transport.read(CapabilityStatusSchema, `/api/v1/capability-executions/${encodeURIComponent(executionId)}`, undefined, signal);
  },
  create(input: { requestId: string; question: string; sourceRefs: readonly ProblemSourceRef[]; problemClass?: 'GENERAL' | 'CHANGE_EXPLANATION_V1' }) {
    return transport.enqueueCommand(`problem-create:${input.requestId}`, async () =>
      ProblemThreadSchema.parse(await transport.command('/api/v1/problems', input)),
    );
  },
  analyze(input: { requestId: string; problemId: string; inputRefs: readonly ProblemSourceRef[]; method: string }) {
    return transport.enqueueCommand(`problem:${input.problemId}`, async () =>
      ActionExecutionSchema.parse(await transport.command('/api/v1/capability-executions', input)),
    );
  },
  cancel(executionId: string, expectedRevision: number) {
    return transport.enqueueCommand(`execution:${executionId}`, async () =>
      ActionExecutionSchema.parse(await transport.command(`/api/v1/capability-executions/${encodeURIComponent(executionId)}/cancel`, { expectedRevision })),
    );
  },
  continue(
    executionId: string,
    input: { requestId: string; problemId: string; requestRef: string; expectedExecutionRevision: number; expectedProblemRevision: number; answer: UserAnswer },
  ) {
    return transport.enqueueCommand(`execution:${executionId}`, async () =>
      ActionExecutionSchema.parse(await transport.command(`/api/v1/capability-executions/${encodeURIComponent(executionId)}/continue`, input)),
    );
  },
  outcome(problemId: string, input: { requestId: string; episodeId: string; executionId: string; expectedProblemRevision: number; answer: UserAnswer }) {
    return transport.enqueueCommand(`problem:${problemId}`, async () =>
      ProblemOutcomeSchema.parse(await transport.command(`/api/v1/problems/${encodeURIComponent(problemId)}/outcomes`, input)),
    );
  },
};
