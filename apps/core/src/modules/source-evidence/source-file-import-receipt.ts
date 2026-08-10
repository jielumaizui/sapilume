import type { SourceEvidenceRepository } from './source-evidence-persistence-contract.js';
import {
  SourceEvidenceStateCorrupt,
  SourceFileImportConflict,
} from './source-evidence-values.js';

/** Freezes the content-free terminal state on the one authoritative import receipt. */
export function bindFileImportTerminalResult(
  repository: SourceEvidenceRepository,
  importRequestId: string,
  operationId: string,
  terminalResult: string,
): void {
  const current = repository.findImportByRequestId(importRequestId);
  if (current === null || current.distillationOperationId !== operationId) {
    throw new SourceEvidenceStateCorrupt();
  }
  if (current.terminalResult === terminalResult) return;
  if (current.terminalResult !== null) throw new SourceFileImportConflict();
  if (!repository.bindImportDistillationTerminalResult(
    importRequestId,
    operationId,
    terminalResult,
    Date.now(),
  )) throw new SourceEvidenceStateCorrupt();
}
