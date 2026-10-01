import type { SourceEvidenceRepository } from './source-evidence-persistence-contract.js';
import type { SourceDeletionIdentity } from './source-evidence-contract.js';
import { SourceEvidenceStateCorrupt } from './source-evidence-values.js';

export class SourceEvidenceDeletion {
  constructor(private readonly repository: SourceEvidenceRepository) {}

  findSourceDeletionTarget(sourceId: string): SourceDeletionIdentity | null {
    const source = this.repository.findSourceById(sourceId);
    return source?.lifecycleState === 'ACTIVE'
      ? {
          sourceId: source.sourceId,
          sourceGeneration: source.sourceGeneration,
          displayName: this.repository.findSourceOrganization(sourceId)?.displayName ?? null,
        }
      : null;
  }

  markSourceDeletePending(sourceId: string, expectedGeneration: number): SourceDeletionIdentity {
    if (!this.repository.markSourceDeletePending(sourceId, expectedGeneration)) {
      throw new SourceEvidenceStateCorrupt();
    }
    const source = this.repository.findSourceById(sourceId);
    if (source === null) throw new SourceEvidenceStateCorrupt();
    return {
      sourceId,
      sourceGeneration: source.sourceGeneration,
      displayName: this.repository.findSourceOrganization(sourceId)?.displayName ?? null,
    };
  }

  removeSourceContent(sourceId: string, expectedGeneration: number): void {
    this.repository.transact(() => {
      this.repository.removeSourceContent(sourceId, Date.now());
      if (!this.repository.markSourceContentRemoved(sourceId, expectedGeneration)) {
        throw new SourceEvidenceStateCorrupt();
      }
    });
  }

  applySourceDeletion(operation: { readonly sourceId: string; readonly sourceGeneration: number }): boolean {
    return this.repository.transact(() => {
      const source = this.repository.findSourceById(operation.sourceId);
      if (source?.lifecycleState !== 'CONTENT_REMOVED') this.removeSourceContent(operation.sourceId, operation.sourceGeneration);
      const derived = this.repository.capabilityOutputsDependingOn(operation.sourceId, 25);
      for (const output of derived) {
        const current = this.repository.findSourceById(output.sourceId)!;
        const pending = current.lifecycleState === 'ACTIVE' ? this.markSourceDeletePending(output.sourceId, output.sourceGeneration) : current;
        this.removeSourceContent(output.sourceId, pending.sourceGeneration);
      }
      return this.repository.capabilityOutputsDependingOn(operation.sourceId, 1).length === 0;
    });
  }
}
