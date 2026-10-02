import {
  AGENT_CONNECTOR_CONTRACT_VERSION,
  agentConnectorCapabilityFingerprint,
  type AgentConnectorStatusResponse,
} from '@sapilume/contracts/agent-connector-contract';
import type { SqliteDatabase } from '../sqlite/database.js';
import type { AgentRuntime } from '../../modules/agent-runtime/agent-runtime.js';
import type { SourceEvidence } from '../../modules/source-evidence/source-evidence.js';
import { AgentAdapterDescriptorSchema, CODEX_AGENT_TYPE, type AgentAdapterDescriptor } from '../../modules/user-control/agent-catalog.js';
import type { UserControl } from '../../modules/user-control/user-control.js';
import type { SecureCredentialStore } from '../../platform/platform-adapter.js';
import type { AgentProvider, AgentProviderObservation } from '../../gateway/local-agent-gateway/agent-provider-registry.js';
import type { AgentSessionStore, GatewayDataLifecyclePort } from '../../gateway/local-agent-gateway/gateway-ports.js';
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
import { CODEX_GAP_ISSUE_OBJECT_KEYS } from './codex-support-identity.js';
import { AgentConnectorService } from '../agent-connector/agent-connector-service.js';
import type { AgentConnectorPort } from '../../gateway/local-agent-gateway/agent-connector-port.js';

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
  readonly nativeCapabilities?: import('../../application/native-capability-commands.js').NativeCapabilityCommands;
}

/**
 * The complete Codex adapter seam. Its native hooks normalize at the shared
 * Agent connector port; process observation and probing remain Codex-local.
 */
export class CodexAgentAdapter implements AgentProvider {
  private readonly adapterDescriptor = AgentAdapterDescriptorSchema.parse({
    agentType: CODEX_AGENT_TYPE,
    surfaceId: 'tui',
    contractVersion: String(AGENT_CONNECTOR_CONTRACT_VERSION),
    contextRefreshSurface: 'EXPLICIT_MCP_TOOL',
    capabilityExecution: true,
    gapIssueObjectKeys: CODEX_GAP_ISSUE_OBJECT_KEYS,
  });
  private observation: AgentProviderObservation | null = null;
  private readonly vNextConnector: AgentConnectorService;

  constructor(private readonly dependencies: CodexAgentAdapterDependencies) {
    const detachRuntimeObservation = (agentRegistrationId: string): void => {
      const session = dependencies.sessions.findOpen(agentRegistrationId);
      dependencies.agentRuntime.detachSession({
        agentRegistrationId,
        connectorInstallationId: session?.connectorInstallationId ?? '',
        agentSessionGeneration: session?.generation ?? 1,
        activeNativeSessionIds: session?.activeNativeSessionIds ?? [],
      });
    };
    this.vNextConnector = new AgentConnectorService({
      agentType: CODEX_AGENT_TYPE,
      surfaceId: 'tui',
      contextRefreshSurface: this.adapterDescriptor.contextRefreshSurface,
      capabilityExecution: this.adapterDescriptor.capabilityExecution,
      userControl: dependencies.userControl,
      sessions: dependencies.sessions,
      credentials: dependencies.credentials,
      bindingCredentialAccount: dependencies.bindingCredentialAccount,
      observeHistorySession: dependencies.observeHistorySession,
      sourceEvidence: dependencies.sourceEvidence,
      agentRuntime: dependencies.agentRuntime,
      dataLifecycle: dependencies.dataLifecycle,
      limits: dependencies.limits,
      database: dependencies.database,
      ...(dependencies.nativeCapabilities === undefined ? {} : { nativeCapabilities: dependencies.nativeCapabilities }),
      integrationDigest: () => this.requireObservation().definitionDigest,
      detachRuntimeObservation,
      status: () => this.vNextStatus(),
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
    const usable = detection.codexInstallationIdError === null && classifyCodexDetection(detection, CODEX_COMPATIBILITY_POLICY).usable;
    const observation: AgentProviderObservation = {
      usable,
      installationId: detection.codexInstallationId,
      installationIdError: detection.codexInstallationIdError,
      definitionDigest: plugin.definitionDigest,
      integration: { kind: 'codex-vnext', detection, plugin },
      connection: (link) => codexObservedState(detection, plugin, CODEX_COMPATIBILITY_POLICY, link),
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
    return this.vNextConnector.rebindAgent(agentRegistrationId, onCommit);
  }

  connectorPort(): AgentConnectorPort {
    return this.vNextConnector;
  }

  /** Codex-only host-exit observer delegates closure to the shared protocol owner. */
  handleExtensionSessionEnded(input: { readonly connectorInstallationId: string; readonly nativeSessionId: string; readonly reason: string }) {
    return this.vNextConnector.sessionEnded({
      ...this.vNextIdentity(input.connectorInstallationId),
      nativeSessionId: input.nativeSessionId,
      reason: input.reason,
    });
  }

  isExtensionNativeSessionActive(input: { readonly connectorInstallationId: string; readonly nativeSessionId: string }): boolean {
    return this.vNextConnector.isNativeSessionActive({
      ...this.vNextIdentity(input.connectorInstallationId),
      nativeSessionId: input.nativeSessionId,
    });
  }

  authenticateExtensionCognitionBinding(
    connectorInstallationId: string,
    presentedSecret: string | undefined,
  ): { agentRegistrationId: string; preference: 'enabled' | 'disabled' } {
    return this.vNextConnector.authenticateCurrentBinding(this.vNextIdentity(connectorInstallationId), presentedSecret);
  }

  private requireObservation(): AgentProviderObservation {
    if (this.observation === null) throw new LocalAgentGatewayNotSynced();
    return this.observation;
  }

  private vNextStatus(): AgentConnectorStatusResponse {
    const observation = this.requireObservation();
    const connection = this.dependencies.userControl.getPrimaryAgentConnection(CODEX_AGENT_TYPE);
    const binding = connection === null ? null : this.dependencies.userControl.getActiveLocalAgentBinding(connection.agentRegistrationId);
    const session = connection === null ? null : this.dependencies.sessions.findOpen(connection.agentRegistrationId);
    const observed = observation.connection({ binding, session });
    return {
      contractVersion: AGENT_CONNECTOR_CONTRACT_VERSION,
      agentType: CODEX_AGENT_TYPE,
      registration:
        connection === null
          ? null
          : {
              agentRegistrationId: connection.agentRegistrationId,
              preference: connection.preference,
            },
      state: observed.state,
      reasonCode: observed.reason?.code ?? null,
      binding:
        binding === null
          ? 'missing'
          : observation.installationId !== null && binding.agentInstallationId !== observation.installationId
            ? 'conflict'
            : 'active',
      sessionGeneration: session?.generation ?? null,
    };
  }

  private vNextIdentity(connectorInstallationId: string) {
    return {
      agentType: CODEX_AGENT_TYPE,
      surfaceId: 'tui',
      connectorInstallationId,
      capabilityFingerprint: agentConnectorCapabilityFingerprint({
        agentType: CODEX_AGENT_TYPE,
        surfaceId: 'tui',
      }),
    } as const;
  }

  private async probeInstallation(probe: CodexInstallationProbe | undefined): Promise<CodexProbeResult> {
    if (probe === undefined) {
      return failedDetection('no installation probe registered for codex');
    }
    try {
      return await probe.probeCodex();
    } catch (error) {
      return failedDetection(error instanceof Error ? error.message : String(error));
    }
  }

  private async probePlugin(probe: CodexPluginProbe | undefined): Promise<CodexPluginStatus> {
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
