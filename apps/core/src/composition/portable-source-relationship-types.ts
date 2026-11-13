export type OriginClass = 'AGENT' | 'FILE' | 'VERIFIED_OBSERVATION' | 'USER_COMMAND' | 'WEB' | 'CAPABILITY_OUTPUT' | 'COGNITION_DERIVATION';
export type SourceKind = 'AGENT_CONVERSATION' | 'FILE' | 'VERIFIED_OBSERVATION' | 'USER_COMMAND' | 'WEB' | 'CAPABILITY_OUTPUT';
export type GraphVisitState = 'UNSEEN' | 'VISITING' | 'VISITED';

export interface PortableOriginRelation {
  readonly fidelity: string;
  readonly originClass: OriginClass;
  readonly sourceKind: SourceKind | null;
}

export interface PortableSourceRelation {
  readonly userId: string;
  readonly sourceGeneration: number;
  readonly originAlias: string;
  readonly sourceKind: SourceKind;
  readonly lifecycleState: 'ACTIVE' | 'DELETE_PENDING' | 'CONTENT_REMOVED';
}

export interface PortableSourceRevisionRelation {
  readonly sourceId: string;
  readonly parentSourceRevisionId: string | null;
  readonly contentId: string | null;
  readonly originAlias: string;
  readonly revisionSeq: number;
}
