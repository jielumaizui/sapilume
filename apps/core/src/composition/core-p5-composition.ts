import type { SqliteCognitionRepository } from '../adapters/sqlite/cognition-repository.js';
import type { SqliteDatabase } from '../adapters/sqlite/database.js';
import type { ConfigurationStore } from '../application/configuration-store.js';
import { ExternalSearchProfileCommand } from '../application/external-search-profile-command.js';
import { ExternalSearchAuthorizationCommand } from '../application/external-search-authorization-command.js';
import { ExternalEvidenceRequestCommand } from '../application/external-evidence-request-command.js';
import { ExternalSearchAdmissionPreview } from '../application/external-search-admission-preview.js';
import { SqliteCognitionExternalEvidencePlanStore } from '../adapters/sqlite/cognition-external-evidence-plan-store.js';
import { SqliteExternalSearchAuthorizationStore } from '../adapters/sqlite/data-lifecycle-external-search-authorization-store.js';
import { SqliteJudgmentStandardStore } from '../adapters/sqlite/judgment-standard-store.js';
import { SqliteCognitionEvidenceGapStore } from '../adapters/sqlite/cognition-evidence-gap-store.js';
import { SqliteCognitionJudgmentSignalStore } from '../adapters/sqlite/cognition-judgment-signal-store.js';
import { SqliteCognitionJudgmentReviewStore } from '../adapters/sqlite/cognition-judgment-review-store.js';
import { SqliteContextReviewRenderStore } from '../adapters/sqlite/context-review-render-store.js';
import { SqliteP5InterventionBudget } from '../adapters/sqlite/p5-intervention-budget.js';
import { JudgmentReviewCommands } from '../application/judgment-review-commands.js';
import type { CognitionLexicalReceiptSink } from '../modules/cognition/cognition-contract.js';
import type { CognitionModelResolution } from '../modules/cognition/cognition-persistence-contract.js';
import { JudgmentStandards } from '../modules/cognition/judgment-standards.js';
import { JudgmentSignals } from '../modules/cognition/judgment-signals.js';
import { JudgmentReviews } from '../modules/cognition/judgment-reviews.js';
import type { DataLifecycle } from '../modules/data-lifecycle/data-lifecycle.js';
import type { SourceEvidence } from '../modules/source-evidence/source-evidence.js';
import type { P5Settings } from '../modules/user-control/p5-settings.js';
import { ExternalSearchProfileOwner } from '../modules/user-control/external-search-profile.js';
import type { UserControl } from '../modules/user-control/user-control.js';
import type { SecureCredentialStore } from '../platform/platform-adapter.js';

export function buildP5Stack(input: {
  readonly database: SqliteDatabase;
  readonly cognitionRepository: SqliteCognitionRepository;
  readonly sourceEvidence: SourceEvidence;
  readonly dataLifecycle: DataLifecycle;
  readonly userControl: UserControl;
  readonly lexicalReceipts: CognitionLexicalReceiptSink;
  readonly p5Settings: P5Settings;
  readonly configurationStore: ConfigurationStore;
  readonly credentials: SecureCredentialStore;
  readonly modelResolver: () => Promise<CognitionModelResolution | null>;
  readonly allowActiveLlm: (profileId: string, generation: number) => boolean;
}): {
  readonly judgmentStandards: JudgmentStandards;
  readonly judgmentSignals: JudgmentSignals;
  readonly judgmentReviews: JudgmentReviews;
  readonly judgmentReviewCommands: JudgmentReviewCommands;
  readonly externalSearchProfile: ExternalSearchProfileCommand;
  readonly externalSearchAuthorization: ExternalSearchAuthorizationCommand;
  readonly externalEvidenceRequest: ExternalEvidenceRequestCommand;
  readonly externalEvidencePlans: SqliteCognitionExternalEvidencePlanStore;
} {
  const gaps = new SqliteCognitionEvidenceGapStore(input.database);
  const externalEvidencePlans = new SqliteCognitionExternalEvidencePlanStore(input.database);
  const reviews = new SqliteCognitionJudgmentReviewStore(input.database);
  const judgmentStandards = new JudgmentStandards({
    repository: input.cognitionRepository,
    store: new SqliteJudgmentStandardStore(input.database),
    gaps,
    reviews,
    sourceEvidence: input.sourceEvidence,
    dataLifecycle: input.dataLifecycle,
    settings: input.p5Settings,
    lexicalReceipts: input.lexicalReceipts,
    userId: () => input.userControl.getState().userId,
  });
  const judgmentReviews = new JudgmentReviews(reviews, judgmentStandards, input.sourceEvidence, input.p5Settings, gaps, {
    modelResolver: input.modelResolver,
    modelProfileCurrent: (profileId, generation) =>
      input.userControl
        .listCognitionModelProfiles()
        .some(
          (profile) =>
            profile.role === 'LLM' &&
            profile.state === 'active' &&
            profile.profileId === profileId &&
            profile.generation === generation &&
            input.allowActiveLlm(profileId, generation),
        ),
    dataLifecycle: input.dataLifecycle,
    userId: () => input.userControl.getState().userId,
  });
  const externalSearchProfile = new ExternalSearchProfileCommand({
    owner: new ExternalSearchProfileOwner(input.configurationStore),
    credentials: input.credentials,
    userControl: input.userControl,
    transact: (work) => input.database.transaction(work),
    restoreEpoch: () => {
      const epoch = input.database.get<{ restore_epoch: number }>('SELECT restore_epoch FROM sl_schema_metadata WHERE metadata_id = 1')?.restore_epoch;
      if (epoch === undefined || !Number.isSafeInteger(epoch) || epoch < 0) throw new Error('EXTERNAL_SEARCH_RESTORE_EPOCH_INVALID');
      return epoch;
    },
  });
  const externalSearchAuthorization = new ExternalSearchAuthorizationCommand({
    db: input.database,
    store: new SqliteExternalSearchAuthorizationStore(input.database),
    dataLifecycle: input.dataLifecycle,
    sourceEvidence: input.sourceEvidence,
    settings: input.p5Settings,
    profile: externalSearchProfile,
    userId: () => input.userControl.getState().userId,
  });
  const admission = new ExternalSearchAdmissionPreview(input.p5Settings, externalSearchProfile, externalSearchAuthorization, input.dataLifecycle);
  return {
    judgmentStandards,
    judgmentSignals: new JudgmentSignals(input.sourceEvidence, judgmentStandards, new SqliteCognitionJudgmentSignalStore(input.database)),
    judgmentReviews,
    judgmentReviewCommands: new JudgmentReviewCommands({
      transact: <T>(work: () => T): T => input.database.transaction(work),
      reviews: judgmentReviews,
      renderer: new SqliteContextReviewRenderStore(input.database),
      budget: new SqliteP5InterventionBudget(input.database),
      sourceEvidence: input.sourceEvidence,
      dataLifecycle: input.dataLifecycle,
      settings: input.p5Settings,
      userId: () => input.userControl.getState().userId,
    }),
    externalSearchProfile,
    externalSearchAuthorization,
    externalEvidenceRequest: new ExternalEvidenceRequestCommand({
      db: input.database,
      gaps,
      plans: externalEvidencePlans,
      judgmentStandards,
      sourceEvidence: input.sourceEvidence,
      dataLifecycle: input.dataLifecycle,
      settings: input.p5Settings,
      admission,
      userId: () => input.userControl.getState().userId,
    }),
    externalEvidencePlans,
  };
}
