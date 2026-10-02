import { canonicalJsonScj1 } from '../../support/canonical-json.js';
import { CognitionReadinessScanSchema, type CognitionReadinessScan } from '../../modules/cognition/cognition-readiness-contract.js';
import { CognitionOperationStore } from './cognition-operation-store.js';

/** Event scan progress belongs to the original Cognition owner; it does not reopen operations. */
export abstract class CognitionReadinessStore extends CognitionOperationStore {
  requestReadinessRecovery(scan: CognitionReadinessScan | null): void {
    const current = this.readReadinessRecovery();
    if (scan === null && current === null) return;
    if (scan !== null && current !== null && current.generation === scan.generation && canonicalJsonScj1(current.snapshot) === canonicalJsonScj1(scan.snapshot))
      return;
    this.requireOne(this.db.run('UPDATE cg_owner_state SET readiness_scan_json = ? WHERE owner_id = 1', scan === null ? null : canonicalJsonScj1(scan)));
  }

  readReadinessRecovery(): CognitionReadinessScan | null {
    const row = this.db.get<{ readiness_scan_json: string | null }>('SELECT readiness_scan_json FROM cg_owner_state WHERE owner_id = 1');
    return row?.readiness_scan_json == null ? null : CognitionReadinessScanSchema.parse(JSON.parse(row.readiness_scan_json));
  }

  blockedReadinessSubjects(afterSubjectKey: string | null, limit: number) {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 20) throw new Error('COGNITION_READINESS_PAGE_INVALID');
    return this.db.all<{ subjectKey: string; blockedOperationId: string }>(
      `SELECT trigger.subject_key AS subjectKey,operation.operation_id AS blockedOperationId
       FROM cg_distillation_states AS subject JOIN cg_triggers AS trigger ON trigger.subject_key = subject.subject_key
       JOIN cg_operations AS operation ON operation.trigger_id = trigger.trigger_id
       WHERE subject.subject_key > ? AND trigger.kind = 'AUTOMATIC_WINDOW'
         AND operation.operation_kind = 'INTERPRETATION' AND operation.state IN ('blocked_model_setup','blocked_permission')
         AND NOT EXISTS (SELECT 1 FROM cg_model_attempt_facts AS attempt WHERE attempt.operation_id = operation.operation_id)
         AND NOT EXISTS (SELECT 1 FROM cg_triggers AS newerTrigger JOIN cg_operations AS newer ON newer.trigger_id = newerTrigger.trigger_id
           WHERE newerTrigger.subject_key = subject.subject_key AND newer.rowid > operation.rowid)
       ORDER BY subject.subject_key LIMIT ?`,
      afterSubjectKey ?? '',
      limit,
    );
  }

  readinessAttempted(subjectKey: string, generation: string): boolean {
    return (
      this.db.get(
        'SELECT 1 FROM cg_triggers WHERE subject_key = ? AND request_id_fingerprint = ? AND readiness_ref_json IS NOT NULL',
        subjectKey,
        generation,
      ) !== undefined
    );
  }

  readinessCoverageStart(operationId: string): number | null {
    return (
      this.db.get<{ startSeq: number | null }>(
        `SELECT json_extract(blockedTrigger.window_plan_json,'$.startSeq') AS startSeq
       FROM cg_operations AS operation JOIN cg_triggers AS trigger ON trigger.trigger_id = operation.trigger_id
       JOIN cg_operations AS blocked ON blocked.operation_id = json_extract(trigger.readiness_ref_json,'$.blockedOperationId')
       JOIN cg_triggers AS blockedTrigger ON blockedTrigger.trigger_id = blocked.trigger_id
       WHERE operation.operation_id = ?`,
        operationId,
      )?.startSeq ?? null
    );
  }

  advanceReadinessRecovery(generation: string, afterSubjectKey: string | null, complete: boolean): void {
    this.requireOne(
      this.db.run(
        `UPDATE cg_owner_state SET readiness_scan_json = json_set(readiness_scan_json,'$.afterSubjectKey',?,'$.complete',json(?))
       WHERE owner_id = 1 AND json_extract(readiness_scan_json,'$.generation') = ?`,
        afterSubjectKey,
        complete ? 'true' : 'false',
        generation,
      ),
    );
  }
}
