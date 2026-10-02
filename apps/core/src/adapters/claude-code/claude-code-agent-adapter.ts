import { AGENT_CONNECTOR_CONTRACT_VERSION, type AgentConnectorStatusResponse } from '@sapilume/contracts/agent-connector-contract';
import type { SqliteDatabase } from '../sqlite/database.js';
import type { AgentRuntime } from '../../modules/agent-runtime/agent-runtime.js';
import type { SourceEvidence } from '../../modules/source-evidence/source-evidence.js';
import { AgentAdapterDescriptorSchema, CLAUDE_CODE_AGENT_TYPE, type AgentAdapterDescriptor } from '../../modules/user-control/agent-catalog.js';
import type { UserControl } from '../../modules/user-control/user-control.js';
import type { SecureCredentialStore } from '../../platform/platform-adapter.js';
import type { AgentProvider, AgentProviderObservation } from '../../gateway/local-agent-gateway/agent-provider-registry.js';
import type { AgentSessionStore, GatewayDataLifecyclePort } from '../../gateway/local-agent-gateway/gateway-ports.js';
import { LocalAgentGatewayNotSynced } from '../../gateway/local-agent-gateway/local-agent-gateway-contract.js';
import { AgentConnectorService } from '../agent-connector/agent-connector-service.js';
import type { AgentConnectorPort } from '../../gateway/local-agent-gateway/agent-connector-port.js';
import {
  CLAUDE_CODE_COMPATIBILITY_POLICY,
  CLAUDE_CODE_HOOK_NOT_PROBED,
  claudeCodeObservedState,
  claudeCodeProviderIntegration,
  type ClaudeCodeHookStatus,
  type ClaudeCodeProbeResult,
  type ClaudeCodeProbes,
} from './claude-code-observation.js';

const ABSENT_SURFACE = { version: null, error: null } as const;

function failedDetection(message: string): ClaudeCodeProbeResult {
  return { cli: { ...ABSENT_SURFACE, error: message }, installationId: null, installationIdError: message };
}

export interface ClaudeCodeAgentAdapterDependencies {
  readonly probes: Partial<ClaudeCodeProbes>;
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
  readonly limits: { readonly inboxMaxPendingEvents: number; readonly inboxMaxPendingPayloadBytes: number };
  readonly database: SqliteDatabase;
}

/** Claude Code's native Hook/transcript adapter; shared wire state stays in Core owners. */
export class ClaudeCodeAgentAdapter implements AgentProvider {
  private readonly adapterDescriptor = AgentAdapterDescriptorSchema.parse({
    agentType: CLAUDE_CODE_AGENT_TYPE,
    surfaceId: 'tui',
    contractVersion: String(AGENT_CONNECTOR_CONTRACT_VERSION),
    contextRefreshSurface: 'NONE',
    capabilityExecution: false,
    gapIssueObjectKeys: [CLAUDE_CODE_AGENT_TYPE],
  });
  private observation: AgentProviderObservation | null = null;
  private readonly connector: AgentConnectorService;

  constructor(private readonly dependencies: ClaudeCodeAgentAdapterDependencies) {
    const detachRuntimeObservation = (agentRegistrationId: string): void => {
      const session = dependencies.sessions.findOpen(agentRegistrationId);
      dependencies.agentRuntime.detachSession({
        agentRegistrationId,
        connectorInstallationId: session?.connectorInstallationId ?? '',
        agentSessionGeneration: session?.generation ?? 1,
        activeNativeSessionIds: session?.activeNativeSessionIds ?? [],
      });
    };
    this.connector = new AgentConnectorService({
      agentType: CLAUDE_CODE_AGENT_TYPE,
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
      integrationDigest: () => this.requireObservation().definitionDigest,
      detachRuntimeObservation,
      status: () => this.statusResponse(),
    });
  }

  descriptor(): AgentAdapterDescriptor {
    return this.adapterDescriptor;
  }

  async observe(): Promise<AgentProviderObservation> {
    const [detection, hooks] = await Promise.all([
      this.probeInstallation(this.dependencies.probes.installation),
      this.probeHooks(this.dependencies.probes.hooks),
    ]);
    const usable = detection.installationIdError === null && detection.cli.version !== null && detection.cli.error === null;
    const observation: AgentProviderObservation = {
      usable,
      installationId: detection.installationId,
      installationIdError: detection.installationIdError,
      definitionDigest: hooks.definitionDigest,
      integration: { kind: 'claude-code-vnext', detection, hooks },
      connection: (link) => claudeCodeObservedState(detection, hooks, CLAUDE_CODE_COMPATIBILITY_POLICY, link),
    };
    claudeCodeProviderIntegration(observation);
    return observation;
  }

  commitObservation(observation: AgentProviderObservation): void {
    this.observation = observation;
  }

  currentObservation(): AgentProviderObservation {
    return this.requireObservation();
  }

  rebindAgent(agentRegistrationId: string, onCommit?: () => void): Promise<void> {
    return this.connector.rebindAgent(agentRegistrationId, onCommit);
  }

  connectorPort(): AgentConnectorPort {
    return this.connector;
  }

  private requireObservation(): AgentProviderObservation {
    if (this.observation === null) throw new LocalAgentGatewayNotSynced();
    return this.observation;
  }

  private statusResponse(): AgentConnectorStatusResponse {
    const observation = this.requireObservation();
    const connection = this.dependencies.userControl.getPrimaryAgentConnection(CLAUDE_CODE_AGENT_TYPE);
    const binding = connection === null ? null : this.dependencies.userControl.getActiveLocalAgentBinding(connection.agentRegistrationId);
    const session = connection === null ? null : this.dependencies.sessions.findOpen(connection.agentRegistrationId);
    const observed = observation.connection({ binding, session });
    return {
      contractVersion: AGENT_CONNECTOR_CONTRACT_VERSION,
      agentType: CLAUDE_CODE_AGENT_TYPE,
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

  private async probeInstallation(probe: ClaudeCodeProbes['installation'] | undefined): Promise<ClaudeCodeProbeResult> {
    if (probe === undefined) return failedDetection('no installation probe registered for claude-code');
    try {
      return await probe.probeClaudeCode();
    } catch (error) {
      return failedDetection(error instanceof Error ? error.message : String(error));
    }
  }

  private async probeHooks(probe: ClaudeCodeProbes['hooks'] | undefined): Promise<ClaudeCodeHookStatus> {
    if (probe === undefined) return { ...CLAUDE_CODE_HOOK_NOT_PROBED, error: 'no hook probe registered for claude-code' };
    try {
      return await probe.probeClaudeCodeHooks();
    } catch (error) {
      return {
        ...CLAUDE_CODE_HOOK_NOT_PROBED,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }
}
