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
