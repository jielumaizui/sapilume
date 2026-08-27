import { baselineHiveCellWriteStrategy, type HiveCellWriteStrategy } from '../support/read-models/cognition-hive-read-model.js';
import { READ_MODEL_RECEIPT_BATCH_LIMITS, type ReadModelReceiptBatchLimits } from '../support/read-models/read-model-maintenance.js';
import { baselineSourceLibrarySelection, type SourceLibrarySelection } from '../support/read-models/source-library-read-model.js';

/** Platform-selected SQL strategies for the canonical read-model owner. */
export interface ReadModelPublicationStrategy {
  readonly sourceSelection: SourceLibrarySelection;
  readonly hiveCellWrite: HiveCellWriteStrategy;
  readonly receiptBatchLimits: ReadModelReceiptBatchLimits;
}

export const baselineReadModelPublication: ReadModelPublicationStrategy = Object.freeze<ReadModelPublicationStrategy>({
  sourceSelection: baselineSourceLibrarySelection,
  hiveCellWrite: baselineHiveCellWriteStrategy,
  receiptBatchLimits: READ_MODEL_RECEIPT_BATCH_LIMITS,
});
