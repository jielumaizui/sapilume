import { createHash, randomUUID } from 'node:crypto';
import { scheduler } from 'node:timers/promises';
import { COGNITION_EXPLICIT_COMMAND_PRIORITY, CognitionStateCorrupt } from './cognition-contract.js';
import type { CognitionDependencies } from './cognition-dependencies.js';
import type {
  CognitionEvidencePort,
  CognitionRepository,
  ExclusiveSourceCognition,
  ExclusiveSourceCognitionSnapshot,
} from './cognition-persistence-contract.js';
import { SOURCE_CASCADE_PREVIEW_MAX_BYTES, SOURCE_CASCADE_PREVIEW_MAX_ITEMS } from './cognition-persistence-contract.js';

const CANDIDATE_PAGE_SIZE = 4_096;

export interface CognitionSourceRetractionInput {
  readonly operationId: string;
  readonly sourceId: string;
  readonly items: readonly ExclusiveSourceCognition[];
  readonly sourceRevisionId: string | null;
  readonly observedDeletionGeneration: number;
  readonly inputDigest: string;
  readonly createdAtMs: number;
}

/** Retract exact heads and publish matching lexical work in the caller's delete transaction. */
export function recordExclusiveSourceRetractions(
  dependencies: Pick<CognitionDependencies, 'repository' | 'lexicalReceipts'>,
  input: CognitionSourceRetractionInput,
): void {
  const triggerId = randomUUID();
  dependencies.repository.insertTrigger({
    triggerId,
    kind: 'USER_REVISION',
    sourceRevisionId: input.sourceRevisionId,
    observedDeletionGeneration: input.observedDeletionGeneration,
    processorVersion: 'global-source-cascade-v1',
    priority: COGNITION_EXPLICIT_COMMAND_PRIORITY,
    createdAtMs: input.createdAtMs,
    requestIdFingerprint: createHash('sha256').update(input.operationId, 'utf8').digest('hex'),
  });
  dependencies.repository.insertOperation({
    operationId: input.operationId,
    operationKind: 'INTERPRETATION',
    triggerId,
    state: 'completed',
    inputDigest: `sha256:${input.inputDigest}`,
    permissionSnapshot: null,
    interpretationRounds: 0,
    retryCount: 0,
    nextRunAtMs: null,
    waitingDeadlineMs: null,
    lastErrorCode: null,
    claimToken: null,
    claimedAtMs: null,
    leaseUntilMs: null,
    resultRevisionId: null,
    failureCode: null,
    createdAtMs: input.createdAtMs,
    updatedAtMs: input.createdAtMs,
    terminalAtMs: input.createdAtMs,
  });
  dependencies.repository.retractExclusiveSourceCognitions(input);
  dependencies.lexicalReceipts.recordRetractionBatch({
    operationId: input.operationId,
    previousRevisionIds: input.items.map(({ currentRevisionId }) => currentRevisionId),
    createdAtMs: input.createdAtMs,
  });
}

/** Cognition-owned, bounded snapshot orchestration for Source cascade preview. */
export async function exclusiveSourceDeletionSnapshot(input: {
  readonly sourceId: string;
  readonly sourceEvidence: CognitionEvidencePort;
  readonly repository: CognitionRepository;
}): Promise<ExclusiveSourceCognitionSnapshot | null> {
  const sourceRevisionIds = input.sourceEvidence.listSourceRevisionIds(input.sourceId);
  let watermark: number | null = null;
  let afterRevisionId: string | null = null;
  let count = 0;
  let minimumReceiptBytes = 2;
  for (;;) {
    const page = input.repository.scanExclusiveSourceDeletionCandidates({
      sourceRevisionIds,
      afterRevisionId,
      limit: CANDIDATE_PAGE_SIZE,
    });
    watermark ??= page.watermark;
    if (page.watermark !== watermark) return null;
    count += page.exclusiveCount;
    minimumReceiptBytes += page.minimumReceiptItemBytes + (count === page.exclusiveCount ? Math.max(0, page.exclusiveCount - 1) : page.exclusiveCount);
    if (count > SOURCE_CASCADE_PREVIEW_MAX_ITEMS || minimumReceiptBytes > SOURCE_CASCADE_PREVIEW_MAX_BYTES) {
      return { watermark, overflow: true, items: [] };
    }
    if (page.nextRevisionId === null) break;
    if (page.scannedCount === 0 || page.nextRevisionId === afterRevisionId) {
      throw new CognitionStateCorrupt();
    }
    afterRevisionId = page.nextRevisionId;
    await scheduler.wait(0);
  }
  await scheduler.wait(0);
  return input.repository.materializeExclusiveSourceDeletionSnapshot({
    sourceRevisionIds,
    expectedWatermark: watermark ?? input.repository.cognitionHeadIdentity().watermark,
    expectedCount: count,
  });
}
