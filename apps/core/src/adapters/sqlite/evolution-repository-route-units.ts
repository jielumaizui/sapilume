import { createHash } from 'node:crypto';
import type { ModelRouteEvaluationUnit } from '../../modules/evolution/evolution-model-route-persistence-contract.js';
import type { SqliteDatabase } from './database.js';

export function insertModelRouteUnits(
  db: SqliteDatabase,
  evaluationId: string,
  intent: 'NEW_CANDIDATE' | 'RENEW_ACTIVE' | 'REQUALIFY_SUSPENDED',
  units: readonly ModelRouteEvaluationUnit[],
  startOrdinal = 0,
): void {
  for (const [index, unit] of units.entries()) {
    db.run(
      `INSERT INTO ev_evaluation_units (evaluation_id, ordinal, unit_id, group_id, split, refs_json, blind_left_arm)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      evaluationId,
      startOrdinal + index,
      unit.unitId,
      unit.groupId,
      unit.split,
      JSON.stringify(
        unit.purpose === 'EVIDENCE_ANSWER'
          ? { consumer: 'MODEL_ROUTE_QA', feedbackRefs: [], runIds: [unit.runId], packId: unit.packId }
          : {
              consumer: unit.purpose === 'COGNITION_INTERPRETATION' ? 'MODEL_ROUTE_INTERPRETATION' : 'MODEL_ROUTE_CONSOLIDATION',
              originalOperationId: unit.operationId,
              terminalAtMs: unit.observedAtMs,
            },
      ),
      intent === 'RENEW_ACTIVE'
        ? null
        : createHash('sha256')
              .update(JSON.stringify([evaluationId, unit.unitId]))
              .digest()[0]! %
              2 ===
            0
          ? 'BASELINE'
          : 'CANDIDATE',
    );
  }
}
