import { modelProfileCredentialAccount, modelProfileCredentialService } from '@sapilume/contracts/credential-account';
import { capabilityRuntimeFingerprint } from '../adapters/capability-runtime/quickjs-runtime.js';
import { readAutonomyUsage } from '../adapters/sqlite/autonomy-usage.js';
import { SqliteBehaviorApprovalRepository } from '../adapters/sqlite/behavior-approval-repository.js';
import type { SqliteCognitionRepository } from '../adapters/sqlite/cognition-repository.js';
import type { SqliteDatabase } from '../adapters/sqlite/database.js';
import type { SqliteEvolutionRepository } from '../adapters/sqlite/evolution-repository.js';
import { AutonomySetup } from '../application/autonomy-setup.js';
import type { ConfigurationCatalog } from '../application/configuration-catalog.js';
import type { DecisionSupportEnvelopeCommand } from '../application/decision-support-envelope-command.js';
import type { ExternalSearchAuthorizationCommand } from '../application/external-search-authorization-command.js';
import {
  type CognitionModelAdapterFactory,
  type EmbeddingModelAdapterFactory,
  ModelProfileService,
  type RerankerModelAdapterFactory,
} from '../application/model-profiles.js';
import type { AgentRuntime } from '../modules/agent-runtime/agent-runtime.js';
import type { Cognition } from '../modules/cognition/cognition.js';
import type { JudgmentStandards } from '../modules/cognition/judgment-standards.js';
import type { Context } from '../modules/context/context.js';
import type { ContextConfiguration } from '../modules/context/context-configuration.js';
import type { DataLifecycle } from '../modules/data-lifecycle/data-lifecycle.js';
import { CapabilityGapDiscovery } from '../modules/evolution/capability-gap-discovery.js';
import { Evolution } from '../modules/evolution/evolution.js';
import type { EvolutionConfiguration } from '../modules/evolution/evolution-configuration.js';
import type { SourceEvidence } from '../modules/source-evidence/source-evidence.js';
import { autonomySourceSelected } from '../modules/user-control/autonomy-envelope.js';
import { BehaviorApproval } from '../modules/user-control/behavior-approval.js';
import type { UserControl } from '../modules/user-control/user-control.js';
import { autonomyModelSourcePolicy } from './autonomy-model-source-policy.js';
import { capabilityBuildSnapshot } from './capability-build-model-resolver.js';
import { currentCognitionModelIdentity } from './cognition-model-resolver.js';
import { cognitionReadinessProvider } from './cognition-readiness-composition.js';
import type { CoreStackDeps } from './core-stack-contract.js';
import { createEvolutionGuidanceResolver } from './evolution-guidance-resolver.js';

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
  readonly externalSearchAuthorization: ExternalSearchAuthorizationCommand;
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
}): { readonly evolution: Evolution; readonly modelProfiles: ModelProfileService; readonly autonomySetup: AutonomySetup } {
  const capabilityGaps = new CapabilityGapDiscovery({
    repository: input.repository,
    sourceEvidence: input.sourceEvidence,
    dataLifecycle: input.dataLifecycle,
    userId: input.userControl.getState().userId,
    nativeSessions: (sourceId) => input.agentRuntime.sourceNativeSessionKeys(sourceId),
    runtimeFingerprint: capabilityRuntimeFingerprint,
    candidateCurrent: (frame, capabilityId, revisionId) => evolution.selectTaskCapabilityCandidate(frame, capabilityId)?.revision.revisionId === revisionId,
  });
  const evolution: Evolution = new Evolution(
    input.repository,
    input.sourceEvidence,
    input.agentRuntime,
    input.context,
    input.dataLifecycle,
    input.userControl.getState().userId,
    new BehaviorApproval(new SqliteBehaviorApprovalRepository(input.database), input.evolutionConfiguration.autonomy),
    input.configurationCatalog,
    input.decisionSupportEnvelope,
    input.judgmentStandards,
    input.cognition,
    createEvolutionGuidanceResolver(input.userControl, input.dataLifecycle, input.credentials, input.modelTransport, autonomyModelSourcePolicy(input.database)),
    () => currentCognitionModelIdentity(input.userControl.listCognitionModelProfiles()),
    input.userControl,
    (account) => input.credentials.isPresent?.(modelProfileCredentialService('LLM'), account) ?? false,
    (programmeId, nowMs) => capabilityGaps.scan(programmeId, nowMs),
    {
      choices: input.evolutionConfiguration.capabilityUseChoices,
      autonomy: input.evolutionConfiguration.autonomy,
      runtimeDigest: capabilityRuntimeFingerprint,
      schemaVersion: () => input.repository.capabilitySchemaVersion(),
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
    onManualLlmChanged: () => {
      evolution.invalidateForManualModelChange();
      input.cognition.noteReadinessChanged();
    },
    onLlmProfileChanged: (profileId) => {
      evolution.invalidateModelProfile(profileId);
      input.cognition.noteReadinessChanged();
    },
    approvedRetiredModelProfile: (profileId, generation, credentialFingerprint) =>
      evolution.approvedRetiredModelProfile(profileId, generation, credentialFingerprint),
  });
  input.dataLifecycle.attachEvolutionInvalidation({
    source: (sourceId) => evolution.invalidateSource(sourceId),
    run: (runId) => evolution.invalidateRun(runId),
    grant: (permissionId) => evolution.invalidateGrant(permissionId),
    useGranted: (grant) => {
      evolution.invalidateForNewGrant(grant);
      input.cognition.noteReadinessChanged();
    },
  });
  input.dataLifecycle.attachAgentRunDeletion([evolution, input.context, input.agentRuntime]);
  input.cognition.attachModelInputSourcePolicy((sourceId) => {
    const envelope = input.evolutionConfiguration.autonomy.readEffective().envelope;
    return envelope === null || autonomySourceSelected(envelope, sourceId);
  });
  input.cognition.attachReadinessProvider(cognitionReadinessProvider(input.userControl, input.dataLifecycle, input.evolutionConfiguration));
  const autonomySetup = new AutonomySetup({
    userControl: input.userControl,
    dataLifecycle: input.dataLifecycle,
    sourceEvidence: input.sourceEvidence,
    settings: input.evolutionConfiguration,
    evolution,
    externalSearch: input.externalSearchAuthorization,
    transaction: (operation) => input.database.transaction(operation),
    usage: () => readAutonomyUsage(input.database, input.userControl.getState().userId, Date.now()),
    onConfigured: () => input.cognition.noteReadinessChanged(),
  });
  return { evolution, modelProfiles, autonomySetup };
}
