import { randomUUID } from 'node:crypto';
import { CAPABILITY_PROTOCOL_PROMPT_VERSION, CAPABILITY_SELECTOR_VERSION } from '../modules/evolution/capability-evaluation-protocol.js';
import { LEARNING_METHOD_BUILD_VERSION } from '../modules/evolution/learning-method-model.js';
import { LearningMethodProtocolSchema } from '../modules/evolution/learning-method-protocol.js';
import { BUILTIN_LEARNING_METHOD } from '../modules/evolution/learning-method-ref.js';
import { capabilityProtocolFixture } from './capability-protocol-fixture.js';

/** Public synthetic groups for engineering tests; never formal model or user benefit evidence. */
export function learningMethodProtocolFixture() {
  const model = capabilityProtocolFixture().protocol.model;
  return LearningMethodProtocolSchema.parse({
    generatorVersion: 'CHANGE_ANALYSIS_COMPARISON_CASES_V2',
    selectorVersion: CAPABILITY_SELECTOR_VERSION,
    promptVersion: CAPABILITY_PROTOCOL_PROMPT_VERSION,
    learnerPromptVersion: LEARNING_METHOD_BUILD_VERSION,
    version: 'LEARNING_METHOD_PROTOCOL_V1',
    effectEnvelope: 'BOUNDED_MODEL',
    evaluationId: randomUUID(),
    learningAttemptId: randomUUID(),
    facts: Array.from({ length: 3 }, (_, index) => ({
      rootLearningAttemptId: randomUUID(),
      learningAttemptId: randomUUID(),
      sourceRefs: [{ sourceId: randomUUID(), sourceRevisionId: randomUUID(), evidenceSpanId: randomUUID(), sourceGeneration: 1 }],
      finalState: 'REJECTED',
      failureCode: 'INSUFFICIENT_INPUT',
      inputInsufficiency: 'Synthetic training input is incomplete.',
      trainingErrors: [],
      candidates: 0,
      rework: 0,
      modelCalls: 1,
      tokens: 140,
      elapsedMs: 20,
      costMicrousd: null,
      success: 0,
      settledAtMs: index + 1,
    })),
    trainingFamilies: ['TIME_ALIGNMENT', 'UNIT_CONVERSION'],
    trainingSeeds: [1, 2, 3, 4, 5, 6],
    trainingGapIds: Array.from({ length: 3 }, () => randomUUID()),
    gaps: Array.from({ length: 6 }, (_, index) => ({
      gapId: randomUUID(),
      family: ['TIME_ALIGNMENT', 'UNIT_CONVERSION', 'GROUP_MIXTURE'][Math.floor(index / 2)],
      goal: `Synthetic structurally distinct gap ${index}`,
      seeds: Array.from({ length: 4 }, (_, offset) => 100 + 4 * index + offset),
    })),
    oldMethod: BUILTIN_LEARNING_METHOD,
    model,
    runtimeDigest: 'f'.repeat(64),
    schemaVersion: 59,
    initialLibrary: [],
    bootstrapSeed: 148351,
    candidateLimit: 1,
    budget: {
      maxModelCalls: 20000,
      maxTokens: 100000000,
      maxTokensPerCall: 1000,
      maxElapsedMs: 86400000,
      dailyModelCalls: 20,
      minimumDays: 1000,
      requiredEvaluationSlots: 91,
      availableEvaluationSlots: 100,
      evidenceAvailability: 'AVAILABLE',
    },
    createdAtMs: 1,
    validUntilMs: 2000 * 86400000,
  });
}
