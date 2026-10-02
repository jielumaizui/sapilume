import { SqliteP5InterventionBudget } from '../adapters/sqlite/p5-intervention-budget.js';
import type { SqliteDatabase } from '../adapters/sqlite/database.js';
import type { SqliteContextRepository } from '../adapters/sqlite/context-repository.js';
import type { JudgmentStandards } from '../modules/cognition/judgment-standards.js';
import type { JudgmentSignals } from '../modules/cognition/judgment-signals.js';
import { Context } from '../modules/context/context.js';
import type { ContextDependencies } from '../modules/context/context-contract.js';
import type { P5Settings } from '../modules/user-control/p5-settings.js';
import type { UserControl } from '../modules/user-control/user-control.js';

export function buildContext(input: {
  readonly database: SqliteDatabase;
  readonly repository: SqliteContextRepository;
  readonly p5Settings: P5Settings;
  readonly decisionSupportDeliveryPolicy: ContextDependencies['decisionSupportDeliveryPolicy'];
  readonly judgmentStandards: JudgmentStandards;
  readonly judgmentSignals: JudgmentSignals;
  readonly userControl: UserControl;
  readonly selector: ContextDependencies['selector'];
  readonly evidencePackager: ContextDependencies['evidencePackager'];
  readonly evidenceAnswer: ContextDependencies['evidenceAnswer'];
  readonly queryInterpreter: NonNullable<ContextDependencies['queryInterpreter']>;
  readonly retentionDays: ContextDependencies['retentionDays'];
}): Context {
  const context = new Context({
    querySourceIds: (binding) =>
      binding.kind === 'UNAVAILABLE'
        ? []
        : input.database
            .all<{ sourceId: string }>('SELECT source_id AS sourceId FROM se_source_revisions WHERE source_revision_id = ?', binding.sourceRevisionId)
            .map((ref) => ref.sourceId),
    repository: input.repository,
    interventionBudget: new SqliteP5InterventionBudget(input.database),
    p5Settings: input.p5Settings,
    decisionSupportDeliveryPolicy: input.decisionSupportDeliveryPolicy,
    judgmentStandards: input.judgmentStandards,
    judgmentSignals: input.judgmentSignals,
    activeLlmProfile: () => {
      const active = input.userControl.listCognitionModelProfiles().find((profile) => profile.role === 'LLM' && profile.state === 'active');
      return active === undefined ? null : { profileId: active.profileId, generation: active.generation };
    },
    selector: input.selector,
    evidencePackager: input.evidencePackager,
    evidenceAnswer: input.evidenceAnswer,
    queryInterpreter: input.queryInterpreter,
    queryInterpretationAvailable: (exposureId) =>
      input.database.get(
        `SELECT fact_id FROM ct_model_call_facts WHERE subject_kind = 'EXPOSURE' AND subject_id = ? AND call_kind = 'QUERY_INTERPRETATION' LIMIT 1`,
        exposureId,
      ) === undefined,
    retentionDays: input.retentionDays,
    nowMs: () => Date.now(),
    deadlineNowMs: () => performance.now(),
  });
  input.repository.recoverInterruptedRoutePrepares();
  context.purgeExpired();
  return context;
}
