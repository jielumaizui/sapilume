import { randomUUID } from 'node:crypto';
import type { CognitionOperationRecord, CognitionRepository, DistillationStateRecord } from './cognition-persistence-contract.js';
import type { CoverageUnitFacts } from './coverage-planning.js';

/** Preserve a terminal automatic model failure as an explicit immutable gap. */
export function recordModelFailureHole(repository: CognitionRepository, operation: CognitionOperationRecord): void {
  if (
    operation.triggerKind !== 'AUTOMATIC_WINDOW' ||
    operation.subjectKey === null ||
    operation.windowPlan === null ||
    operation.targetSpanRefs.length === 0 ||
    repository.hasCoverageSegment(operation.subjectKey, 'HOLE', 'MODEL_FAILED', operation.windowPlan.startSeq)
  )
    return;
  repository.insertCoverageSegment({
    segmentId: randomUUID(),
    subjectKey: operation.subjectKey,
    episodeId: operation.windowPlan.episodeId,
    contractVersion: operation.windowPlan.episodeId === null ? 'P2_FILE_V1' : 'P2_EPISODE_V1',
    channel: 'AUTOMATIC',
    kind: 'HOLE',
    startSeq: operation.windowPlan.startSeq,
    endSeq: operation.windowPlan.failureScanThroughSeq,
    scanThroughSeq: operation.windowPlan.failureScanThroughSeq,
    partialThroughOrdinal: 0,
    sourceRevisionRefs: [
      ...new Set(
        operation.windowPlan.failureSourceRevisionRefs.length > 0
          ? operation.windowPlan.failureSourceRevisionRefs
          : operation.targetSpanRefs.map((ref) => ref.sourceRevisionId),
      ),
    ],
    evidenceSpanRefs: operation.targetSpanRefs.map((ref) => ref.evidenceSpanId),
    overlapRevisionRefs: null,
    windowStatus: 'FAILED',
    windowResult: null,
    boundaryReview: null,
    revisitTrigger: null,
    gapCode: 'MODEL_FAILED',
    operationId: operation.operationId,
    createdAtMs: Date.now(),
  });
}

/** Record one unsplittable unit; a stream hole consumes its whole native turn. */
export function recordStructuralCoverageHole(input: {
  readonly repository: CognitionRepository;
  readonly state: DistillationStateRecord;
  readonly unit: CoverageUnitFacts;
  readonly operationId: string;
  readonly scanThroughSeq?: number;
  readonly sourceUnits?: readonly CoverageUnitFacts[];
}): void {
  const scanThroughSeq = input.scanThroughSeq ?? input.unit.sequence;
  const sourceUnits = input.sourceUnits ?? [input.unit];
  if (input.repository.hasCoverageSegment(input.state.subjectKey, 'HOLE', 'CHUNK_EXCEEDS_BUDGET', input.unit.sequence)) return;
  const now = Date.now();
  const episode =
    input.state.subjectKind === 'CONVERSATION_STREAM'
      ? (input.repository.getOpenConversationEpisode(input.state.subjectKey) ??
        input.repository.createConversationEpisode({
          episodeId: randomUUID(),
          subjectKey: input.state.subjectKey,
          startSeq: input.unit.sequence,
          processorVersion: input.state.processorVersion,
          createdAtMs: now,
        }))
      : null;
  input.repository.insertCoverageSegment({
    segmentId: randomUUID(),
    subjectKey: input.state.subjectKey,
    episodeId: episode?.episodeId ?? null,
    contractVersion: episode === null ? 'P2_FILE_V1' : 'P2_EPISODE_V1',
    channel: 'AUTOMATIC',
    kind: 'HOLE',
    startSeq: input.unit.sequence,
    endSeq: scanThroughSeq,
    scanThroughSeq,
    partialThroughOrdinal: 0,
    sourceRevisionRefs: [...new Set(sourceUnits.map((unit) => unit.sourceRevisionId))],
    evidenceSpanRefs: [...new Set([...sourceUnits.map((unit) => unit.spanId), input.unit.spanId])],
    overlapRevisionRefs: null,
    windowStatus: 'FAILED',
    windowResult: null,
    boundaryReview: null,
    revisitTrigger: null,
    gapCode: 'CHUNK_EXCEEDS_BUDGET',
    operationId: input.operationId,
    createdAtMs: now,
  });
}
