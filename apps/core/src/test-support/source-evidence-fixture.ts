import type { SourceEvidence } from '../modules/source-evidence/source-evidence.js';
import type {
  IngestFileCommand,
  SourceFileImportCommit,
} from '../modules/source-evidence/source-evidence-contract.js';

/** Test fixture driver for the canonical two-phase FILE owner seam. */
export async function commitFileFixture(
  sourceEvidence: SourceEvidence,
  command: IngestFileCommand,
): Promise<SourceFileImportCommit> {
  return sourceEvidence.commitPreparedFile(await sourceEvidence.prepareFileIngestion(command));
}
