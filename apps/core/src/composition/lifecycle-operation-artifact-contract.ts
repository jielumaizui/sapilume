export class LifecycleOperationArtifactInvalid extends Error {
  readonly code = 'LIFECYCLE_OPERATION_ARTIFACT_INVALID';

  constructor(detail: string) {
    super(`Sapilume lifecycle operation artifact is invalid: ${detail}`);
    this.name = 'LifecycleOperationArtifactInvalid';
  }
}

export const lifecycleOperationArtifactInvalid = (detail: string): LifecycleOperationArtifactInvalid => new LifecycleOperationArtifactInvalid(detail);

export interface ReadLifecycleAction {
  readonly ordinal: number;
  readonly ownerKind: string;
  readonly actionKind: string;
  readonly objectRef: string;
  readonly before: Uint8Array | null;
  readonly after: Uint8Array | null;
}
