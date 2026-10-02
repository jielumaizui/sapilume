import { GuardedPublicWebFetchAdapter } from '../adapters/external-search/guarded-public-web-fetch-adapter.js';
import type { PublicWebTransport } from '../adapters/external-search/public-web-transport.js';
import { TavilySearchAdapter } from '../adapters/external-search/tavily-search-adapter.js';
import { SqliteCognitionEvidenceGapStore } from '../adapters/sqlite/cognition-evidence-gap-store.js';
import { CognitionExternalEvidencePlanConflict } from '../adapters/sqlite/cognition-external-evidence-plan-conflict.js';
import { SqliteCognitionExternalEvidencePlanStore } from '../adapters/sqlite/cognition-external-evidence-plan-store.js';
import { SqliteCognitionJudgmentReviewStore } from '../adapters/sqlite/cognition-judgment-review-store.js';
import { SqliteCognitionJudgmentSignalStore } from '../adapters/sqlite/cognition-judgment-signal-store.js';
import type { SqliteCognitionRepository } from '../adapters/sqlite/cognition-repository.js';
import { SqliteContextReviewRenderStore } from '../adapters/sqlite/context-review-render-store.js';
import { SqliteExternalSearchAuthorizationStore } from '../adapters/sqlite/data-lifecycle-external-search-authorization-store.js';
import type { SqliteDatabase } from '../adapters/sqlite/database.js';
import { SqliteDecisionSupportEnvelopeRepository } from '../adapters/sqlite/decision-support-envelope-repository.js';
import { SqliteJudgmentStandardStore } from '../adapters/sqlite/judgment-standard-store.js';
import { SqliteP5InterventionBudget } from '../adapters/sqlite/p5-intervention-budget.js';
import { SqliteSourceExternalSearchRepository } from '../adapters/sqlite/source-external-search-repository.js';
import { AutomaticPublicEvidenceQuery } from '../application/automatic-public-evidence-query.js';
import type { ConfigurationStore } from '../application/configuration-store.js';
import { DecisionSupportEnvelopeCommand } from '../application/decision-support-envelope-command.js';
import { ExternalEvidenceRequestCommand } from '../application/external-evidence-request-command.js';
import { ExternalEvidenceSearchCommand } from '../application/external-evidence-search-command.js';
import { ExternalSearchAdmissionPreview } from '../application/external-search-admission-preview.js';
import { ExternalSearchAuthorizationCommand } from '../application/external-search-authorization-command.js';
import { ExternalSearchProfileCommand } from '../application/external-search-profile-command.js';
import { JudgmentReviewCommands } from '../application/judgment-review-commands.js';
import { PublicEvidenceQueryPolicy } from '../application/public-evidence-query-policy.js';
import type { CognitionLexicalReceiptSink } from '../modules/cognition/cognition-contract.js';
import type { CognitionModelResolution } from '../modules/cognition/cognition-persistence-contract.js';
import { ExternalEvidenceRelevanceAssessor } from '../modules/cognition/external-evidence-relevance-assessor.js';
import { JudgmentReviews } from '../modules/cognition/judgment-reviews.js';
import { JudgmentSignals } from '../modules/cognition/judgment-signals.js';
import { JudgmentStandards } from '../modules/cognition/judgment-standards.js';
import type { DataLifecycle } from '../modules/data-lifecycle/data-lifecycle.js';
import { ExternalEvidenceSearchWork } from '../modules/source-evidence/external-evidence-work.js';
import type { SourceEvidence } from '../modules/source-evidence/source-evidence.js';
import type { OfficeParsePort } from '../modules/source-evidence/source-parsers.js';
import { AutonomyPolicy } from '../modules/user-control/autonomy-policy.js';
import { DecisionSupportEnvelope } from '../modules/user-control/decision-support-envelope.js';
import { ExternalSearchProfileOwner } from '../modules/user-control/external-search-profile.js';
import type { P5Settings } from '../modules/user-control/p5-settings.js';
import type { UserControl } from '../modules/user-control/user-control.js';
import type { SecureCredentialStore } from '../platform/platform-adapter.js';
import { autonomyModelSourcePolicy } from './autonomy-model-source-policy.js';
import { currentCognitionModelIdentity } from './cognition-model-resolver.js';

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
  readonly publicWebTransport: PublicWebTransport;
  readonly officeParser: OfficeParsePort | null;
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
  readonly externalEvidenceSearch: ExternalEvidenceSearchCommand;
  readonly externalEvidenceSearchWork: ExternalEvidenceSearchWork;
  readonly externalEvidencePlans: SqliteCognitionExternalEvidencePlanStore;
  readonly decisionSupportEnvelope: DecisionSupportEnvelopeCommand;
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
    modelInputSourceAllowed: autonomyModelSourcePolicy(input.database),
  });
  const tavily = new TavilySearchAdapter(input.publicWebTransport);
  const externalSearchRepository = new SqliteSourceExternalSearchRepository(input.database);
  const externalSearchProfile = new ExternalSearchProfileCommand({
    owner: new ExternalSearchProfileOwner(input.configurationStore),
    credentials: input.credentials,
    usage: tavily,
    operations: externalSearchRepository,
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
    operations: externalSearchRepository,
    onConfigurationChanged: () => externalEvidencePlans.reconcilePublicQueries(),
  });
  const publicQueryPolicy = new PublicEvidenceQueryPolicy({
    sourceEvidence: input.sourceEvidence,
    autonomy: new AutonomyPolicy(input.configurationStore),
    authorization: () => externalSearchAuthorization.read(),
    basisRefs: (gap) => {
      try {
        const basis = externalEvidencePlans.relations.currentGapSourceCut(gap, Date.now())[0];
        const refs = [...input.cognitionRepository.listRevisionBasisRefs(gap.target.judgmentRevisionId), ...(basis === undefined ? [] : [basis])];
        return [...new Map(refs.map((ref) => [ref.evidenceSpanId, ref])).values()];
      } catch (error) {
        if (error instanceof CognitionExternalEvidencePlanConflict) return [];
        throw error;
      }
    },
  });
  const admission = new ExternalSearchAdmissionPreview(
    input.p5Settings,
    externalSearchProfile,
    externalSearchAuthorization,
    input.dataLifecycle,
    externalSearchRepository,
    () => input.userControl.getState().userId,
    () => {
      const identity = currentCognitionModelIdentity(input.userControl.listCognitionModelProfiles());
      return identity !== null && input.allowActiveLlm(identity.profileId, identity.profileGeneration) ? identity : null;
    },
    (plan, gap) => publicQueryPolicy.current(plan, gap),
  );
  const externalEvidenceRelevance = new ExternalEvidenceRelevanceAssessor({
    plans: externalEvidencePlans,
    searches: externalSearchRepository,
    sourceEvidence: input.sourceEvidence,
    dataLifecycle: input.dataLifecycle,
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
    userId: () => input.userControl.getState().userId,
    modelInputSourceAllowed: autonomyModelSourcePolicy(input.database),
    modelBasisRefs: (gap) => input.cognitionRepository.listRevisionBasisRefs(gap.target.judgmentRevisionId).map((ref) => ref.evidenceSpanId),
  });
  const externalEvidenceSearch = new ExternalEvidenceSearchCommand({
    db: input.database,
    gaps,
    plans: externalEvidencePlans,
    relevance: externalEvidenceRelevance,
    repository: externalSearchRepository,
    settings: input.p5Settings,
    profile: externalSearchProfile,
    authorization: externalSearchAuthorization,
    dataLifecycle: input.dataLifecycle,
    admission,
    userId: () => input.userControl.getState().userId,
    publicQueryCurrent: (plan, gap) => publicQueryPolicy.current(plan, gap),
  });
  const automaticPublicQuery = new AutomaticPublicEvidenceQuery({
    db: input.database,
    plans: externalEvidencePlans,
    policy: publicQueryPolicy,
    dataLifecycle: input.dataLifecycle,
    admission,
    search: externalEvidenceSearch,
  });
  externalEvidencePlans.attachPublicQueryPlanner((checkpointId) => automaticPublicQuery.reconcile(checkpointId));
  const externalEvidenceSearchWork = new ExternalEvidenceSearchWork({
    repository: externalSearchRepository,
    access: externalEvidenceSearch,
    sourceEvidence: input.sourceEvidence,
    credentials: input.credentials,
    search: tavily,
    fetch: new GuardedPublicWebFetchAdapter(input.publicWebTransport, input.officeParser),
  });
  return {
    decisionSupportEnvelope: new DecisionSupportEnvelopeCommand({
      db: input.database,
      owner: new DecisionSupportEnvelope(new SqliteDecisionSupportEnvelopeRepository(input.database), input.userControl.getState().userId),
      sourceEvidence: input.sourceEvidence,
      dataLifecycle: input.dataLifecycle,
      settings: input.p5Settings,
      userId: () => input.userControl.getState().userId,
    }),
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
    externalEvidenceSearch,
    externalEvidenceSearchWork,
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
