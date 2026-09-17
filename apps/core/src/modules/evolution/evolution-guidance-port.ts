import type { OpenAiCompatibleGuidanceProposalAdapter } from '../../adapters/evolution-guidance/openai-compatible-guidance-proposal.js';

export interface EvolutionGuidanceModel {
  readonly adapter: OpenAiCompatibleGuidanceProposalAdapter;
  readonly profileId: string;
  readonly profileGeneration: number;
  readonly destinationFingerprint: string;
  readonly permissionId: string;
  readonly permissionGeneration: number;
  readonly timeoutMs: number;
  readonly stillCurrent: () => boolean;
}

export type EvolutionGuidanceModelResolver = () => Promise<EvolutionGuidanceModel | null>;
