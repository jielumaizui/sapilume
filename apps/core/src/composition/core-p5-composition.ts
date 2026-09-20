import type { SqliteCognitionRepository } from '../adapters/sqlite/cognition-repository.js';
import type { SqliteConfigurationRepository } from '../adapters/sqlite/configuration-repository.js';
import type { SqliteDatabase } from '../adapters/sqlite/database.js';
import { SqliteJudgmentStandardStore } from '../adapters/sqlite/judgment-standard-store.js';
import type { CognitionLexicalReceiptSink } from '../modules/cognition/cognition-contract.js';
import { JudgmentStandards } from '../modules/cognition/judgment-standards.js';
import type { DataLifecycle } from '../modules/data-lifecycle/data-lifecycle.js';
import type { SourceEvidence } from '../modules/source-evidence/source-evidence.js';
import { P5Settings } from '../modules/user-control/p5-settings.js';
import type { UserControl } from '../modules/user-control/user-control.js';

export function buildP5Stack(input: {
  readonly database: SqliteDatabase;
  readonly configurationStore: SqliteConfigurationRepository;
  readonly cognitionRepository: SqliteCognitionRepository;
  readonly sourceEvidence: SourceEvidence;
  readonly dataLifecycle: DataLifecycle;
  readonly userControl: UserControl;
  readonly lexicalReceipts: CognitionLexicalReceiptSink;
}): { readonly p5Settings: P5Settings; readonly judgmentStandards: JudgmentStandards } {
  const p5Settings = new P5Settings(input.configurationStore);
  return {
    p5Settings,
    judgmentStandards: new JudgmentStandards({
      repository: input.cognitionRepository,
      store: new SqliteJudgmentStandardStore(input.database),
      sourceEvidence: input.sourceEvidence,
      dataLifecycle: input.dataLifecycle,
      settings: p5Settings,
      lexicalReceipts: input.lexicalReceipts,
      userId: () => input.userControl.getState().userId,
    }),
  };
}
