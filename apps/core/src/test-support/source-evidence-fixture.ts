import type { SourceEvidence } from '../modules/source-evidence/source-evidence.js';
import type { IngestFileCommand, SourceFileImportCommit } from '../modules/source-evidence/source-evidence-contract.js';

/** Test fixture driver for the canonical two-phase FILE owner seam. */
export async function commitFileFixture(
  sourceEvidence: SourceEvidence,
  command: Omit<IngestFileCommand, 'fileName' | 'declaredMimeType'> & Partial<Pick<IngestFileCommand, 'fileName' | 'declaredMimeType'>>,
): Promise<SourceFileImportCommit> {
  const fileName = command.fileName ?? command.displayName;
  const declaredMimeType = command.declaredMimeType ?? (fileName.toLowerCase().endsWith('.md') ? 'text/markdown' : 'text/plain');
  return sourceEvidence.commitPreparedFile(
    await sourceEvidence.prepareFileIngestion({
      ...command,
      fileName,
      declaredMimeType,
    }),
  );
}
