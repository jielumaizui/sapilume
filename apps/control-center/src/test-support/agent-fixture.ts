import type { AgentListEntry, AgentObservedState, ProviderAgentListEntry } from '@sapilume/core/agent-connection-contract';
import { type AgentConnectionPreference, agentTypeId } from '@sapilume/core/user-control-contract';

interface CatalogAgentFixtureInput {
  readonly id: string;
  readonly displayName: string;
  readonly kind?: AgentListEntry['surfaces'][number]['kind'];
  readonly surfaceId?: string;
  readonly evidence?: AgentListEntry['surfaces'][number]['evidence'];
}

export function catalogAgentFixture(input: CatalogAgentFixtureInput): AgentListEntry {
  const surfaceId = input.surfaceId ?? input.kind?.toLowerCase().replace('_', '-') ?? 'tui';
  return {
    agentType: agentTypeId(input.id),
    displayName: input.displayName,
    surfaces: [
      {
        surfaceId,
        kind: input.kind ?? 'TUI',
        evidence: input.evidence ?? [
          {
            productVersionRange: { minimumInclusive: '1.0.0', maximumInclusive: '1.0.0' },
            platform: { os: 'MACOS', arch: 'ARM64', environment: 'NATIVE' },
            contractVersion: null,
            evidenceGrade: 'IMPLEMENTED_VERIFICATION_PENDING',
            limitations: ['FULL_ADAPTER_PENDING'],
          },
        ],
      },
    ],
    provider: null,
  };
}

export function providerAgentFixture(
  input: CatalogAgentFixtureInput & {
    readonly registrationId?: string;
    readonly preference?: AgentConnectionPreference;
    readonly observed?: AgentObservedState;
    readonly openGapCount?: number;
  },
): ProviderAgentListEntry {
  const catalog = catalogAgentFixture(input);
  const surfaceId = catalog.surfaces[0]!.surfaceId;
  return {
    ...catalog,
    provider: {
      adapter: {
        capabilityExecution: catalog.agentType === 'codex',
        agentType: catalog.agentType,
        surfaceId,
        contractVersion: 'test-v1',
      },
      agentRegistrationId: input.registrationId ?? `registration-${input.id}`,
      preference: input.preference ?? 'enabled',
      openGapCount: input.openGapCount ?? 0,
      observed: input.observed ?? {
        state: 'CONNECTED',
        reason: null,
        surfaces: [],
        integration: null,
      },
    },
  };
}
