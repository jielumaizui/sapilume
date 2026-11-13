import type { ControlCenterServerOptions } from '../adapters/loopback-http/server.js';
import type { CoreStack } from './core-stack.js';

type StackBoundServerOptions = Pick<
  ControlCenterServerOptions,
  | 'sessions'
  | 'userControl'
  | 'p5Settings'
  | 'decisionSupportEnvelope'
  | 'dataLifecycle'
  | 'evolution'
  | 'agentRuntime'
  | 'runFeedback'
  | 'agentGateway'
  | 'codexAdapter'
  | 'conversationHistoryDiscovery'
  | 'needsAttention'
  | 'activityLog'
  | 'diagnosticsReadModel'
  | 'supportBundle'
  | 'sourceIngestion'
  | 'sourceDeletionCommands'
  | 'sourceDirectorySync'
  | 'humanReadableExport'
  | 'portableArchive'
  | 'sourceEvidence'
  | 'cognition'
  | 'judgmentStandards'
  | 'judgmentReviews'
  | 'judgmentReviewCommands'
  | 'externalSearchProfile'
  | 'externalSearchAuthorization'
  | 'externalEvidenceRequest'
  | 'capabilityCommands'
  | 'capabilityLearning'
  | 'externalEvidenceSearch'
  | 'cognitionQuality'
  | 'cognitionLexicalIndex'
  | 'cognitionVectorGeneration'
  | 'context'
  | 'sourceLibraryReadModel'
  | 'cognitionWorkshopReadModel'
  | 'cognitionHiveReadModel'
  | 'queryHiveTile'
  | 'cognitionMocReadModel'
  | 'globalDiscoveryReadModel'
  | 'readModelStore'
  | 'readModelStatus'
  | 'readModelMaintenance'
  | 'configurationCatalog'
  | 'modelProfiles'
  | 'autonomySetup'
  | 'commandRouter'
>;

/** The single stack-to-HTTP dependency projection used at startup and restore. */
export function coreStackServerOptions(stack: CoreStack): StackBoundServerOptions {
  return {
    sessions: stack.sessions,
    userControl: stack.userControl,
    p5Settings: stack.p5Settings,
    decisionSupportEnvelope: stack.decisionSupportEnvelope,
    dataLifecycle: stack.dataLifecycle,
    evolution: stack.evolution,
    agentRuntime: stack.agentRuntime,
    runFeedback: stack.runFeedback,
    agentGateway: stack.agentGateway,
    codexAdapter: stack.codexAdapter,
    conversationHistoryDiscovery: stack.conversationHistoryDiscovery,
    needsAttention: stack.needsAttention,
    activityLog: stack.activityLog,
    diagnosticsReadModel: stack.diagnosticsReadModel,
    supportBundle: stack.supportBundle,
    sourceIngestion: stack.sourceIngestion,
    sourceDeletionCommands: stack.sourceDeletionCommands,
    sourceDirectorySync: stack.sourceDirectorySync,
    humanReadableExport: stack.humanReadableExport,
    portableArchive: stack.portableArchive,
    sourceEvidence: stack.sourceEvidence,
    cognition: stack.cognition,
    judgmentStandards: stack.judgmentStandards,
    judgmentReviews: stack.judgmentReviews,
    judgmentReviewCommands: stack.judgmentReviewCommands,
    externalSearchProfile: stack.externalSearchProfile,
    externalSearchAuthorization: stack.externalSearchAuthorization,
    externalEvidenceRequest: stack.externalEvidenceRequest,
    capabilityCommands: stack.capabilityCommands,
    capabilityLearning: stack.capabilityLearning,
    externalEvidenceSearch: stack.externalEvidenceSearch,
    cognitionQuality: stack.cognitionQuality,
    cognitionLexicalIndex: stack.cognitionLexicalIndex,
    cognitionVectorGeneration: stack.cognitionVectorGeneration,
    context: stack.context,
    sourceLibraryReadModel: stack.sourceLibraryReadModel,
    cognitionWorkshopReadModel: stack.cognitionWorkshopReadModel,
    cognitionHiveReadModel: stack.cognitionHiveReadModel,
    queryHiveTile: stack.queryHiveTile,
    cognitionMocReadModel: stack.cognitionMocReadModel,
    globalDiscoveryReadModel: stack.globalDiscoveryReadModel,
    readModelStore: stack.readModelStore,
    readModelStatus: stack.readModelStatus,
    readModelMaintenance: stack.readModelMaintenance,
    configurationCatalog: stack.configurationCatalog,
    modelProfiles: stack.modelProfiles,
    autonomySetup: stack.autonomySetup,
    commandRouter: stack.commandRouter,
  };
}
