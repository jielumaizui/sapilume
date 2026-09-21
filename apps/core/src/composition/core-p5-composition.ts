import type { SqliteCognitionRepository } from '../adapters/sqlite/cognition-repository.js';
import type { SqliteDatabase } from '../adapters/sqlite/database.js';
import { SqliteJudgmentStandardStore } from '../adapters/sqlite/judgment-standard-store.js';
import { SqliteCognitionEvidenceGapStore } from '../adapters/sqlite/cognition-evidence-gap-store.js';
import { SqliteCognitionJudgmentSignalStore } from '../adapters/sqlite/cognition-judgment-signal-store.js';
import type { CognitionLexicalReceiptSink } from '../modules/cognition/cognition-contract.js';
import { JudgmentStandards } from '../modules/cognition/judgment-standards.js';
import { JudgmentSignals } from '../modules/cognition/judgment-signals.js';
import type { DataLifecycle } from '../modules/data-lifecycle/data-lifecycle.js';
import type { SourceEvidence } from '../modules/source-evidence/source-evidence.js';
import type { P5Settings } from '../modules/user-control/p5-settings.js';
import type { UserControl } from '../modules/user-control/user-control.js';

export function buildP5Stack(input: {
  readonly database: SqliteDatabase;
  readonly cognitionRepository: SqliteCognitionRepository;
  readonly sourceEvidence: SourceEvidence;
  readonly dataLifecycle: DataLifecycle;
  readonly userControl: UserControl;
  readonly lexicalReceipts: CognitionLexicalReceiptSink;
  readonly p5Settings: P5Settings;
}): { readonly p5Settings: P5Settings; readonly judgmentStandards: JudgmentStandards; readonly judgmentSignals: JudgmentSignals } {
  const judgmentStandards = new JudgmentStandards({
    repository: input.cognitionRepository,
    store: new SqliteJudgmentStandardStore(input.database),
    gaps: new SqliteCognitionEvidenceGapStore(input.database),
    sourceEvidence: input.sourceEvidence,
    dataLifecycle: input.dataLifecycle,
    settings: input.p5Settings,
    lexicalReceipts: input.lexicalReceipts,
    userId: () => input.userControl.getState().userId,
  });
  return {
    p5Settings: input.p5Settings,
    judgmentStandards,
    judgmentSignals: new JudgmentSignals(input.sourceEvidence, judgmentStandards, new SqliteCognitionJudgmentSignalStore(input.database)),
  };
}
