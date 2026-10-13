import { randomUUID } from 'node:crypto';
import { CAPABILITY_BUILD_PROMPT_VERSION } from '../modules/evolution/capability-build-model.js';
import { CapabilityProtocolSchema, type CapabilityTrial } from '../modules/evolution/capability-evaluation-protocol.js';
import { generateChangeAnalysisCases } from '../modules/evolution/change-analysis-cases.js';

export function capabilityProtocolFixture(repeats: 1 | 3 = 3) {
  const protocol = CapabilityProtocolSchema.parse({
    version: 'CAPABILITY_PROTOCOL_V1',
    effectEnvelope: 'BOUNDED_MODEL',
    candidateRepeatPolicy: 'EFFECT_KIND_V1',
    evaluationId: randomUUID(),
    gapId: randomUUID(),
    capabilityId: randomUUID(),
    gapRevision: 1,
    gapGeneration: 1,
    candidateOrdinal: 1,
    problemClass: 'CHANGE_EXPLANATION_V1',
    datasetId: 'CHANGE_ANALYSIS_DATASET_V1',
    generatorVersion: 'CHANGE_ANALYSIS_CASES_V2',
    generatorSeed: 17421,
    bootstrapSeed: 986314,
    criterion: 'CHANGE_ANALYSIS_ORACLE_V1',
    minimumTrainingScore: 0.8,
    ablation: 'REMOVE_FIRST_COMPUTE_V1',
    model: {
      profileId: 'synthetic-profile',
      profileGeneration: 1,
      destinationFingerprint: 'd'.repeat(64),
      capabilityFingerprint: 'e'.repeat(64),
      modelId: 'explicit-synthetic-model',
      promptVersion: CAPABILITY_BUILD_PROMPT_VERSION,
    },
    runtimeDigest: 'f'.repeat(64),
    selectorVersion: 'test-selector',
    promptVersion: 'test-prompt',
    initialLibrary: [],
    repeats: { A: repeats, B: repeats, C: repeats, ABLATION: repeats },
    budget: {
      maxModelCalls: 300,
      maxTokens: 100_000,
      maxTokensPerCall: 100,
      maxElapsedMs: 100_000,
      dailyModelCalls: 8,
      minimumDays: 38,
      evidenceAvailability: 'AVAILABLE',
    },
    createdAtMs: 1,
    validUntilMs: 50 * 86_400_000,
  });
  const cases = generateChangeAnalysisCases(protocol);
  const trials: CapabilityTrial[] = [];
  let ordinal = 0;
  for (const item of cases) {
    if (item.split === 'TRAINING') continue;
    const arms = item.split === 'CONFIRMATION' ? (['C'] as const) : (['A', 'B', 'C', 'ABLATION'] as const);
    for (const arm of arms)
      for (let repeat = 0; repeat < repeats; repeat += 1)
        trials.push({
          caseId: item.caseId,
          arm,
          repeatIndex: repeat,
          score: arm === 'C' ? 1 : ordinal < 8 ? 1 : 0,
          criticalFailure: false,
          tokens: 11,
          elapsedMs: 4,
        });
    ordinal += 1;
  }
  return { protocol, cases, trials };
}
