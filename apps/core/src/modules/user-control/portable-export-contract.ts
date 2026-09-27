import type { ModelAdapterKind } from './user-control-contract.js';

/** The non-secret UserControl facts allowed in a portable archive. */
export interface PortableUserControlUser {
  readonly userId: string;
  readonly locale: 'zh' | 'en' | null;
  readonly onboardingStep: string;
  readonly createdAtMs: number;
  readonly updatedAtMs: number;
}

export interface PortableModelProfileCandidate {
  readonly profileId: string;
  readonly modelRole: 'LLM' | 'EMBEDDING' | 'RERANKER';
  readonly adapterKind: ModelAdapterKind;
  readonly endpointUrl: string;
  readonly modelId: string;
  readonly destinationJsonUtf8: string;
  readonly limitsJsonUtf8: string;
  readonly createdAtMs: number;
  readonly updatedAtMs: number;
}

/** Only the coordinator can consume this fact, and it never enters archive records. */
export interface PortableAgentRegistrationFact {
  readonly agentRegistrationId: string;
  readonly agentType: string;
}

/** Snapshot-only seam: credentials and bindings never cross it. */
export interface UserControlPortableExportReadPort {
  user(): PortableUserControlUser;
  modelProfileCandidates(): Iterable<PortableModelProfileCandidate>;
  agentRegistrationFacts(): Iterable<PortableAgentRegistrationFact>;
}
