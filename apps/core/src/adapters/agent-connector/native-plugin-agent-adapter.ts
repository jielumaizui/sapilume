import { AGENT_CONNECTOR_CONTRACT_VERSION, type AgentConnectorStatusResponse } from '@sapilume/contracts/agent-connector-contract';
import type { AgentConnectorPort } from '../../gateway/local-agent-gateway/agent-connector-port.js';
import type { AgentProvider, AgentProviderObservation } from '../../gateway/local-agent-gateway/agent-provider-registry.js';
import type { AgentSessionStore, GatewayDataLifecyclePort } from '../../gateway/local-agent-gateway/gateway-ports.js';
import { LocalAgentGatewayNotSynced } from '../../gateway/local-agent-gateway/local-agent-gateway-contract.js';
import type { AgentRuntime } from '../../modules/agent-runtime/agent-runtime.js';
import type { SourceEvidence } from '../../modules/source-evidence/source-evidence.js';
import { type AgentAdapterDescriptor, AgentAdapterDescriptorSchema } from '../../modules/user-control/agent-catalog.js';
import type { UserControl } from '../../modules/user-control/user-control.js';
import type { AgentTypeId } from '../../modules/user-control/user-control-contract.js';
import type { SecureCredentialStore } from '../../platform/platform-adapter.js';
import type { SqliteDatabase } from '../sqlite/database.js';
import { AgentConnectorService } from './agent-connector-service.js';

export interface NativePluginAgentAdapterDependencies {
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

/** Connector/session mechanics shared by native plugins; observation truth stays adapter-local. */
export abstract class NativePluginAgentAdapter implements AgentProvider {
  private readonly adapterDescriptor: AgentAdapterDescriptor;
  private observation: AgentProviderObservation | null = null;
  private readonly connector: AgentConnectorService;

  protected constructor(
    protected readonly dependencies: NativePluginAgentAdapterDependencies,
    private readonly identity: { readonly agentType: AgentTypeId; readonly surfaceId: string },
  ) {
    this.adapterDescriptor = AgentAdapterDescriptorSchema.parse({
      ...identity,
      contractVersion: String(AGENT_CONNECTOR_CONTRACT_VERSION),
      contextRefreshSurface: 'NONE',
      capabilityExecution: false,
      gapIssueObjectKeys: [identity.agentType],
    });
    this.connector = new AgentConnectorService({
      ...identity,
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
      expectedInstallationId: () => this.requireObservation().installationId,
      detachRuntimeObservation: (agentRegistrationId) => {
        const session = dependencies.sessions.findOpen(agentRegistrationId);
        dependencies.agentRuntime.detachSession({
          agentRegistrationId,
          connectorInstallationId: session?.connectorInstallationId ?? '',
          agentSessionGeneration: session?.generation ?? 1,
          activeNativeSessionIds: session?.activeNativeSessionIds ?? [],
        });
      },
      status: () => this.statusResponse(),
    });
  }

  abstract observe(): Promise<AgentProviderObservation>;
  descriptor(): AgentAdapterDescriptor {
    return this.adapterDescriptor;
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

  protected requireObservation(): AgentProviderObservation {
    if (this.observation === null) throw new LocalAgentGatewayNotSynced();
    return this.observation;
  }

  private statusResponse(): AgentConnectorStatusResponse {
    const observation = this.requireObservation();
    const connection = this.dependencies.userControl.getPrimaryAgentConnection(this.identity.agentType);
    const binding = connection === null ? null : this.dependencies.userControl.getActiveLocalAgentBinding(connection.agentRegistrationId);
    const session = connection === null ? null : this.dependencies.sessions.findOpen(connection.agentRegistrationId);
    const observed = observation.connection({ binding, session });
    return {
      contractVersion: AGENT_CONNECTOR_CONTRACT_VERSION,
      agentType: this.identity.agentType,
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
          : observation.installationId === null || binding.agentInstallationId !== observation.installationId
            ? 'conflict'
            : 'active',
      sessionGeneration: session?.generation ?? null,
    };
  }
}
