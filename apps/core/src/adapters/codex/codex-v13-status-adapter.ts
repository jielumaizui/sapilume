import {
  AgentConnectionReasonCodeSchema as ConnectorReasonCodeSchema,
  CONNECTOR_CONTRACT_VERSION,
  type ConnectorStatusResponse,
} from '@sapilume/contracts/connector-contract';
import { CODEX_AGENT_TYPE } from '../../modules/user-control/agent-catalog.js';
import type { UserControl } from '../../modules/user-control/user-control.js';
import type { AgentProviderObservation } from '../../gateway/local-agent-gateway/agent-provider-registry.js';
import type { AgentSessionStore } from '../../gateway/local-agent-gateway/gateway-ports.js';
import { codexProviderIntegration } from './codex-observation.js';

export class CodexV13StatusAdapter {
  constructor(
    private readonly dependencies: {
      readonly observation: () => AgentProviderObservation;
      readonly userControl: UserControl;
      readonly sessions: AgentSessionStore;
    },
  ) {}

  status(): ConnectorStatusResponse {
    const observation = this.dependencies.observation();
    const { detection, plugin } = codexProviderIntegration(observation);
    const connection = this.dependencies.userControl.getPrimaryAgentConnection(CODEX_AGENT_TYPE);
    const binding = connection === null
      ? null
      : this.dependencies.userControl.getActiveLocalAgentBinding(
          connection.agentRegistrationId,
        );
    const session = connection === null
      ? null
      : this.dependencies.sessions.findOpen(connection.agentRegistrationId);
    const projected = observation.connection({ binding, session });
    return {
      contractVersion: CONNECTOR_CONTRACT_VERSION,
      agentType: 'codex',
      registration: connection === null
        ? null
        : {
            agentRegistrationId: connection.agentRegistrationId,
            preference: connection.preference,
          },
      observed: {
        state: projected.state,
        reasonCode: projected.reason === null
          ? null
          : ConnectorReasonCodeSchema.parse(projected.reason.code),
        cliVersion: detection.cli.version,
        desktopVersion: detection.desktop.version,
        ideExtensionDetected: detection.ideExtensionDetected,
        pluginInstalled: plugin.pluginInstalled,
        pluginVersion: plugin.installedVersion,
        mcpServerConfigured: plugin.mcpServerConfigured,
      },
      plugin: plugin.error === null
        ? {
            marketplaceRegistered: plugin.marketplaceRegistered,
            installed: plugin.pluginInstalled,
            enabled: plugin.pluginEnabled,
            installedVersion: plugin.installedVersion,
            mcpServerConfigured: plugin.mcpServerConfigured,
          }
        : null,
      binding: binding === null
        ? 'missing'
        : detection.codexInstallationId !== null &&
            binding.agentInstallationId !== detection.codexInstallationId
          ? 'conflict'
          : 'active',
      sessionGeneration: session?.generation ?? null,
    };
  }
}
