import { CONNECTOR_CONTRACT_VERSION, type ConnectorStatusResponse } from '@sapilume/contracts/connector-contract';
import type { SupportedAgentType } from '../../modules/user-control/user-control-contract.js';
import type { AgentListEntry } from './agent-connection-contract.js';
import { SUPPORTED_AGENT_CATALOG, type SupportedAgentDescriptor } from './catalog.js';
import type { AgentSessionStore } from './gateway-ports.js';
import {
  LocalAgentGatewayNotSynced,
  PLUGIN_NOT_PROBED,
  classifyDetection,
  observedStateOf,
  type CodexInstallationProbe,
  type CodexPluginProbe,
  type CodexPluginStatus,
  type CodexProbeResult,
  type CodexProbes,
  type CodexSurfaceProbe,
} from './local-agent-gateway-contract.js';
import type { UserControl } from '../../modules/user-control/user-control.js';

export class AgentCatalogService {
  private readonly detections = new Map<SupportedAgentType, CodexProbeResult>();
  private readonly pluginStatuses = new Map<SupportedAgentType, CodexPluginStatus>();

  constructor(
    private readonly dependencies: {
      readonly userControl: UserControl;
      readonly probes: Partial<Record<SupportedAgentType, CodexProbes>>;
      readonly sessions: AgentSessionStore;
      readonly transaction: <T>(operation: () => T) => T;
    },
  ) {}

  async syncCatalog(options: {
    initialDeploymentSync: boolean;
    onCommit?: (() => void) | undefined;
  }): Promise<void> {
    const observations: Array<{
      descriptor: SupportedAgentDescriptor;
      detection: CodexProbeResult;
      pluginStatus: CodexPluginStatus;
      defaultPreference: 'enabled' | 'disabled';
    }> = [];
    for (const descriptor of SUPPORTED_AGENT_CATALOG) {
      const probes = this.dependencies.probes[descriptor.agentType];
      const [detection, pluginStatus] = await Promise.all([
        this.safeProbeInstallation(descriptor, probes?.installation),
        this.safeProbePlugin(descriptor, probes?.plugin),
      ]);
      const usable =
        detection.codexInstallationIdError === null &&
        classifyDetection(detection, descriptor).usable;
      const defaultPreference =
        options.initialDeploymentSync && usable ? 'enabled' : 'disabled';
      observations.push({ descriptor, detection, pluginStatus, defaultPreference });
    }
    this.dependencies.transaction(() => {
      for (const observation of observations) {
        this.dependencies.userControl.registerAgent(
          observation.descriptor.agentType,
          observation.defaultPreference,
        );
      }
      options.onCommit?.();
    });
    // Publish observed memory only after every durable commit participant
    // succeeded; a failed support write cannot leave a half-reprobed view.
    for (const observation of observations) {
      this.detections.set(observation.descriptor.agentType, observation.detection);
      this.pluginStatuses.set(
        observation.descriptor.agentType,
        observation.pluginStatus,
      );
    }
  }

  listAgents(): AgentListEntry[] {
    return SUPPORTED_AGENT_CATALOG.map((descriptor) => {
      const detection = this.detections.get(descriptor.agentType);
      const pluginStatus = this.pluginStatuses.get(descriptor.agentType);
      const connection = this.dependencies.userControl.getPrimaryAgentConnection(
        descriptor.agentType,
      );
      if (detection === undefined || pluginStatus === undefined || connection === null) {
        throw new LocalAgentGatewayNotSynced();
      }
      return {
        agentRegistrationId: connection.agentRegistrationId,
        agentType: descriptor.agentType,
        displayName: descriptor.displayName,
        preference: connection.preference,
        defaultProjectId: connection.defaultProjectId,
        projectMappings: this.dependencies.userControl.listAgentProjectMappings(
          connection.agentRegistrationId,
        ),
        observed: observedStateOf(detection, pluginStatus, descriptor, {
          binding: this.dependencies.userControl.getActiveLocalAgentBinding(
            connection.agentRegistrationId,
          ),
          session: this.dependencies.sessions.findOpen(connection.agentRegistrationId),
        }),
      };
    });
  }

  /** Non-sensitive connector status for the MCP `connector_status` tool. */
  connectorStatus(agentType: SupportedAgentType): ConnectorStatusResponse {
    const descriptor = SUPPORTED_AGENT_CATALOG.find((entry) => entry.agentType === agentType);
    const detection = this.detections.get(agentType);
    const pluginStatus = this.pluginStatuses.get(agentType);
    if (descriptor === undefined || detection === undefined || pluginStatus === undefined) {
      throw new LocalAgentGatewayNotSynced();
    }
    const connection = this.dependencies.userControl.getPrimaryAgentConnection(agentType);
    const binding =
      connection === null
        ? null
        : this.dependencies.userControl.getActiveLocalAgentBinding(
            connection.agentRegistrationId,
          );
    const openSession =
      connection === null
        ? null
        : this.dependencies.sessions.findOpen(connection.agentRegistrationId);
    return {
      contractVersion: CONNECTOR_CONTRACT_VERSION,
      agentType,
      registration:
        connection === null
          ? null
          : {
              agentRegistrationId: connection.agentRegistrationId,
              preference: connection.preference,
            },
      observed: observedStateOf(detection, pluginStatus, descriptor, {
        binding,
        session: openSession,
      }),
      plugin:
        pluginStatus.error === null
          ? {
              marketplaceRegistered: pluginStatus.marketplaceRegistered,
              installed: pluginStatus.pluginInstalled,
              enabled: pluginStatus.pluginEnabled,
              installedVersion: pluginStatus.installedVersion,
              mcpServerConfigured: pluginStatus.mcpServerConfigured,
            }
          : null,
      binding:
        binding === null
          ? 'missing'
          : detection.codexInstallationId !== null &&
              binding.agentInstallationId !== detection.codexInstallationId
            ? 'conflict'
            : 'active',
      sessionGeneration: openSession?.generation ?? null,
    };
  }

  pluginDefinitionDigest(agentType: SupportedAgentType): string | null {
    return this.pluginStatuses.get(agentType)?.definitionDigest ?? null;
  }

  private async safeProbeInstallation(
    descriptor: SupportedAgentDescriptor,
    probe: CodexInstallationProbe | undefined,
  ): Promise<CodexProbeResult> {
    const absent: CodexSurfaceProbe = { version: null, error: null };
    if (probe === undefined) {
      const error = `no installation probe registered for ${descriptor.agentType}`;
      return {
        cli: { ...absent, error },
        desktop: { ...absent, error },
        ideExtensionDetected: false,
        ideExtensionError: error,
        codexInstallationId: null,
        codexInstallationIdError: `no installation probe registered for ${descriptor.agentType}`,
      };
    }
    try {
      return await probe.probeCodex();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return {
        cli: { ...absent, error: message },
        desktop: { ...absent, error: message },
        ideExtensionDetected: false,
        ideExtensionError: message,
        codexInstallationId: null,
        codexInstallationIdError: error instanceof Error ? error.message : String(error),
      };
    }
  }

  private async safeProbePlugin(
    descriptor: SupportedAgentDescriptor,
    probe: CodexPluginProbe | undefined,
  ): Promise<CodexPluginStatus> {
    if (probe === undefined) {
      return {
        ...PLUGIN_NOT_PROBED,
        error: `no plugin probe registered for ${descriptor.agentType}`,
      };
    }
    try {
      return await probe.probeCodexPlugin();
    } catch (error) {
      return {
        ...PLUGIN_NOT_PROBED,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }
}
