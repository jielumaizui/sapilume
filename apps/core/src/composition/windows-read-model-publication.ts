import type { HiveCellWriteStrategy } from '../support/read-models/cognition-hive-read-model.js';
import type { ReadModelReceiptBatchLimits } from '../support/read-models/read-model-maintenance.js';
import type { SourceLibrarySelection } from '../support/read-models/source-library-read-model.js';
import type { ReadModelPublicationStrategy } from './read-model-publication.js';

const windowsSourceLibrarySelection: SourceLibrarySelection = Object.freeze<SourceLibrarySelection>({
  cte: (ids) => ({ sql: `VALUES ${ids.map(() => '(?)').join(', ')}`, parameters: ids }),
  membership: (ids) => ({ sql: ids.map(() => '?').join(', '), parameters: ids }),
});

const windowsHiveCellWrite = Object.freeze<HiveCellWriteStrategy>({
  batchSize: 1_500,
  encoding: 'values',
});

const windowsReceiptBatchLimits = Object.freeze<ReadModelReceiptBatchLimits>({
  sources: 192,
  workshop: 128,
  hive: 2_000,
  garden: 960,
});

export const windowsReadModelPublication: ReadModelPublicationStrategy = Object.freeze<ReadModelPublicationStrategy>({
  sourceSelection: windowsSourceLibrarySelection,
  hiveCellWrite: windowsHiveCellWrite,
  receiptBatchLimits: windowsReceiptBatchLimits,
});
