import type { SqliteDatabase } from '../../adapters/sqlite/database.js';
import {
  CognitionOperationStateSchema,
  CognitionStateCorrupt,
  ExplicitCommandResultSchema,
  type CognitionOperationState,
} from '../../modules/cognition/cognition-contract.js';
import { cognitionWorkshopOperationReasonCode } from '../../modules/cognition/cognition-workshop-contract.js';
import { parseQualityFindingOwnerObjectId } from '../../modules/cognition/cognition-quality-contract.js';
import type { WorkshopQualityFinding, WorkshopRow } from './read-model-contract.js';

interface WorkshopProjectionRow {
  operation_id: string;
  state: string;
  final_result: string | null;
  detail_code: string | null;
  result_revision_id: string | null;
  created_at_ms: number;
  updated_at_ms: number;
}

/** Rebuildable global Workshop projection; Cognition remains truth. */
export class CognitionWorkshopReadModel {
  constructor(private readonly db: SqliteDatabase) {}

  applyOperations(operationIds: readonly string[], nowMs = Date.now()): void {
    const ids = [...new Set(operationIds)];
    if (ids.length === 0) return;
    const payload = JSON.stringify(ids);
    this.db.run(
      `DELETE FROM app_cognition_workshop_rows
       WHERE operation_id IN (SELECT CAST(value AS TEXT) FROM json_each(?))
         AND NOT EXISTS (
           SELECT 1 FROM cg_operations AS operation
           WHERE operation.operation_id = app_cognition_workshop_rows.operation_id
         )`,
      payload,
    );
    this.db.run(
      `INSERT INTO app_cognition_workshop_rows (
         operation_id, state, final_result, detail_code, result_revision_id,
         created_at_ms, updated_at_ms, row_updated_at_ms
       )
       SELECT operation.operation_id, operation.state, command.final_result,
              COALESCE(command.final_detail_code, operation.failure_code, operation.last_error_code),
              operation.result_revision_id, operation.created_at_ms, operation.updated_at_ms, ?
       FROM json_each(?) AS selected
       JOIN cg_operations AS operation ON operation.operation_id = CAST(selected.value AS TEXT)
       LEFT JOIN cg_explicit_commands AS command ON command.operation_id = operation.operation_id
       WHERE 1
       ON CONFLICT(operation_id) DO UPDATE SET
         state=excluded.state, final_result=excluded.final_result,
         detail_code=excluded.detail_code, result_revision_id=excluded.result_revision_id,
         created_at_ms=excluded.created_at_ms, updated_at_ms=excluded.updated_at_ms,
         row_updated_at_ms=excluded.row_updated_at_ms`,
      nowMs,
      payload,
    );
    this.db.run(
      `DELETE FROM app_workshop_fts
       WHERE operation_id IN (SELECT CAST(value AS TEXT) FROM json_each(?))`,
      payload,
    );
    this.db.run(
      `WITH selected(operation_id) AS (
         SELECT CAST(value AS TEXT) FROM json_each(?)
       )
       INSERT INTO app_workshop_fts (text, operation_id, artifact_kind, artifact_id)
       SELECT trim(operation.operation_kind || ' ' || operation.state || ' ' ||
                   COALESCE(command.final_result, '') || ' ' ||
                   COALESCE(command.final_detail_code, '') || ' ' ||
                   COALESCE(operation.failure_code, '') || ' ' ||
                   COALESCE(operation.last_error_code, '')),
              operation.operation_id, 'OPERATION', operation.operation_id
       FROM selected
       JOIN cg_operations AS operation USING (operation_id)
       LEFT JOIN cg_explicit_commands AS command USING (operation_id)
       UNION ALL
       SELECT trim(call.call_kind || ' ' || call.status || ' ' || COALESCE(call.error_code, '') ||
                   ' ' || COALESCE(json_extract(call.consolidation_judgment_json, '$.decision'), '') ||
                   ' ' || COALESCE(json_extract(call.consolidation_judgment_json, '$.reasonCode'), '')),
              call.operation_id, 'MODEL_CALL', call.model_call_id
       FROM selected JOIN cg_model_calls AS call USING (operation_id)
       UNION ALL
       SELECT trim('CONSOLIDATION_CUT ' || cut.episode_id || ' ' || cut.cut_seq || ' ' ||
                   cut.allowed_influence_json),
              cut.operation_id, 'CONSOLIDATION_CUT', cut.cut_id
       FROM selected JOIN cg_consolidation_cuts AS cut USING (operation_id)
       UNION ALL
       SELECT trim(interpretation.proposed_type || ' ' ||
                   COALESCE(json_extract(interpretation.applicability_json, '$.summary'), '') || ' ' ||
                   interpretation.rationale_summary || ' ' || interpretation.assertion_status),
              interpretation.operation_id, 'INTERPRETATION', interpretation.interpretation_id
       FROM selected JOIN cg_interpretations AS interpretation USING (operation_id)
       UNION ALL
       SELECT trim(proposal.canonical_statement || ' ' || proposal.cognition_type || ' ' ||
                   COALESCE(json_extract(proposal.applicability_json, '$.summary'), '') || ' ' ||
                   proposal.disposition),
              proposal.operation_id, 'PROPOSAL', proposal.proposal_id
       FROM selected JOIN cg_proposals AS proposal USING (operation_id)
       UNION ALL
       SELECT trim(candidate.relation_type || ' ' || candidate.state || ' ' ||
                   COALESCE(candidate.explanation, '')),
              candidate.operation_id, 'RELATION_CANDIDATE', candidate.candidate_id
       FROM selected JOIN cg_relation_candidates AS candidate USING (operation_id)
       UNION ALL
       SELECT trim(admission.decision || ' ' || admission.reason_code || ' ' ||
                   COALESCE(admission.explanation, '')),
              admission.operation_id, 'ADMISSION', admission.admission_decision_id
       FROM selected JOIN cg_admission_decisions AS admission USING (operation_id)`,
      payload,
    );
  }

  applyQualityFindingVersions(ownerObjectIds: readonly string[]): void {
    const versions = [...new Set(ownerObjectIds)].map(parseQualityFindingOwnerObjectId);
    if (versions.some((version) => version === null)) throw new CognitionStateCorrupt();
    if (versions.length === 0) return;
    const payload = JSON.stringify(versions);
    const changed = this.db.run(
      `INSERT INTO app_cognition_workshop_findings (
         finding_key, finding_version, finding_kind, object_kind, object_id,
         cognition_ids_json, detail_json, status, active_from_ms, evaluated_at_ms
       )
       SELECT finding.finding_key, finding.finding_version, finding.finding_kind,
              finding.object_kind, finding.object_id, finding.cognition_ids_json,
              finding.detail_json, finding.status, finding.active_from_ms, finding.evaluated_at_ms
       FROM json_each(?) AS selected
       JOIN cg_quality_finding_versions AS finding
         ON finding.finding_key = selected.value ->> '$.findingKey'
        AND finding.finding_version = CAST(selected.value ->> '$.findingVersion' AS INTEGER)
       ON CONFLICT(finding_key, finding_version) DO NOTHING`,
      payload,
    ).changes;
    const existing =
      this.db.get<{ count: number }>(
        `SELECT COUNT(*) AS count FROM json_each(?) AS selected
       JOIN app_cognition_workshop_findings AS finding
         ON finding.finding_key = selected.value ->> '$.findingKey'
        AND finding.finding_version = CAST(selected.value ->> '$.findingVersion' AS INTEGER)`,
        payload,
      )?.count ?? 0;
    if (changed > versions.length || existing !== versions.length) throw new CognitionStateCorrupt();
  }

  listQualityFindings(input: {
    limit: number;
    highSequence: number;
    beforeSequence: number;
    statuses: readonly ('OPEN' | 'RESOLVED')[];
  }): WorkshopQualityFinding[] {
    const predicates = ['projection_seq <= ?', 'projection_seq < ?'];
    const parameters: Array<string | number> = [input.highSequence, input.beforeSequence];
    if (input.statuses.length > 0) {
      predicates.push(`status IN (${input.statuses.map(() => '?').join(', ')})`);
      parameters.push(...input.statuses);
    }
    parameters.push(input.limit);
    return this.db
      .all<{
        projection_seq: number;
        finding_key: string;
        finding_version: number;
        finding_kind: string;
        object_kind: string;
        object_id: string;
        cognition_ids_json: string;
        detail_json: string;
        status: 'OPEN' | 'RESOLVED';
        active_from_ms: number;
        evaluated_at_ms: number;
      }>(
        `SELECT projection_seq, finding_key, finding_version, finding_kind, object_kind, object_id,
              cognition_ids_json, detail_json, status, active_from_ms, evaluated_at_ms
       FROM app_cognition_workshop_findings
       WHERE ${predicates.join(' AND ')}
       ORDER BY projection_seq DESC LIMIT ?`,
        ...parameters,
      )
      .map((row) => ({
        findingKey: row.finding_key,
        findingVersion: row.finding_version,
        findingKind: row.finding_kind,
        objectKind: row.object_kind,
        objectId: row.object_id,
        cognitionIds: JSON.parse(row.cognition_ids_json) as string[],
        detail: JSON.parse(row.detail_json) as Record<string, string | number | boolean | null>,
        status: row.status,
        activeFromMs: row.active_from_ms,
        evaluatedAtMs: row.evaluated_at_ms,
        projectionSequence: row.projection_seq,
      }));
  }

  qualityHighSequence(): number {
    return this.db.get<{ high: number }>('SELECT COALESCE(MAX(projection_seq), 0) AS high FROM app_cognition_workshop_findings')?.high ?? 0;
  }

  list(input: {
    limit: number;
    cursor: { createdAtMs: number; operationId: string } | null;
    snapshotHighRowId: string;
    states: readonly CognitionOperationState[];
  }): WorkshopRow[] {
    const predicates = ['rowid <= CAST(? AS INTEGER)'];
    const parameters: Array<string | number> = [input.snapshotHighRowId];
    if (input.states.length > 0) {
      predicates.push(`state IN (${input.states.map(() => '?').join(', ')})`);
      parameters.push(...input.states);
    }
    if (input.cursor !== null) {
      predicates.push('(created_at_ms < ? OR (created_at_ms = ? AND operation_id < ?))');
      parameters.push(input.cursor.createdAtMs, input.cursor.createdAtMs, input.cursor.operationId);
    }
    parameters.push(input.limit);
    return this.db
      .all<WorkshopProjectionRow>(
        `SELECT operation_id, state, final_result, detail_code, result_revision_id,
              created_at_ms, updated_at_ms
       FROM app_cognition_workshop_rows
       ${predicates.length === 0 ? '' : `WHERE ${predicates.join(' AND ')}`}
       ORDER BY created_at_ms DESC, operation_id DESC LIMIT ?`,
        ...parameters,
      )
      .map(toWorkshopRow);
  }

  snapshotHighRowId(): string {
    return (
      this.db.get<{ high_row_id: string }>(
        `SELECT CAST(COALESCE(MAX(rowid), 0) AS TEXT) AS high_row_id
       FROM app_cognition_workshop_rows`,
      )?.high_row_id ?? '0'
    );
  }

  count(input: { snapshotHighRowId: string; states: readonly CognitionOperationState[] }): number {
    return (
      this.db.get<{ count: number }>(
        `SELECT COUNT(*) AS count FROM app_cognition_workshop_rows
       WHERE rowid <= CAST(? AS INTEGER)
         ${input.states.length === 0 ? '' : `AND state IN (${input.states.map(() => '?').join(', ')})`}`,
        input.snapshotHighRowId,
        ...input.states,
      )?.count ?? 0
    );
  }

  row(operationId: string): WorkshopRow | null {
    const row = this.db.get<WorkshopProjectionRow>(
      `SELECT operation_id, state, final_result, detail_code, result_revision_id,
              created_at_ms, updated_at_ms
       FROM app_cognition_workshop_rows WHERE operation_id = ?`,
      operationId,
    );
    return row === undefined ? null : toWorkshopRow(row);
  }
}

function toWorkshopRow(row: WorkshopProjectionRow): WorkshopRow {
  const state = CognitionOperationStateSchema.safeParse(row.state);
  const finalResult = row.final_result === null ? null : ExplicitCommandResultSchema.safeParse(row.final_result);
  if (!state.success || (finalResult !== null && !finalResult.success)) {
    throw new CognitionStateCorrupt();
  }
  return {
    operationId: row.operation_id,
    state: state.data,
    finalResult: finalResult?.data ?? null,
    detailCode: cognitionWorkshopOperationReasonCode(row.detail_code),
    resultRevisionId: row.result_revision_id,
    createdAtMs: row.created_at_ms,
    updatedAtMs: row.updated_at_ms,
  };
}
