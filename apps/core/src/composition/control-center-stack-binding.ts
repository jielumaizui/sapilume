import type { ControlCenterServerOptions } from '../adapters/loopback-http/server.js';
import type { CoreStack } from './core-stack.js';

/** Rebinds every database-owned HTTP port after an online restore. */
export function bindCoreStackToServerOptions(
  target: ControlCenterServerOptions,
  stack: CoreStack,
): void {
  target.sessions = stack.sessions;
  target.userControl = stack.userControl;
  target.dataLifecycle = stack.dataLifecycle;
  target.agentRuntime = stack.agentRuntime;
  target.agentGateway = stack.agentGateway;
  target.needsAttention = stack.needsAttention;
  target.activityLog = stack.activityLog;
  target.diagnosticsReadModel = stack.diagnosticsReadModel;
  target.sourceIngestion = stack.sourceIngestion;
  target.sourceDeletionCommands = stack.sourceDeletionCommands;
  target.sourceEvidence = stack.sourceEvidence;
  target.cognition = stack.cognition;
  target.context = stack.context;
  target.sourceLibraryReadModel = stack.sourceLibraryReadModel;
  target.cognitionWorkshopReadModel = stack.cognitionWorkshopReadModel;
  target.cognitionHiveReadModel = stack.cognitionHiveReadModel;
  target.readModelStore = stack.readModelStore;
  target.readModelStatus = stack.readModelStatus;
  target.readModelMaintenance = stack.readModelMaintenance;
  target.configurationCatalog = stack.configurationCatalog;
  target.modelProfiles = stack.modelProfiles;
  target.commandRouter = stack.commandRouter;
}
