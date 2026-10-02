import { modelProfileCredentialService } from '@sapilume/contracts/credential-account';
import { EvidenceAnswerJsonAdapter } from '../adapters/remote-model/evidence-answer-json-adapter.js';
import type { SqliteDatabase } from '../adapters/sqlite/database.js';
import type { SqliteContextRepository } from '../adapters/sqlite/context-repository.js';
import { SqliteEvidenceQaQualificationRepository } from '../adapters/sqlite/evidence-qa-qualification-repository.js';
import { CognitionVectorGeneration, VectorGenerationStale, VectorGenerationUnavailable } from '../modules/context/cognition-vector-generation.js';
import { EvidenceAnswerStage } from '../modules/context/evidence-answer-stage.js';
import type { DataLifecycle } from '../modules/data-lifecycle/data-lifecycle.js';
import type { UserControl } from '../modules/user-control/user-control.js';
import { buildTaskQueryInterpreter } from './task-query-composition.js';
import type { TaskQueryInterpreter } from '../modules/context/task-query-model.js';
import type { CoreStackDeps } from './core-stack-contract.js';
import { autonomyModelSourcePolicy } from './autonomy-model-source-policy.js';

export function buildContextModels(input: {
  readonly database: SqliteDatabase;
  readonly contextRepository: SqliteContextRepository;
  readonly modelCallRetentionDays: () => number;
  readonly userControl: UserControl;
  readonly dataLifecycle: DataLifecycle;
  readonly credentials: CoreStackDeps['credentials'];
  readonly modelTransport: CoreStackDeps['modelTransport'];
  readonly vectorGeneration: CognitionVectorGeneration;
  readonly policyPayloadDigest: () => string;
  readonly allowActiveLlm: (profileId: string, generation: number) => boolean;
}): { evidenceAnswer: EvidenceAnswerStage; queryInterpreter: TaskQueryInterpreter } {
  const evidenceAnswer = new EvidenceAnswerStage({
    repository: new SqliteEvidenceQaQualificationRepository(input.database),
    profiles: () => input.userControl.listCognitionModelProfiles(),
    sourceAllowed: autonomyModelSourcePolicy(input.database),
    allowProductionProfile: input.allowActiveLlm,
    userId: () => input.userControl.getState().userId,
    dataLifecycle: input.dataLifecycle,
    credentials: input.credentials,
    credentialService: modelProfileCredentialService('LLM'),
    adapterFactory: (adapterInput) =>
      new EvidenceAnswerJsonAdapter({
        ...adapterInput,
        ...(input.modelTransport === undefined ? {} : { transport: input.modelTransport }),
      }),
    vectorBinding: () => {
      try {
        const admission = input.vectorGeneration.queryAdmission();
        return {
          generationId: admission.generationId,
          profileId: admission.profileId,
          profileGeneration: admission.profileGeneration,
          modelId: admission.modelId,
          dimension: admission.dimension,
          destinationFingerprint: admission.destinationFingerprint,
          capabilityFingerprint: admission.capabilityFingerprint,
        };
      } catch (error) {
        if (error instanceof VectorGenerationUnavailable || error instanceof VectorGenerationStale) return null;
        throw error;
      }
    },
    policyPayloadDigest: input.policyPayloadDigest,
    modelCallFacts: input.contextRepository,
    modelCallRetentionDays: input.modelCallRetentionDays,
    nowMs: () => Date.now(),
    deadlineNowMs: () => performance.now(),
  });
  const queryInterpreter = buildTaskQueryInterpreter({ ...input, allowActive: input.allowActiveLlm, sourceAllowed: autonomyModelSourcePolicy(input.database) });
  return { evidenceAnswer, queryInterpreter };
}
