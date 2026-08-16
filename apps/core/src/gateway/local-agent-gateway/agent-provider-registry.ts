import type { AgentTypeId } from '../../modules/user-control/user-control-contract.js';
import {
  AgentAdapterDescriptorSchema,
  SUPPORTED_AGENT_CATALOG,
  type AgentAdapterDescriptor,
  type SupportedAgentCatalog,
  type SupportedAgentDescriptor,
} from '../../modules/user-control/agent-catalog.js';
import type { AgentObservedState } from './agent-connection-contract.js';
import type { AgentSessionRecord } from './agent-session-store.js';
import type { LocalAgentBinding } from '../../modules/user-control/user-control-contract.js';
import type { AgentConnectorPort } from './agent-connector-port.js';

export interface AgentProviderLink {
  readonly binding: LocalAgentBinding | null;
  readonly session: AgentSessionRecord | null;
}

export interface AgentProviderObservation {
  readonly usable: boolean;
  readonly installationId: string | null;
  readonly installationIdError: string | null;
  readonly definitionDigest: string | null;
  readonly integration: unknown | null;
  connection(link: AgentProviderLink): AgentObservedState;
}

export interface AgentProvider {
  descriptor(): AgentAdapterDescriptor;
  observe(): Promise<AgentProviderObservation>;
  commitObservation(observation: AgentProviderObservation): void;
  currentObservation(): AgentProviderObservation;
  connectorPort(): AgentConnectorPort;
  rebindAgent(agentRegistrationId: string, onCommit?: () => void): Promise<void>;
}

export interface RegisteredAgentProvider {
  readonly provider: AgentProvider;
  readonly descriptor: AgentAdapterDescriptor;
}

export class AgentProviderRegistry {
  private readonly providers: ReadonlyMap<AgentTypeId, RegisteredAgentProvider>;

  constructor(
    providers: readonly AgentProvider[],
    private readonly catalog: SupportedAgentCatalog = SUPPORTED_AGENT_CATALOG,
  ) {
    const entries = new Map<AgentTypeId, RegisteredAgentProvider>();
    for (const provider of providers) {
      const descriptor = AgentAdapterDescriptorSchema.parse(provider.descriptor());
      const supported = catalog.descriptor(descriptor.agentType);
      if (supported === null) {
        throw new Error(`AGENT_PROVIDER_NOT_IN_CATALOG: ${descriptor.agentType}`);
      }
      const supportedSurface = supported.surfaces.find(
        ({ surfaceId }) => surfaceId === descriptor.surfaceId,
      );
      if (supportedSurface === undefined) {
        throw new Error(
          `AGENT_PROVIDER_SURFACE_NOT_IN_CATALOG: ${descriptor.agentType}/${descriptor.surfaceId}`,
        );
      }
      if (!supportedSurface.evidence.some(
        ({ contractVersion }) => contractVersion === descriptor.contractVersion,
      )) {
        throw new Error(
          `AGENT_PROVIDER_CONTRACT_NOT_EVIDENCED: ${descriptor.agentType}/${descriptor.surfaceId}/${descriptor.contractVersion}`,
        );
      }
      if (entries.has(descriptor.agentType)) {
        throw new Error(`AGENT_PROVIDER_DUPLICATE: ${descriptor.agentType}`);
      }
      entries.set(descriptor.agentType, { provider, descriptor });
    }
    this.providers = entries;
  }

  entries(): readonly RegisteredAgentProvider[] {
    return [...this.providers.values()];
  }

  descriptors(): readonly SupportedAgentDescriptor[] {
    return this.catalog.list();
  }

  resolve(agentType: AgentTypeId): RegisteredAgentProvider | null {
    return this.providers.get(agentType) ?? null;
  }

  connectorFor(agentType: string): AgentConnectorPort | null {
    const provider = this.providers.get(agentType as AgentTypeId)?.provider ?? null;
    return provider === null ? null : provider.connectorPort();
  }
}
