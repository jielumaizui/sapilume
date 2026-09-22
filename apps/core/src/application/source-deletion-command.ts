import { createHash, randomUUID } from 'node:crypto';
import { scheduler } from 'node:timers/promises';
import type { CognitionHeadIdentity, ExclusiveSourceCognition, ExclusiveSourceCognitionSnapshot } from '../modules/cognition/cognition-persistence-contract.js';
import { SOURCE_CASCADE_PREVIEW_MAX_BYTES, SOURCE_CASCADE_PREVIEW_MAX_ITEMS } from '../modules/cognition/cognition-persistence-contract.js';
import type { SourceEvidence } from '../modules/source-evidence/source-evidence.js';
import {
  SourceDeletionTargetStale,
  SourceDeletionTargetUnknown,
  type DataLifecycle,
  type SourceDeletionPreview,
  type SourceDeletionPreviewItem,
} from '../modules/data-lifecycle/data-lifecycle.js';
import { recordActivityWithAttention, type ActivitySupportProjection, type ActivitySupportWarning } from '../support/activity-log-support.js';

export interface SourceDeletionCommandResult {
  readonly operationId: string;
  readonly deletionGeneration: number;
  readonly sourceGeneration: number;
  readonly status: 'pending' | 'completed' | 'failed';
  readonly completed: boolean;
  readonly warningCode: ActivitySupportWarning | null;
}

export type SourceDeletionPreviewInvalidReason = 'NOT_FOUND' | 'EXPIRED' | 'CONSUMED' | 'DRIFTED' | 'REQUEST_CONFLICT';

const PREVIEW_ERROR_CODES: Record<SourceDeletionPreviewInvalidReason, string> = {
  NOT_FOUND: 'SOURCE_DELETION_PREVIEW_NOT_FOUND',
  EXPIRED: 'SOURCE_DELETION_PREVIEW_EXPIRED',
  CONSUMED: 'SOURCE_DELETION_PREVIEW_CONSUMED',
  DRIFTED: 'SOURCE_DELETION_PREVIEW_DRIFTED',
  REQUEST_CONFLICT: 'SOURCE_DELETION_PREVIEW_REQUEST_CONFLICT',
};

export class SourceDeletionPreviewInvalid extends Error {
  readonly code: string;
  constructor(readonly reason: SourceDeletionPreviewInvalidReason) {
    super(`The cascade preview is ${reason.toLowerCase().replace('_', ' ')}`);
    this.name = 'SourceDeletionPreviewInvalid';
    this.code = PREVIEW_ERROR_CODES[reason];
  }
}

export class SourceDeletionPreviewTooLarge extends Error {
  readonly code = 'SOURCE_DELETION_PREVIEW_TOO_LARGE';
  constructor() {
    super('The cascade preview exceeds the 50,000 item or 32 MiB safety cap');
    this.name = 'SourceDeletionPreviewTooLarge';
  }
}

const PREVIEW_TTL_MS = 10 * 60 * 1000;

interface SourceCascadeCognitionPort {
  cognitionHeadIdentity(): CognitionHeadIdentity;
  exclusiveSourceDeletionSnapshot(sourceId: string): Promise<ExclusiveSourceCognitionSnapshot | null>;
  retractExclusiveSourceCognitions(input: {
    readonly operationId: string;
    readonly sourceId: string;
    readonly items: readonly ExclusiveSourceCognition[];
    readonly sourceRevisionId: string | null;
    readonly observedDeletionGeneration: number;
    readonly inputDigest: string;
    readonly createdAtMs: number;
  }): void;
}

function materializePreviewItems(snapshot: ExclusiveSourceCognitionSnapshot) {
  if (snapshot.items.length > SOURCE_CASCADE_PREVIEW_MAX_ITEMS) throw new SourceDeletionPreviewTooLarge();
  const items = snapshot.items.map<SourceDeletionPreviewItem>((cognition, ordinal) => ({
    ordinal,
    cognitionId: cognition.cognitionId,
    currentRevisionId: cognition.currentRevisionId,
    cognitionType: cognition.cognitionType,
    statementExcerpt: cognition.statementExcerpt,
    action: 'RETRACT',
    provenanceHealth: 'HEALTHY',
    basisCount: cognition.basisCount,
  }));
  const digest = createHash('sha256');
  digest.update('[');
  let candidateBytes = 1;
  for (const item of items) {
    const encoded = JSON.stringify(item);
    const separator = item.ordinal === 0 ? '' : ',';
    candidateBytes += Buffer.byteLength(separator, 'utf8') + Buffer.byteLength(encoded, 'utf8');
    if (candidateBytes + 1 > SOURCE_CASCADE_PREVIEW_MAX_BYTES) throw new SourceDeletionPreviewTooLarge();
    digest.update(separator).update(encoded, 'utf8');
  }
  digest.update(']');
  candidateBytes += 1;
  return {
    items,
    candidateDigest: digest.digest('hex'),
    candidateBytes,
  };
}

/**
 * Composition owns the cross-owner transaction, but no business table: the
 * DataLifecycle barrier and SourceEvidence unreadable state commit together.
 * Physical Source content is then removed through the durable owner receipt.
 */
export class SourceDeletionCommandCoordinator {
  constructor(
    private readonly dependencies: {
      readonly transact: <T>(operation: () => T) => T;
      readonly dataLifecycle: DataLifecycle;
      readonly cognition: SourceCascadeCognitionPort;
      readonly judgmentReviews?: { invalidateForSource(sourceId: string, nowMs: number): number };
      readonly sourceEvidence: SourceEvidence;
      readonly activitySupport: ActivitySupportProjection;
      readonly afterSourceCutChanged?: (sourceId: string) => void;
    },
  ) {}

  private snapshotIsCurrent(snapshot: Exclude<ExclusiveSourceCognitionSnapshot, { overflow: true }>): boolean {
    const current = this.dependencies.cognition.cognitionHeadIdentity();
    return (
      current.watermark === snapshot.watermark &&
      current.currentHeadDigest === snapshot.currentHeadDigest &&
      current.activeHeadCount === snapshot.deleteCount + snapshot.degradeCount + snapshot.keepCount
    );
  }

  async previewCascade(input: {
    readonly requestId: string;
    readonly userId: string;
    readonly sourceId: string;
    readonly expectedSourceGeneration: number;
  }): Promise<SourceDeletionPreview> {
    const observedTarget = this.dependencies.sourceEvidence.findSourceDeletionTarget(input.sourceId);
    if (observedTarget === null) throw new SourceDeletionTargetUnknown(input.sourceId);
    if (observedTarget.sourceGeneration !== input.expectedSourceGeneration) {
      throw new SourceDeletionTargetStale(input.sourceId, input.expectedSourceGeneration, observedTarget.sourceGeneration);
    }
    const replay = this.dependencies.dataLifecycle.sourceDeletionPreviewByRequest(input.userId, input.requestId);
    if (replay !== null) {
      if (replay.sourceId !== input.sourceId || replay.sourceGeneration !== input.expectedSourceGeneration)
        throw new SourceDeletionPreviewInvalid('REQUEST_CONFLICT');
      this.requireFreshPreview(replay, input.userId, input.sourceId);
      return replay;
    }
    const snapshot = await this.dependencies.cognition.exclusiveSourceDeletionSnapshot(input.sourceId);
    if (snapshot === null) {
      throw new SourceDeletionPreviewInvalid('DRIFTED');
    }
    if (snapshot.overflow) throw new SourceDeletionPreviewTooLarge();
    const materialized = materializePreviewItems(snapshot);
    await scheduler.wait(0);
    return this.dependencies.transact(() => {
      const target = this.dependencies.sourceEvidence.findSourceDeletionTarget(input.sourceId);
      if (target === null) throw new SourceDeletionTargetUnknown(input.sourceId);
      if (target.sourceGeneration !== input.expectedSourceGeneration) {
        throw new SourceDeletionTargetStale(input.sourceId, input.expectedSourceGeneration, target.sourceGeneration);
      }
      if (!this.snapshotIsCurrent(snapshot)) {
        throw new SourceDeletionPreviewInvalid('DRIFTED');
      }
      const nowMs = Date.now();
      const preview: SourceDeletionPreview = {
        previewId: randomUUID(),
        requestId: input.requestId,
        userId: input.userId,
        sourceId: input.sourceId,
        sourceDisplayName: target.displayName,
        sourceGeneration: target.sourceGeneration,
        deletionGeneration: this.dependencies.dataLifecycle.currentSourceDeletionGeneration(input.sourceId),
        cognitionWatermark: snapshot.watermark,
        currentHeadDigest: snapshot.currentHeadDigest,
        candidateDigest: materialized.candidateDigest,
        candidateCount: materialized.items.length,
        candidateBytes: materialized.candidateBytes,
        deleteCount: snapshot.deleteCount,
        degradeCount: snapshot.degradeCount,
        keepCount: snapshot.keepCount,
        status: 'ACTIVE',
        createdAtMs: nowMs,
        expiresAtMs: nowMs + PREVIEW_TTL_MS,
        confirmedAtMs: null,
        lifecycleOperationId: null,
      };
      const stored = this.dependencies.dataLifecycle.createSourceDeletionPreview(preview, materialized.items);
      if (stored.previewId !== preview.previewId) {
        if (stored.sourceId !== preview.sourceId || stored.sourceGeneration !== preview.sourceGeneration) {
          throw new SourceDeletionPreviewInvalid('REQUEST_CONFLICT');
        }
        this.requireFreshPreview(stored, input.userId, input.sourceId);
      }
      return stored;
    });
  }

  cascadePreviewItems(input: {
    readonly previewId: string;
    readonly userId: string;
    readonly afterOrdinal: number;
    readonly limit: number;
  }): readonly SourceDeletionPreviewItem[] {
    const preview = this.dependencies.dataLifecycle.sourceDeletionPreview(input.previewId);
    this.requireFreshPreview(preview, input.userId);
    return this.dependencies.dataLifecycle.sourceDeletionPreviewItems(input.previewId, input.afterOrdinal, input.limit);
  }

  private requireFreshPreview(preview: SourceDeletionPreview | null, userId: string, sourceId?: string): asserts preview is SourceDeletionPreview {
    if (preview === null || preview.userId !== userId || (sourceId !== undefined && preview.sourceId !== sourceId)) {
      throw new SourceDeletionPreviewInvalid('NOT_FOUND');
    }
    if (preview.status === 'CONFIRMED') throw new SourceDeletionPreviewInvalid('CONSUMED');
    if (preview.status === 'EXPIRED' || preview.expiresAtMs <= Date.now()) {
      throw new SourceDeletionPreviewInvalid('EXPIRED');
    }
    const target = this.dependencies.sourceEvidence.findSourceDeletionTarget(preview.sourceId);
    const currentHeads = this.dependencies.cognition.cognitionHeadIdentity();
    if (
      target === null ||
      target.sourceGeneration !== preview.sourceGeneration ||
      this.dependencies.dataLifecycle.currentSourceDeletionGeneration(preview.sourceId) !== preview.deletionGeneration ||
      currentHeads.watermark !== preview.cognitionWatermark ||
      currentHeads.currentHeadDigest !== preview.currentHeadDigest ||
      currentHeads.activeHeadCount !== preview.deleteCount + preview.degradeCount + preview.keepCount
    )
      throw new SourceDeletionPreviewInvalid('DRIFTED');
  }

  async confirmCascade(input: { readonly previewId: string; readonly userId: string; readonly sourceId: string }): Promise<SourceDeletionCommandResult> {
    const observedPreview = this.dependencies.dataLifecycle.sourceDeletionPreview(input.previewId);
    this.requireFreshPreview(observedPreview, input.userId, input.sourceId);
    const snapshot = await this.dependencies.cognition.exclusiveSourceDeletionSnapshot(input.sourceId);
    if (snapshot === null || snapshot.overflow) throw new SourceDeletionPreviewInvalid('DRIFTED');
    let materialized: ReturnType<typeof materializePreviewItems>;
    try {
      materialized = materializePreviewItems(snapshot);
    } catch (error) {
      if (error instanceof SourceDeletionPreviewTooLarge) {
        throw new SourceDeletionPreviewInvalid('DRIFTED');
      }
      throw error;
    }
    await scheduler.wait(0);
    const operation = this.dependencies.transact(() => {
      const preview = this.dependencies.dataLifecycle.sourceDeletionPreview(input.previewId);
      this.requireFreshPreview(preview, input.userId, input.sourceId);
      const target = this.dependencies.sourceEvidence.findSourceDeletionTarget(input.sourceId);
      if (target === null) throw new SourceDeletionTargetUnknown(input.sourceId);
      if (
        target.sourceGeneration !== preview.sourceGeneration ||
        this.dependencies.dataLifecycle.currentSourceDeletionGeneration(input.sourceId) !== preview.deletionGeneration ||
        !this.snapshotIsCurrent(snapshot) ||
        snapshot.watermark !== preview.cognitionWatermark ||
        snapshot.currentHeadDigest !== preview.currentHeadDigest ||
        materialized.candidateDigest !== preview.candidateDigest ||
        materialized.items.length !== preview.candidateCount ||
        materialized.candidateBytes !== preview.candidateBytes ||
        snapshot.deleteCount !== preview.deleteCount ||
        snapshot.degradeCount !== preview.degradeCount ||
        snapshot.keepCount !== preview.keepCount
      )
        throw new SourceDeletionPreviewInvalid('DRIFTED');
      const operationId = randomUUID();
      const nowMs = Date.now();
      this.dependencies.cognition.retractExclusiveSourceCognitions({
        operationId,
        sourceId: input.sourceId,
        items: snapshot.items,
        sourceRevisionId: null,
        observedDeletionGeneration: preview.deletionGeneration,
        inputDigest: preview.candidateDigest,
        createdAtMs: nowMs,
      });
      this.dependencies.judgmentReviews?.invalidateForSource(input.sourceId, nowMs);
      const pending = this.dependencies.sourceEvidence.markSourceDeletePending(input.sourceId, preview.sourceGeneration);
      const deletion = this.dependencies.dataLifecycle.beginSourceDeletion(
        input.sourceId,
        pending.sourceGeneration,
        'DELETE_SOURCE_AND_EXCLUSIVE_COGNITIONS',
        operationId,
      );
      this.dependencies.dataLifecycle.confirmSourceDeletionPreview(preview.previewId, operationId, nowMs);
      this.dependencies.afterSourceCutChanged?.(input.sourceId);
      return deletion;
    });
    return this.finish(operation.operationId, input.sourceId);
  }

  request(input: { readonly sourceId: string; readonly expectedSourceGeneration: number }): SourceDeletionCommandResult {
    const operation = this.dependencies.transact(() => {
      const target = this.dependencies.sourceEvidence.findSourceDeletionTarget(input.sourceId);
      if (target === null) throw new SourceDeletionTargetUnknown(input.sourceId);
      if (target.sourceGeneration !== input.expectedSourceGeneration) {
        throw new SourceDeletionTargetStale(input.sourceId, input.expectedSourceGeneration, target.sourceGeneration);
      }
      this.dependencies.judgmentReviews?.invalidateForSource(input.sourceId, Date.now());
      const pending = this.dependencies.sourceEvidence.markSourceDeletePending(input.sourceId, input.expectedSourceGeneration);
      const deletion = this.dependencies.dataLifecycle.beginSourceDeletion(input.sourceId, pending.sourceGeneration);
      this.dependencies.afterSourceCutChanged?.(input.sourceId);
      return deletion;
    });

    return this.finish(operation.operationId, input.sourceId);
  }

  private finish(operationId: string, sourceId: string): SourceDeletionCommandResult {
    const deletion = this.dependencies.dataLifecycle.driveSourceDeletion(operationId);
    const support = recordActivityWithAttention(
      this.dependencies.activitySupport,
      'SOURCE_DELETE_REQUESTED',
      'source',
      sourceId,
      `deletion generation ${deletion.deletionGeneration}; ${deletion.status}`,
    );
    return {
      operationId: deletion.operationId,
      deletionGeneration: deletion.deletionGeneration,
      sourceGeneration: deletion.sourceGeneration,
      status: deletion.status,
      completed: deletion.completed,
      warningCode: support.warning,
    };
  }
}
