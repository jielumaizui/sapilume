import { workBuddyContextBindingVerifier } from './workbuddy-context-binding.js';
import { AGENT_CONNECTOR_CONTRACT_VERSION, type AgentConnectorStatusResponse } from '@sapilume/contracts/agent-connector-contract';
import type { SqliteDatabase } from '../sqlite/database.js';
import type { AgentRuntime } from '../../modules/agent-runtime/agent-runtime.js';
import type { SourceEvidence } from '../../modules/source-evidence/source-evidence.js';
import { AgentAdapterDescriptorSchema, WORKBUDDY_AGENT_TYPE, type AgentAdapterDescriptor } from '../../modules/user-control/agent-catalog.js';
import type { UserControl } from '../../modules/user-control/user-control.js';
import type { SecureCredentialStore } from '../../platform/platform-adapter.js';
import type { AgentProvider, AgentProviderObservation } from '../../gateway/local-agent-gateway/agent-provider-registry.js';
import type { AgentSessionStore, GatewayDataLifecyclePort } from '../../gateway/local-agent-gateway/gateway-ports.js';
import { LocalAgentGatewayNotSynced } from '../../gateway/local-agent-gateway/local-agent-gateway-contract.js';
import { AgentConnectorService } from '../agent-connector/agent-connector-service.js';
import type { AgentConnectorPort } from '../../gateway/local-agent-gateway/agent-connector-port.js';
import {
  WORKBUDDY_HOOK_NOT_PROBED,
  workBuddyObservedState,
  workBuddyProviderIntegration,
  type WorkBuddyHookStatus,
  type WorkBuddyProbeResult,
  type WorkBuddyProbes,
} from './workbuddy-observation.js';

const ABSENT_SURFACE = { version: null, error: null } as const;

function failedDetection(message: string): WorkBuddyProbeResult {
  return { desktop: { ...ABSENT_SURFACE, error: message }, installationId: null, installationIdError: message };
}

export interface WorkBuddyAgentAdapterDependencies {
  readonly probes: Partial<WorkBuddyProbes>;
  readonly profileRoot?: string;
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

/** WorkBuddy's native Hook/transcript adapter; shared wire state stays in Core owners. */
export class WorkBuddyAgentAdapter implements AgentProvider {
  private readonly adapterDescriptor = AgentAdapterDescriptorSchema.parse({
    agentType: WORKBUDDY_AGENT_TYPE,
    surfaceId: 'desktop',
    contractVersion: String(AGENT_CONNECTOR_CONTRACT_VERSION),
    contextRefreshSurface: 'EXPLICIT_MCP_TOOL',
    autoEnableOnFirstDeployment: false,
    capabilityExecution: false,
    gapIssueObjectKeys: [WORKBUDDY_AGENT_TYPE],
  });
  private observation: AgentProviderObservation | null = null;
  private readonly connector: AgentConnectorService;

  constructor(private readonly dependencies: WorkBuddyAgentAdapterDependencies) {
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
      agentType: WORKBUDDY_AGENT_TYPE,
      surfaceId: 'desktop',
      contextRefreshSurface: this.adapterDescriptor.contextRefreshSurface,
      requireNativeContextBinding: true,
      verifyDelegatedContextBinding: dependencies.profileRoot === undefined ? undefined : workBuddyContextBindingVerifier(dependencies.profileRoot),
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
    const usable = detection.installationIdError === null && detection.desktop.version !== null && detection.desktop.error === null;
    const observation: AgentProviderObservation = {
      usable,
      installationId: detection.installationId,
      installationIdError: detection.installationIdError,
      definitionDigest: hooks.definitionDigest,
      integration: { kind: 'workbuddy-vnext', detection, hooks },
      connection: (link) => workBuddyObservedState(detection, hooks, link),
    };
    workBuddyProviderIntegration(observation);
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
    const connection = this.dependencies.userControl.getPrimaryAgentConnection(WORKBUDDY_AGENT_TYPE);
    const binding = connection === null ? null : this.dependencies.userControl.getActiveLocalAgentBinding(connection.agentRegistrationId);
    const session = connection === null ? null : this.dependencies.sessions.findOpen(connection.agentRegistrationId);
    const observed = observation.connection({ binding, session });
    return {
      contractVersion: AGENT_CONNECTOR_CONTRACT_VERSION,
      agentType: WORKBUDDY_AGENT_TYPE,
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

  private async probeInstallation(probe: WorkBuddyProbes['installation'] | undefined): Promise<WorkBuddyProbeResult> {
    if (probe === undefined) return failedDetection('no native installation probe registered for workbuddy');
    try {
      return await probe.probeWorkBuddy();
    } catch (error) {
      return failedDetection(error instanceof Error ? error.message : String(error));
    }
  }

  private async probeHooks(probe: WorkBuddyProbes['hooks'] | undefined): Promise<WorkBuddyHookStatus> {
    if (probe === undefined) return { ...WORKBUDDY_HOOK_NOT_PROBED, error: 'no hook probe registered for workbuddy' };
    try {
      return await probe.probeWorkBuddyHooks();
    } catch (error) {
      return {
        ...WORKBUDDY_HOOK_NOT_PROBED,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }
}
