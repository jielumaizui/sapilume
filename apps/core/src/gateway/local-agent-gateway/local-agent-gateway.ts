import type {
  BootstrapHandshakeRequest,
  BootstrapHandshakeResponse,
  ConnectorAcceptance,
  ConnectorEventEnvelope,
  ConnectorStatusResponse,
  ContextDeliveryRequest,
  ContextDeliveryResponse,
  ContextReplayRequest,
  ExchangeHandshakeRequest,
  ExchangeHandshakeResponse,
  ExchangePreflightRequest,
  ExchangePreflightResponse,
  SessionEndedRequest,
  SessionEndedResponse,
} from '@sapilume/contracts/connector-contract';
import type { SupportedAgentType } from '../../modules/user-control/user-control-contract.js';
import type { AgentListEntry } from './agent-connection-contract.js';
import { AgentCatalogService } from './agent-catalog-service.js';
import { AgentBindingSessionService } from './agent-binding-session-service.js';
import { ConnectorInboxDrainer } from './connector-inbox-drainer.js';
import { ConnectorIngress } from './connector-ingress.js';
import { ContextExchangeCoordinator } from './context-exchange-coordinator.js';
import type { LocalAgentGatewayDependencies } from './local-agent-gateway-dependencies.js';
import { LocalAgentGatewayNotSynced } from './local-agent-gateway-contract.js';

export type { AgentSessionStore, GatewayDataLifecyclePort } from './gateway-ports.js';
export type { LocalAgentGatewayDependencies } from './local-agent-gateway-dependencies.js';
export { AgentConnectionDisabled } from './agent-binding-session-service.js';
export {
  AgentBindingInvalid,
  LocalAgentGatewayNotSynced,
  compareVersions,
  observedStateOf,
  type CodexInstallationProbe,
  type CodexPluginProbe,
  type CodexPluginStatus,
  type CodexProbeResult,
  type CodexProbes,
  type CodexSurfaceProbe,
} from './local-agent-gateway-contract.js';

/**
 * Stateless application façade for the local connector surface. Each
 * responsibility is implemented by one focused coordinator; this class owns
 * no durable content, receipt or business state.
 */
export class LocalAgentGateway {
  private readonly catalog: AgentCatalogService;
  private readonly binding: AgentBindingSessionService;
  private readonly ingress: ConnectorIngress;
  private readonly drainer: ConnectorInboxDrainer;
  private readonly contextExchange: ContextExchangeCoordinator;

  constructor(dependencies: LocalAgentGatewayDependencies) {
    const purgeClosedTurnRuntimeState = (agentRegistrationId?: string): void => {
      if (agentRegistrationId === undefined) {
        dependencies.agentRuntime.purgeAllCoordination();
        return;
      }
      const session = dependencies.sessions.findOpen(agentRegistrationId);
      dependencies.agentRuntime.reconcileSession({
        agentRegistrationId,
        connectorInstallationId: session?.connectorInstallationId ?? '',
        agentSessionGeneration: session?.generation ?? 1,
        activeNativeSessionIds: session?.activeNativeSessionIds ?? [],
      });
    };
    this.catalog = new AgentCatalogService({
      userControl: dependencies.userControl,
      probes: dependencies.probes,
      sessions: dependencies.sessions,
      transaction: (operation) => dependencies.database.transaction(operation),
    });
    this.binding = new AgentBindingSessionService({
      userControl: dependencies.userControl,
      sessions: dependencies.sessions,
      credentials: dependencies.credentials,
      bindingCredentialAccount: dependencies.bindingCredentialAccount,
      database: dependencies.database,
      catalog: this.catalog,
      purgeClosedTurnRuntimeState,
    });
    this.ingress = new ConnectorIngress({
      userControl: dependencies.userControl,
      sessions: dependencies.sessions,
      dataLifecycle: dependencies.dataLifecycle,
      sourceEvidence: dependencies.sourceEvidence,
      limits: dependencies.limits,
      binding: this.binding,
    });
    this.drainer = new ConnectorInboxDrainer({
      sourceEvidence: dependencies.sourceEvidence,
      userId: () => dependencies.userControl.getState().userId,
      claimLeaseMs: dependencies.claimLeaseMs,
      dataLifecycle: dependencies.dataLifecycle,
      conversationCommitHook: dependencies.conversationCommitHook,
    });
    this.contextExchange = new ContextExchangeCoordinator({
      userControl: dependencies.userControl,
      dataLifecycle: dependencies.dataLifecycle,
      sourceEvidence: dependencies.sourceEvidence,
      sessions: dependencies.sessions,
      agentRuntime: dependencies.agentRuntime,
      authenticateBinding: (agentRegistrationId, codexInstallationId, presentedSecret) => {
        this.binding.authenticateBinding(
          agentRegistrationId,
          codexInstallationId,
          presentedSecret,
        );
      },
      ensureOpenSession: (agentRegistrationId, codexInstallationId, nativeSessionId) =>
        this.binding.ensureOpenSession(
          agentRegistrationId,
          codexInstallationId,
          nativeSessionId,
        ),
      notSynced: () => new LocalAgentGatewayNotSynced(),
    });
  }

  beginCoreEpoch(): void {
    this.binding.beginCoreEpoch();
  }

  syncCatalog(options: {
    initialDeploymentSync: boolean;
    onCommit?: (() => void) | undefined;
  }): Promise<void> {
    return this.catalog.syncCatalog(options);
  }

  listAgents(): AgentListEntry[] {
    return this.catalog.listAgents();
  }

  connectorStatus(agentType: SupportedAgentType): ConnectorStatusResponse {
    return this.catalog.connectorStatus(agentType);
  }

  handleBootstrapHandshake(
    request: BootstrapHandshakeRequest,
  ): Promise<BootstrapHandshakeResponse> {
    return this.binding.handleBootstrapHandshake(request);
  }

  handleExchangeHandshake(
    request: ExchangeHandshakeRequest,
    presentedSecret: string | undefined,
  ): Promise<ExchangeHandshakeResponse> {
    return this.binding.handleExchangeHandshake(request, presentedSecret);
  }

  handleSessionEnded(request: SessionEndedRequest): SessionEndedResponse {
    return this.binding.handleSessionEnded(request);
  }

  isNativeSessionActive(
    request: Pick<
      SessionEndedRequest,
      'agentType' | 'codexInstallationId' | 'nativeSessionId'
    >,
  ): boolean {
    return this.binding.isNativeSessionActive(request);
  }

  handleExchangePreflight(
    request: ExchangePreflightRequest,
    presentedSecret: string | undefined,
  ): Promise<ExchangePreflightResponse> {
    return this.ingress.handleExchangePreflight(request, presentedSecret);
  }

  handleExchangeEvent(
    envelope: ConnectorEventEnvelope,
    presentedSecret: string | undefined,
  ): Promise<ConnectorAcceptance> {
    return this.ingress.handleExchangeEvent(envelope, presentedSecret);
  }

  handleContextDelivery(
    request: ContextDeliveryRequest,
    presentedSecret: string | undefined,
    signal: AbortSignal,
  ): Promise<ContextDeliveryResponse> {
    return this.contextExchange.deliver(request, presentedSecret, signal);
  }

  handleContextReplay(
    request: ContextReplayRequest,
    presentedSecret: string | undefined,
  ): Promise<ContextDeliveryResponse> {
    return this.contextExchange.replay(request, presentedSecret);
  }

  authenticateCognitionBinding(
    agentType: SupportedAgentType,
    codexInstallationId: string,
    presentedSecret: string | undefined,
  ): { agentRegistrationId: string; preference: 'enabled' | 'disabled' } {
    return this.binding.authenticateCognitionBinding(
      agentType,
      codexInstallationId,
      presentedSecret,
    );
  }

  drainInboxEvent(
    inboxId: string,
  ):
    | 'committed'
    | 'discarded'
    | 'not-found'
    | 'already-terminal'
    | 'failed-corrupt'
    | 'deferred-order' {
    return this.drainer.drainInboxEvent(inboxId);
  }

  drainClaimedInboxEvent(input: {
    inboxId: string;
    claimToken: string;
  }): 'committed' | 'discarded' | 'failed-corrupt' {
    return this.drainer.drainClaimedInboxEvent(input);
  }

  rebindAgent(agentRegistrationId: string, onCommit?: () => void): Promise<void> {
    return this.binding.rebindAgent(agentRegistrationId, onCommit);
  }

  handlePreferenceDisabled(agentRegistrationId: string): void {
    this.binding.handlePreferenceDisabled(agentRegistrationId);
  }
}
