import { RunFeedbackCommand } from '../application/run-feedback-command.js';
import { JudgmentFeedbackObserver } from '../application/judgment-feedback-observer.js';
import type { CoreStack } from './core-stack-contract.js';
import type { JudgmentSignals } from '../modules/cognition/judgment-signals.js';
import type { SqliteCognitionExternalEvidencePlanStore } from '../adapters/sqlite/cognition-external-evidence-plan-store.js';
import type { SqliteDatabase } from '../adapters/sqlite/database.js';
import type { AgentRuntime } from '../modules/agent-runtime/agent-runtime.js';
import type { Context } from '../modules/context/context.js';

export function bindP5DeliveryObservers(
  database: SqliteDatabase,
  plans: SqliteCognitionExternalEvidencePlanStore,
  context: Context,
  agentRuntime: AgentRuntime,
): void {
  context.attachJudgmentDeliveryObserver((packId) => plans.reconcileDeliveredForPack(packId, Date.now()));
  context.attachJudgmentDeliveryReconciler(() => plans.reconcileDelivered(Date.now()));
  agentRuntime.attachJudgmentDeliveryObserver((exposureId) => {
    const pack = database.get<{ pack_id: string }>('SELECT pack_id FROM ct_p5_decision_pack_bindings WHERE exposure_id = ?', exposureId);
    if (pack !== undefined) plans.reconcileDeliveredForPack(pack.pack_id, Date.now());
  });
  plans.reconcileDelivered(Date.now());
}

export function buildP5RunFeedback(
  database: SqliteDatabase,
  input: Pick<CoreStack, 'dataLifecycle' | 'sourceEvidence' | 'agentRuntime' | 'context' | 'evolution' | 'p5Settings' | 'judgmentReviews'> & {
    readonly judgmentSignals: JudgmentSignals;
  },
): RunFeedbackCommand {
  return new RunFeedbackCommand({
    transact: <T>(operation: () => T): T => database.transaction(operation),
    dataLifecycle: input.dataLifecycle,
    sourceEvidence: input.sourceEvidence,
    agentRuntime: input.agentRuntime,
    context: input.context,
    invalidateEvolutionCut: (sourceId, runIds) => input.evolution.invalidateForFeedbackChange(sourceId, runIds),
    observeEvolutionFeedback: (event) => input.evolution.observeFeedback(event),
    judgmentFeedback: new JudgmentFeedbackObserver(
      input.agentRuntime,
      input.context,
      input.judgmentSignals,
      input.p5Settings,
      input.judgmentReviews,
      input.evolution,
    ),
    judgmentReviews: input.judgmentReviews,
  });
}
