import {
  CONNECTOR_CONTRACT_VERSION,
  type BootstrapHandshakeRequest,
  type BootstrapHandshakeResponse,
  type ConnectorAcceptance,
  type ConnectorEventEnvelope,
  type ConnectorStatusResponse,
  type ContextDeliveryRequest,
  type ContextDeliveryResponse,
  type ContextReplayRequest,
  type ExchangeHandshakeRequest,
  type ExchangeHandshakeResponse,
  type ExchangePreflightRequest,
  type ExchangePreflightResponse,
  type SessionEndedRequest,
  type SessionEndedResponse,
} from '@sapilume/contracts/connector-contract';
import type { SqliteDatabase } from '../sqlite/database.js';
import type { AgentRuntime } from '../../modules/agent-runtime/agent-runtime.js';
import type { SourceEvidence } from '../../modules/source-evidence/source-evidence.js';
import {
  AgentAdapterDescriptorSchema,
  CODEX_AGENT_TYPE,
  type AgentAdapterDescriptor,
} from '../../modules/user-control/agent-catalog.js';
import type { UserControl } from '../../modules/user-control/user-control.js';
import type { SecureCredentialStore } from '../../platform/platform-adapter.js';
import type {
  AgentProvider,
  AgentProviderObservation,
} from '../../gateway/local-agent-gateway/agent-provider-registry.js';
import type {
  AgentSessionStore,
  GatewayDataLifecyclePort,
} from '../../gateway/local-agent-gateway/gateway-ports.js';
import { LocalAgentGatewayNotSynced } from '../../gateway/local-agent-gateway/local-agent-gateway-contract.js';
import {
  CODEX_PLUGIN_NOT_PROBED,
  CODEX_COMPATIBILITY_POLICY,
  classifyCodexDetection,
  codexObservedState,
  codexProviderIntegration,
  type CodexInstallationProbe,
  type CodexPluginProbe,
  type CodexPluginStatus,
  type CodexProbeResult,
  type CodexProbes,
  type CodexSurfaceProbe,
} from './codex-observation.js';
import { CodexV13Binding } from './codex-v13-binding.js';
import { CodexV13ContextExchange } from './codex-v13-context-exchange.js';
import { CodexV13Ingress } from './codex-v13-ingress.js';
import { CodexV13StatusAdapter } from './codex-v13-status-adapter.js';
import { CODEX_GAP_ISSUE_OBJECT_KEYS } from './codex-support-identity.js';

const ABSENT_SURFACE: CodexSurfaceProbe = { version: null, error: null };

function failedDetection(message: string): CodexProbeResult {
  return {
    cli: { ...ABSENT_SURFACE, error: message },
    desktop: { ...ABSENT_SURFACE, error: message },
    ideExtensionDetected: false,
    ideExtensionError: message,
    codexInstallationId: null,
    codexInstallationIdError: message,
  };
}

export interface CodexAgentAdapterDependencies {
  readonly probes: Partial<CodexProbes>;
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
}

/**
 * The complete Codex adapter seam. Codex v13 wire, binding, live capture,
 * Context exchange and probe interpretation stay behind this one interface.
 */
export class CodexAgentAdapter implements AgentProvider {
  private readonly adapterDescriptor = AgentAdapterDescriptorSchema.parse({
    agentType: CODEX_AGENT_TYPE,
    surfaceId: 'tui',
    contractVersion: String(CONNECTOR_CONTRACT_VERSION),
    gapIssueObjectKeys: CODEX_GAP_ISSUE_OBJECT_KEYS,
  });
  private observation: AgentProviderObservation | null = null;
  private readonly binding: CodexV13Binding;
  private readonly ingress: CodexV13Ingress;
  private readonly contextExchange: CodexV13ContextExchange;
  private readonly statusAdapter: CodexV13StatusAdapter;

  constructor(private readonly dependencies: CodexAgentAdapterDependencies) {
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
    this.binding = new CodexV13Binding({
      userControl: dependencies.userControl,
      sessions: dependencies.sessions,
      credentials: dependencies.credentials,
      bindingCredentialAccount: dependencies.bindingCredentialAccount,
      observeHistorySession: dependencies.observeHistorySession,
      database: dependencies.database,
      pluginDefinitionDigest: () => this.requireObservation().definitionDigest,
      purgeClosedTurnRuntimeState,
    });
    this.ingress = new CodexV13Ingress({
      userControl: dependencies.userControl,
      sessions: dependencies.sessions,
      dataLifecycle: dependencies.dataLifecycle,
      sourceEvidence: dependencies.sourceEvidence,
      limits: dependencies.limits,
      binding: this.binding,
    });
    this.contextExchange = new CodexV13ContextExchange({
      userControl: dependencies.userControl,
      dataLifecycle: dependencies.dataLifecycle,
      sourceEvidence: dependencies.sourceEvidence,
      sessions: dependencies.sessions,
      agentRuntime: dependencies.agentRuntime,
      authenticateBinding: (agentRegistrationId, installationId, secret) => {
        this.binding.authenticateBinding(agentRegistrationId, installationId, secret);
      },
      ensureOpenSession: (agentRegistrationId, installationId, nativeSessionId) =>
        this.binding.ensureOpenSession(agentRegistrationId, installationId, nativeSessionId),
      notSynced: () => new LocalAgentGatewayNotSynced(),
    });
    this.statusAdapter = new CodexV13StatusAdapter({
      observation: () => this.requireObservation(),
      userControl: dependencies.userControl,
      sessions: dependencies.sessions,
    });
  }

  descriptor(): AgentAdapterDescriptor {
    return this.adapterDescriptor;
  }

  async observe(): Promise<AgentProviderObservation> {
    const [detection, plugin] = await Promise.all([
      this.probeInstallation(this.dependencies.probes.installation),
      this.probePlugin(this.dependencies.probes.plugin),
    ]);
    const usable =
      detection.codexInstallationIdError === null &&
      classifyCodexDetection(detection, CODEX_COMPATIBILITY_POLICY).usable;
    const observation: AgentProviderObservation = {
      usable,
      installationId: detection.codexInstallationId,
      installationIdError: detection.codexInstallationIdError,
      definitionDigest: plugin.definitionDigest,
      integration: { kind: 'codex-v13', detection, plugin },
      connection: (link) =>
        codexObservedState(detection, plugin, CODEX_COMPATIBILITY_POLICY, link),
    };
    codexProviderIntegration(observation);
    return observation;
  }

  commitObservation(observation: AgentProviderObservation): void {
    this.observation = observation;
  }

  currentObservation(): AgentProviderObservation {
    return this.requireObservation();
  }

  rebindAgent(agentRegistrationId: string, onCommit?: () => void): Promise<void> {
    return this.binding.rebindAgent(agentRegistrationId, onCommit);
  }

  connectorStatus(): ConnectorStatusResponse {
    return this.statusAdapter.status();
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
    codexInstallationId: string,
    presentedSecret: string | undefined,
  ): { agentRegistrationId: string; preference: 'enabled' | 'disabled' } {
    return this.binding.authenticateCognitionBinding(codexInstallationId, presentedSecret);
  }

  private requireObservation(): AgentProviderObservation {
    if (this.observation === null) throw new LocalAgentGatewayNotSynced();
    return this.observation;
  }

  private async probeInstallation(
    probe: CodexInstallationProbe | undefined,
  ): Promise<CodexProbeResult> {
    if (probe === undefined) {
      return failedDetection('no installation probe registered for codex');
    }
    try {
      return await probe.probeCodex();
    } catch (error) {
      return failedDetection(error instanceof Error ? error.message : String(error));
    }
  }

  private async probePlugin(
    probe: CodexPluginProbe | undefined,
  ): Promise<CodexPluginStatus> {
    if (probe === undefined) {
      return { ...CODEX_PLUGIN_NOT_PROBED, error: 'no plugin probe registered for codex' };
    }
    try {
      return await probe.probeCodexPlugin();
    } catch (error) {
      return {
        ...CODEX_PLUGIN_NOT_PROBED,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }
}
