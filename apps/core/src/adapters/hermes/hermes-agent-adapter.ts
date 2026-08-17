import {
  AGENT_CONNECTOR_CONTRACT_VERSION,
  type AgentConnectorStatusResponse,
} from '@sapilume/contracts/agent-connector-contract';
import type { SqliteDatabase } from '../sqlite/database.js';
import type { AgentRuntime } from '../../modules/agent-runtime/agent-runtime.js';
import type { SourceEvidence } from '../../modules/source-evidence/source-evidence.js';
import {
  AgentAdapterDescriptorSchema,
  HERMES_AGENT_TYPE,
  type AgentAdapterDescriptor,
} from '../../modules/user-control/agent-catalog.js';
import type { UserControl } from '../../modules/user-control/user-control.js';
import type { SecureCredentialStore } from '../../platform/platform-adapter.js';
import type { AgentProvider, AgentProviderObservation } from '../../gateway/local-agent-gateway/agent-provider-registry.js';
import type { AgentSessionStore, GatewayDataLifecyclePort } from '../../gateway/local-agent-gateway/gateway-ports.js';
import { LocalAgentGatewayNotSynced } from '../../gateway/local-agent-gateway/local-agent-gateway-contract.js';
import { AgentConnectorService } from '../agent-connector/agent-connector-service.js';
import type { AgentConnectorPort } from '../../gateway/local-agent-gateway/agent-connector-port.js';
import {
  HERMES_COMPATIBILITY_POLICY,
  HERMES_PLUGIN_NOT_PROBED,
  hermesObservedState,
  hermesProviderIntegration,
  type HermesPluginStatus,
  type HermesProbeResult,
  type HermesProbes,
} from './hermes-observation.js';

const ABSENT_SURFACE = { version: null, error: null } as const;

function failedDetection(message: string): HermesProbeResult {
  return { cli: { ...ABSENT_SURFACE, error: message }, installationId: null, installationIdError: message };
}

export interface HermesAgentAdapterDependencies {
  readonly probes: Partial<HermesProbes>;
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

/** Hermes' native-plugin/session-export adapter; every durable owner remains in Core. */
export class HermesAgentAdapter implements AgentProvider {
  private readonly adapterDescriptor = AgentAdapterDescriptorSchema.parse({
    agentType: HERMES_AGENT_TYPE,
    surfaceId: 'tui',
    contractVersion: String(AGENT_CONNECTOR_CONTRACT_VERSION),
    gapIssueObjectKeys: [HERMES_AGENT_TYPE],
  });
  private observation: AgentProviderObservation | null = null;
  private readonly connector: AgentConnectorService;

  constructor(private readonly dependencies: HermesAgentAdapterDependencies) {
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
    this.connector = new AgentConnectorService({
      agentType: HERMES_AGENT_TYPE,
      surfaceId: 'tui',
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
      purgeClosedTurnRuntimeState,
      status: () => this.statusResponse(),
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
    const usable = detection.installationIdError === null && detection.cli.version !== null && detection.cli.error === null;
    const observation: AgentProviderObservation = {
      usable,
      installationId: detection.installationId,
      installationIdError: detection.installationIdError,
      definitionDigest: plugin.definitionDigest,
      integration: { kind: 'hermes-native-plugin', detection, plugin },
      connection: (link) => hermesObservedState(detection, plugin, HERMES_COMPATIBILITY_POLICY, link),
    };
    hermesProviderIntegration(observation);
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
    const connection = this.dependencies.userControl.getPrimaryAgentConnection(HERMES_AGENT_TYPE);
    const binding = connection === null ? null : this.dependencies.userControl.getActiveLocalAgentBinding(connection.agentRegistrationId);
    const session = connection === null ? null : this.dependencies.sessions.findOpen(connection.agentRegistrationId);
    const observed = observation.connection({ binding, session });
    return {
      contractVersion: AGENT_CONNECTOR_CONTRACT_VERSION,
      agentType: HERMES_AGENT_TYPE,
      registration: connection === null ? null : {
        agentRegistrationId: connection.agentRegistrationId,
        preference: connection.preference,
      },
      state: observed.state,
      reasonCode: observed.reason?.code ?? null,
      binding: binding === null
        ? 'missing'
        : observation.installationId === null || binding.agentInstallationId !== observation.installationId
          ? 'conflict'
          : 'active',
      sessionGeneration: session?.generation ?? null,
    };
  }

  private async probeInstallation(probe: HermesProbes['installation'] | undefined): Promise<HermesProbeResult> {
    if (probe === undefined) return failedDetection('no installation probe registered for hermes');
    try {
      return await probe.probeHermes();
    } catch (error) {
      return failedDetection(error instanceof Error ? error.message : String(error));
    }
  }

  private async probePlugin(probe: HermesProbes['plugin'] | undefined): Promise<HermesPluginStatus> {
    if (probe === undefined) return { ...HERMES_PLUGIN_NOT_PROBED, error: 'no plugin probe registered for hermes' };
    try {
      return await probe.probeHermesPlugin();
    } catch (error) {
      return {
        ...HERMES_PLUGIN_NOT_PROBED,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }
}
