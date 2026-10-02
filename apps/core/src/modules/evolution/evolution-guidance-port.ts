import type { GuidanceJsonProposalAdapter } from '../../adapters/evolution-guidance/guidance-json-proposal.js';

export interface EvolutionGuidanceModel {
  readonly adapter: GuidanceJsonProposalAdapter;
  readonly profileId: string;
  readonly profileGeneration: number;
  readonly destinationFingerprint: string;
  readonly permissionId: string;
  readonly permissionGeneration: number;
  readonly timeoutMs: number;
  readonly stillCurrent: () => boolean;
  readonly inputPermissions?: readonly import('../data-lifecycle/model-input-permission.js').ModelInputPermission[];
}

export type EvolutionGuidanceModelResolver = (sourceIds: readonly string[]) => Promise<EvolutionGuidanceModel | null>;
