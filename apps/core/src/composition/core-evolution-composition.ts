import { capabilityBuildSnapshot } from './capability-build-model-resolver.js';
import { capabilityRuntimeFingerprint } from '../adapters/capability-runtime/quickjs-runtime.js';
import type { EvolutionConfiguration } from '../modules/evolution/evolution-configuration.js';
import { modelProfileCredentialAccount, modelProfileCredentialService } from '@sapilume/contracts/credential-account';
import { SqliteBehaviorApprovalRepository } from '../adapters/sqlite/behavior-approval-repository.js';
import type { SqliteCognitionRepository } from '../adapters/sqlite/cognition-repository.js';
import type { SqliteDatabase } from '../adapters/sqlite/database.js';
import type { SqliteEvolutionRepository } from '../adapters/sqlite/evolution-repository.js';
import {
  ModelProfileService,
  type CognitionModelAdapterFactory,
  type EmbeddingModelAdapterFactory,
  type RerankerModelAdapterFactory,
} from '../application/model-profiles.js';
import type { ConfigurationCatalog } from '../application/configuration-catalog.js';
import type { AgentRuntime } from '../modules/agent-runtime/agent-runtime.js';
import type { Cognition } from '../modules/cognition/cognition.js';
import type { JudgmentStandards } from '../modules/cognition/judgment-standards.js';
import type { ContextConfiguration } from '../modules/context/context-configuration.js';
import type { Context } from '../modules/context/context.js';
import type { DataLifecycle } from '../modules/data-lifecycle/data-lifecycle.js';
import { Evolution } from '../modules/evolution/evolution.js';
import { BehaviorApproval } from '../modules/user-control/behavior-approval.js';
import type { UserControl } from '../modules/user-control/user-control.js';
import { currentCognitionModelIdentity } from './cognition-model-resolver.js';
import type { CoreStackDeps } from './core-stack-contract.js';
import type { DecisionSupportEnvelopeCommand } from '../application/decision-support-envelope-command.js';
import { createEvolutionGuidanceResolver } from './evolution-guidance-resolver.js';
import type { SourceEvidence } from '../modules/source-evidence/source-evidence.js';
import { CapabilityGapDiscovery } from '../modules/evolution/capability-gap-discovery.js';

export function buildEvolutionStack(input: {
  readonly database: SqliteDatabase;
  readonly repository: SqliteEvolutionRepository;
  readonly evolutionConfiguration: EvolutionConfiguration;
  readonly sourceEvidence: SourceEvidence;
  readonly agentRuntime: AgentRuntime;
  readonly context: Context;
  readonly dataLifecycle: DataLifecycle;
  readonly userControl: UserControl;
  readonly decisionSupportEnvelope: DecisionSupportEnvelopeCommand;
  readonly configurationCatalog: ConfigurationCatalog;
  readonly cognition: Cognition;
  readonly judgmentStandards: JudgmentStandards;
  readonly contextConfiguration: ContextConfiguration;
  readonly cognitionRepository: SqliteCognitionRepository;
  readonly credentials: CoreStackDeps['credentials'];
  readonly modelTransport: CoreStackDeps['modelTransport'];
  readonly cognitionAdapterFactory: CognitionModelAdapterFactory;
  readonly problemAnalysisAdapterFactory: NonNullable<ConstructorParameters<typeof ModelProfileService>[0]['problemAnalysisAdapterFactory']>;
  readonly capabilityBuildAdapterFactory: NonNullable<ConstructorParameters<typeof ModelProfileService>[0]['capabilityBuildAdapterFactory']>;
  readonly taskQueryAdapterFactory: NonNullable<ConstructorParameters<typeof ModelProfileService>[0]['taskQueryAdapterFactory']>;
  readonly embeddingAdapterFactory: EmbeddingModelAdapterFactory;
  readonly rerankerAdapterFactory: RerankerModelAdapterFactory;
}): { readonly evolution: Evolution; readonly modelProfiles: ModelProfileService } {
  const capabilityGaps = new CapabilityGapDiscovery({
    repository: input.repository,
    sourceEvidence: input.sourceEvidence,
    dataLifecycle: input.dataLifecycle,
    userId: input.userControl.getState().userId,
    nativeSessions: (sourceId) => input.agentRuntime.sourceNativeSessionKeys(sourceId),
  });
  const evolution: Evolution = new Evolution(
    input.repository,
    input.sourceEvidence,
    input.agentRuntime,
    input.context,
    input.dataLifecycle,
    input.userControl.getState().userId,
    new BehaviorApproval(new SqliteBehaviorApprovalRepository(input.database)),
    input.configurationCatalog,
    input.decisionSupportEnvelope,
    input.judgmentStandards,
    input.cognition,
    createEvolutionGuidanceResolver(input.userControl, input.dataLifecycle, input.credentials, input.modelTransport),
    () => currentCognitionModelIdentity(input.userControl.listCognitionModelProfiles()),
    input.userControl,
    (account) => input.credentials.isPresent?.(modelProfileCredentialService('LLM'), account) ?? false,
    (programmeId, nowMs) => capabilityGaps.scan(programmeId, nowMs),
    {
      choices: input.evolutionConfiguration.capabilityUseChoices,
      runtimeDigest: capabilityRuntimeFingerprint,
      modelSnapshot: () => capabilityBuildSnapshot(input.userControl, (profileId, generation) => evolution.eligibleActiveLlm(profileId, generation)),
    },
  );
  input.contextConfiguration.attachPackRetentionInvalidation(() => evolution.invalidatePackRetention());
  input.contextConfiguration.attachSelectionConfigurationInvalidation(() => evolution.invalidateForContextConfiguration());
  input.cognitionRepository.attachWithdrawalInvalidation((cognitionId) => evolution.invalidateCognitionWithdrawal(cognitionId));
  input.agentRuntime.attachContextShadowObserver((frame) => evolution.captureContextShadowFrame(frame));
  const modelProfiles = new ModelProfileService({
    userControl: input.userControl,
    dataLifecycle: input.dataLifecycle,
    credentials: input.credentials,
    credentialServiceFor: modelProfileCredentialService,
    credentialAccountFor: modelProfileCredentialAccount,
    distillationReserves: () => input.configurationCatalog.effectiveDistillationReserves(),
    cognitionAdapterFactory: input.cognitionAdapterFactory,
    problemAnalysisAdapterFactory: input.problemAnalysisAdapterFactory,
    capabilityBuildAdapterFactory: input.capabilityBuildAdapterFactory,
    taskQueryAdapterFactory: input.taskQueryAdapterFactory,
    embeddingAdapterFactory: input.embeddingAdapterFactory,
    rerankerAdapterFactory: input.rerankerAdapterFactory,
    transact: <T>(operation: () => T): T => input.database.transaction(operation),
    onEvidenceAnswerAvailabilityChanged: () => evolution.invalidateForQaAvailability(),
    onManualLlmChanged: () => evolution.invalidateForManualModelChange(),
    onLlmProfileChanged: (profileId) => evolution.invalidateModelProfile(profileId),
    approvedRetiredModelProfile: (profileId, generation, credentialFingerprint) =>
      evolution.approvedRetiredModelProfile(profileId, generation, credentialFingerprint),
  });
  input.dataLifecycle.attachEvolutionInvalidation({
    source: (sourceId) => evolution.invalidateSource(sourceId),
    run: (runId) => evolution.invalidateRun(runId),
    grant: (permissionId) => evolution.invalidateGrant(permissionId),
    useGranted: (grant) => evolution.invalidateForNewGrant(grant),
  });
  input.dataLifecycle.attachAgentRunDeletion([evolution, input.context, input.agentRuntime]);
  return { evolution, modelProfiles };
}
