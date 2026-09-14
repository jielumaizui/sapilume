import type { AgentListEntry } from './agent-connection-contract.js';
import { AgentCatalogService } from './agent-catalog-service.js';
import { ConnectorInboxDrainer } from './connector-inbox-drainer.js';
import type { LocalAgentGatewayDependencies } from './local-agent-gateway-dependencies.js';
import { LocalAgentGatewayNotSynced } from './local-agent-gateway-contract.js';
import type { AgentTypeId } from '../../modules/user-control/user-control-contract.js';
import type { AgentConnectorPort } from './agent-connector-port.js';

export type { AgentSessionStore, GatewayDataLifecyclePort } from './gateway-ports.js';
export type { LocalAgentGatewayDependencies } from './local-agent-gateway-dependencies.js';
export {
  AgentBindingInvalid,
  LocalAgentGatewayNotSynced,
} from './local-agent-gateway-contract.js';

/**
 * Shared Agent façade. It owns catalog projection, process-epoch session
 * retirement and accepted-inbox draining; adapter-specific wire behavior is
 * never routed through this module.
 */
export class LocalAgentGateway {
  private readonly catalog: AgentCatalogService;
  private readonly drainer: ConnectorInboxDrainer;

  constructor(private readonly dependencies: LocalAgentGatewayDependencies) {
    this.catalog = new AgentCatalogService({
      userControl: dependencies.userControl,
      providers: dependencies.providers,
      sessions: dependencies.sessions,
      transaction: (operation) => dependencies.database.transaction(operation),
      countOpenConnectorGaps: dependencies.countOpenConnectorGaps,
    });
    this.drainer = new ConnectorInboxDrainer({
      sourceEvidence: dependencies.sourceEvidence,
      userId: () => dependencies.userControl.getState().userId,
      claimLeaseMs: dependencies.claimLeaseMs,
      dataLifecycle: dependencies.dataLifecycle,
      agentRuntime: dependencies.agentRuntime,
      conversationCommitHook: dependencies.conversationCommitHook,
    });
  }

  beginCoreEpoch(): void {
    this.dependencies.agentRuntime.detachAllSessions();
    this.dependencies.sessions.closeAllOpen();
  }

  syncCatalog(options: { initialDeploymentSync: boolean; onCommit?: ((agentTypes: readonly AgentTypeId[]) => void) | undefined }): Promise<void> {
    return this.catalog.syncCatalog(options);
  }

  listAgents(): AgentListEntry[] {
    return this.catalog.listAgents();
  }

  listSessionCatalog(): AgentListEntry[] {
    return this.catalog.listSessionCatalog();
  }

  hasPersistedRegistration(): boolean {
    return this.catalog.hasPersistedRegistration();
  }

  connectorFor(agentType: string): AgentConnectorPort | null {
    return this.dependencies.providers.connectorFor(agentType);
  }

  contextRefreshSurface(agentType: AgentTypeId): 'NONE' | 'EXPLICIT_MCP_TOOL' {
    return this.dependencies.providers.resolve(agentType)?.descriptor.contextRefreshSurface ?? 'NONE';
  }

  drainInboxEvent(inboxId: string): 'committed' | 'discarded' | 'not-found' | 'already-terminal' | 'failed-corrupt' | 'deferred-order' {
    return this.drainer.drainInboxEvent(inboxId);
  }

  drainClaimedInboxEvent(input: { inboxId: string; claimToken: string }): 'committed' | 'discarded' | 'failed-corrupt' {
    return this.drainer.drainClaimedInboxEvent(input);
  }

  async rebindAgent(agentRegistrationId: string, onCommit?: () => void): Promise<void> {
    const connection = this.dependencies.userControl.getAgentConnection(agentRegistrationId);
    const provider = connection === null ? null : (this.dependencies.providers.resolve(connection.agentType)?.provider ?? null);
    if (provider === null) throw new LocalAgentGatewayNotSynced();
    await provider.rebindAgent(agentRegistrationId, onCommit);
    this.retireAgentSession(agentRegistrationId);
  }

  handlePreferenceDisabled(agentRegistrationId: string): void {
    this.retireAgentSession(agentRegistrationId);
  }

  private retireAgentSession(agentRegistrationId: string): void {
    this.dependencies.sessions.closeOpen(agentRegistrationId);
    this.dependencies.agentRuntime.detachSession({
      agentRegistrationId,
      connectorInstallationId: '',
      agentSessionGeneration: 1,
      activeNativeSessionIds: [],
    });
  }
}
