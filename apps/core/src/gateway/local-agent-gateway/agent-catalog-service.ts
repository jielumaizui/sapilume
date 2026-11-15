import type { AgentListEntry } from './agent-connection-contract.js';
import type { AgentProviderRegistry } from './agent-provider-registry.js';
import type { AgentSessionStore } from './gateway-ports.js';
import { LocalAgentGatewayNotSynced } from './local-agent-gateway-contract.js';
import type { UserControl } from '../../modules/user-control/user-control.js';
import type { AgentTypeId } from '../../modules/user-control/user-control-contract.js';
import { agentAdapterIdentity } from '../../modules/user-control/agent-catalog.js';

export class AgentCatalogService {
  private syncTail: Promise<void> = Promise.resolve();

  constructor(
    private readonly dependencies: {
      readonly userControl: UserControl;
      readonly providers: AgentProviderRegistry;
      readonly sessions: AgentSessionStore;
      readonly transaction: <T>(operation: () => T) => T;
      readonly countOpenConnectorGaps: (objectKeys: readonly string[]) => number;
    },
  ) {}

  syncCatalog(options: { initialDeploymentSync: boolean; onCommit?: ((agentTypes: readonly AgentTypeId[]) => void) | undefined }): Promise<void> {
    const current = this.syncTail.then(() => this.performSyncCatalog(options));
    this.syncTail = current.catch(() => {});
    return current;
  }

  private async performSyncCatalog(options: {
    initialDeploymentSync: boolean;
    onCommit?: ((agentTypes: readonly AgentTypeId[]) => void) | undefined;
  }): Promise<void> {
    const observations = await Promise.all(
      this.dependencies.providers.entries().map(async ({ provider, descriptor }) => ({
        provider,
        descriptor,
        observation: await provider.observe(),
      })),
    );
    this.dependencies.transaction(() => {
      for (const { descriptor, observation } of observations) {
        this.dependencies.userControl.registerAgent(
          descriptor.agentType,
          options.initialDeploymentSync && descriptor.autoEnableOnFirstDeployment !== false && observation.usable ? 'enabled' : 'disabled',
        );
      }
      options.onCommit?.(observations.map(({ descriptor }) => descriptor.agentType));
    });
    for (const { provider, observation } of observations) {
      provider.commitObservation(observation);
    }
  }

  listAgents(): AgentListEntry[] {
    return this.dependencies.providers.descriptors().map((descriptor) => {
      const registered = this.dependencies.providers.resolve(descriptor.agentType);
      if (registered === null) {
        return { ...descriptor, provider: null };
      }
      const { provider, descriptor: adapter } = registered;
      const observation = provider.currentObservation();
      const connection = this.dependencies.userControl.getPrimaryAgentConnection(adapter.agentType);
      if (connection === null) {
        throw new LocalAgentGatewayNotSynced();
      }
      return {
        ...descriptor,
        provider: {
          adapter: agentAdapterIdentity(adapter),
          agentRegistrationId: connection.agentRegistrationId,
          preference: connection.preference,
          openGapCount: this.dependencies.countOpenConnectorGaps(adapter.gapIssueObjectKeys),
          observed: observation.connection({
            binding: this.dependencies.userControl.getActiveLocalAgentBinding(connection.agentRegistrationId),
            session: this.dependencies.sessions.findOpen(connection.agentRegistrationId),
          }),
        },
      };
    });
  }

  hasPersistedRegistration(): boolean {
    return this.dependencies.providers
      .entries()
      .some(({ descriptor }) => this.dependencies.userControl.getPrimaryAgentConnection(descriptor.agentType) !== null);
  }

  /**
   * Session projection for an exact fresh lifecycle target. Zero registrations
   * is the only valid pre-sync state; a partial catalog still fails closed.
   */
  listSessionCatalog(): AgentListEntry[] {
    if (this.hasPersistedRegistration()) return this.listAgents();
    return this.dependencies.providers.descriptors().map((descriptor) => ({
      ...descriptor,
      provider: null,
    }));
  }
}
