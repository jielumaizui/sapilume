import type { SupportedAgentType } from '../../modules/user-control/user-control-contract.js';

/** Agent surfaces with a real Hook/Plugin接入面 in P1 (detailed design §7). */
export type SupportedAgentSurface = 'cli' | 'desktop';

/**
 * One SupportedAgentCatalog entry: an agent type Sapilume has a production
 * Connector for. Catalog membership is the only way an agent appears in the
 * Control Center; other installed agents are ignored by construction.
 */
export interface SupportedAgentDescriptor {
  readonly agentType: SupportedAgentType;
  readonly displayName: string;
  readonly supportedSurfaces: readonly SupportedAgentSurface[];
  /**
   * Oldest Codex version whose Hook/Plugin/MCP surface Sapilume relies on.
   * 0.142.0 is the version verified on the 2026-08-04 reference machine;
   * older versions are reported INCOMPATIBLE instead of being assumed to work.
   */
  readonly minSupportedVersion: string;
  /** Version rendered into the Sapilume plugin manifest by the installer. */
  readonly expectedPluginVersion: string;
}

export const CODEX_AGENT_DESCRIPTOR: SupportedAgentDescriptor = {
  agentType: 'codex',
  displayName: 'Codex',
  supportedSurfaces: ['cli', 'desktop'],
  minSupportedVersion: '0.142.0',
  expectedPluginVersion: '0.1.0',
};

export const SUPPORTED_AGENT_CATALOG: readonly SupportedAgentDescriptor[] = [
  CODEX_AGENT_DESCRIPTOR,
];
