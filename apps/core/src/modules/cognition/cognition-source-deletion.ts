import { scheduler } from 'node:timers/promises';
import { CognitionStateCorrupt } from './cognition-contract.js';
import type { CognitionEvidencePort, CognitionRepository, ExclusiveSourceCognitionSnapshot } from './cognition-persistence-contract.js';
import {
  SOURCE_CASCADE_PREVIEW_MAX_BYTES,
  SOURCE_CASCADE_PREVIEW_MAX_ITEMS,
} from './cognition-persistence-contract.js';

const CANDIDATE_PAGE_SIZE = 4_096;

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
    minimumReceiptBytes += page.minimumReceiptItemBytes +
      (count === page.exclusiveCount ? Math.max(0, page.exclusiveCount - 1) : page.exclusiveCount);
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
