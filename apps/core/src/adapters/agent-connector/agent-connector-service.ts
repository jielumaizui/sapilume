import type {
  AgentConnectorAcceptance,
  AgentConnectorBootstrapRequest,
  AgentConnectorBootstrapResponse,
  AgentConnectorCapabilityRequest,
  AgentConnectorCapabilityResponse,
  AgentConnectorContextDeliveryRequest,
  AgentConnectorContextDeliveryResponse,
  AgentConnectorContextHandoffRequest,
  AgentConnectorContextHandoffResponse,
  AgentConnectorContextReplayRequest,
  AgentConnectorEventEnvelope,
  AgentConnectorPreflightRequest,
  AgentConnectorPreflightResponse,
  AgentConnectorRunBoundaryRequest,
  AgentConnectorRunBoundaryResponse,
  AgentConnectorRunContextRequest,
  AgentConnectorRunContextResponse,
  AgentConnectorSessionEndedRequest,
  AgentConnectorSessionEndedResponse,
  AgentConnectorStatusResponse,
} from '@sapilume/contracts/agent-connector-contract';
import { AGENT_CONNECTOR_CONTRACT_VERSION } from '@sapilume/contracts/agent-connector-contract';
import type { AgentConnectorPort } from '../../gateway/local-agent-gateway/agent-connector-port.js';
import type { AgentSessionStore, GatewayDataLifecyclePort } from '../../gateway/local-agent-gateway/gateway-ports.js';
import { LocalAgentGatewayNotSynced } from '../../gateway/local-agent-gateway/local-agent-gateway-contract.js';
import type { AgentRuntime } from '../../modules/agent-runtime/agent-runtime.js';
import type { SourceEvidence } from '../../modules/source-evidence/source-evidence.js';
import type { UserControl } from '../../modules/user-control/user-control.js';
import type { AgentTypeId } from '../../modules/user-control/user-control-contract.js';
import type { SecureCredentialStore } from '../../platform/platform-adapter.js';
import type { SqliteDatabase } from '../sqlite/database.js';
import { AgentConnectorBinding } from './agent-connector-binding.js';
import { AgentConnectorContextExchange } from './agent-connector-context-exchange.js';
import { AgentConnectorIngress } from './agent-connector-ingress.js';

/**
 * One stateless composition of the vNext shared wire for a concrete adapter.
 * It deliberately delegates all durable state to UserControl, SourceEvidence,
 * AgentRuntime and the gateway session store.
 */
export class AgentConnectorService implements AgentConnectorPort {
  private readonly binding: AgentConnectorBinding;
  private readonly ingress: AgentConnectorIngress;
  private readonly context: AgentConnectorContextExchange;

  constructor(
    private readonly dependencies: {
      readonly agentType: AgentTypeId;
      readonly surfaceId: string;
      readonly contextRefreshSurface: 'NONE' | 'EXPLICIT_MCP_TOOL';
      readonly requireNativeContextBinding?: boolean;
      readonly verifyDelegatedContextBinding?: import('./agent-connector-context-exchange.js').NativeContextBindingVerifier | undefined;
      readonly capabilityExecution: boolean;
      readonly nativeCapabilities?: import('../../application/native-capability-commands.js').NativeCapabilityCommands;
      readonly userControl: UserControl;
      readonly sessions: AgentSessionStore;
      readonly credentials: SecureCredentialStore;
      readonly bindingCredentialAccount: () => string;
      readonly observeHistorySession: (input: {
        readonly agentRegistrationId: string;
        readonly connectorInstallationId: string;
        readonly nativeSessionId: string;
      }) => void;
      readonly sourceEvidence: SourceEvidence;
      readonly agentRuntime: AgentRuntime;
      readonly dataLifecycle: GatewayDataLifecyclePort;
      readonly limits: {
        readonly inboxMaxPendingEvents: number;
        readonly inboxMaxPendingPayloadBytes: number;
      };
      readonly database: SqliteDatabase;
      readonly integrationDigest: () => string | null;
      readonly expectedInstallationId?: (() => string | null) | undefined;
      readonly detachRuntimeObservation: (agentRegistrationId: string) => void;
      readonly status: () => AgentConnectorStatusResponse;
    },
  ) {
    this.binding = new AgentConnectorBinding({
      agentType: dependencies.agentType,
      surfaceId: dependencies.surfaceId,
      userControl: dependencies.userControl,
      sessions: dependencies.sessions,
      credentials: dependencies.credentials,
      bindingCredentialAccount: dependencies.bindingCredentialAccount,
      observeHistorySession: dependencies.observeHistorySession,
      database: dependencies.database,
      observedIntegrationDigest: dependencies.integrationDigest,
      expectedInstallationId: dependencies.expectedInstallationId,
      detachRuntimeObservation: dependencies.detachRuntimeObservation,
    });
    this.ingress = new AgentConnectorIngress({
      agentType: dependencies.agentType,
      userControl: dependencies.userControl,
      sessions: dependencies.sessions,
      dataLifecycle: dependencies.dataLifecycle,
      sourceEvidence: dependencies.sourceEvidence,
      agentRuntime: dependencies.agentRuntime,
      database: dependencies.database,
      limits: dependencies.limits,
      binding: this.binding,
    });
    this.context = new AgentConnectorContextExchange({
      agentType: dependencies.agentType,
      contextRefreshSurface: dependencies.contextRefreshSurface,
      requireNativeContextBinding: dependencies.requireNativeContextBinding ?? false,
      verifyDelegatedContextBinding: dependencies.verifyDelegatedContextBinding,
      userControl: dependencies.userControl,
      dataLifecycle: dependencies.dataLifecycle,
      sourceEvidence: dependencies.sourceEvidence,
      sessions: dependencies.sessions,
      agentRuntime: dependencies.agentRuntime,
      binding: this.binding,
      notSynced: () => new LocalAgentGatewayNotSynced(),
    });
  }

  exchangeCapability(request: AgentConnectorCapabilityRequest, presentedSecret: string | undefined): AgentConnectorCapabilityResponse {
    const connection = this.binding.authenticateCurrentBinding(request, presentedSecret);
    if (!this.dependencies.capabilityExecution || this.dependencies.nativeCapabilities === undefined)
      return {
        contractVersion: AGENT_CONNECTOR_CONTRACT_VERSION,
        outcome: this.dependencies.capabilityExecution ? 'REJECTED' : 'UNSUPPORTED',
        detailCode: this.dependencies.capabilityExecution ? 'CAPABILITY_SERVICE_UNAVAILABLE' : 'CAPABILITY_EXECUTION_UNSUPPORTED',
        requestId: null,
        executionId: null,
        problemId: null,
        revision: null,
        result: null,
        renderedText: null,
      };
    return this.dependencies.nativeCapabilities.exchange(request, connection.agentRegistrationId);
  }

  status(): AgentConnectorStatusResponse {
    return this.dependencies.status();
  }

  bootstrap(request: AgentConnectorBootstrapRequest): Promise<AgentConnectorBootstrapResponse> {
    return this.binding.bootstrap(request);
  }

  sessionEnded(request: AgentConnectorSessionEndedRequest): AgentConnectorSessionEndedResponse {
    return this.binding.sessionEnded(request);
  }

  exchangePreflight(request: AgentConnectorPreflightRequest, presentedSecret: string | undefined): Promise<AgentConnectorPreflightResponse> {
    return this.ingress.preflight(request, presentedSecret);
  }

  async exchangeEvent(envelope: AgentConnectorEventEnvelope, presentedSecret: string | undefined): Promise<AgentConnectorAcceptance> {
    const accepted = await this.ingress.accept(envelope, presentedSecret);
    if (accepted.outcome === 'NO_CHANGE_IDEMPOTENT') this.dependencies.nativeCapabilities?.requests.wake();
    return accepted;
  }

  deliverContext(
    request: AgentConnectorContextDeliveryRequest,
    presentedSecret: string | undefined,
    signal: AbortSignal,
  ): Promise<AgentConnectorContextDeliveryResponse> {
    return this.context.deliver(request, presentedSecret, signal);
  }

  replayContext(request: AgentConnectorContextReplayRequest, presentedSecret: string | undefined): Promise<AgentConnectorContextDeliveryResponse> {
    return this.context.replay(request, presentedSecret);
  }

  requestRunContext(
    request: AgentConnectorRunContextRequest,
    presentedSecret: string | undefined,
    signal: AbortSignal,
  ): Promise<AgentConnectorRunContextResponse> {
    return this.context.requestRunContext(request, presentedSecret, signal);
  }

  observeRunBoundary(request: AgentConnectorRunBoundaryRequest, presentedSecret: string | undefined): AgentConnectorRunBoundaryResponse {
    const result = this.ingress.observeRunBoundary(request, presentedSecret);
    this.dependencies.nativeCapabilities?.requests.wake();
    return result;
  }

  reportContextHandoff(request: AgentConnectorContextHandoffRequest, presentedSecret: string | undefined): AgentConnectorContextHandoffResponse {
    return this.ingress.reportContextHandoff(request, presentedSecret);
  }

  isNativeSessionActive(input: Parameters<AgentConnectorBinding['isNativeSessionActive']>[0]): boolean {
    return this.binding.isNativeSessionActive(input);
  }

  rebindAgent(agentRegistrationId: string, onCommit?: () => void): Promise<void> {
    return this.binding.rebindAgent(agentRegistrationId, onCommit);
  }

  authenticateCurrentBinding(identity: Parameters<AgentConnectorBinding['authenticateCurrentBinding']>[0], presentedSecret: string | undefined) {
    return this.binding.authenticateCurrentBinding(identity, presentedSecret);
  }
}
