import { randomUUID } from 'node:crypto';
import { readCognitionFailureTraces } from './cognition-failure-trace-reader.js';
import type { CognitionFailureTrace } from '../../modules/cognition/cognition-failure-trace.js';
import { CognitionConsolidationJudgmentSchema } from '../../modules/cognition/cognition-consolidation-contract.js';
import { CognitionOperationStateSchema, CognitionStateCorrupt, type CognitionTargetSpanRef } from '../../modules/cognition/cognition-contract.js';
import { CognitionWindowBoundaryReviewSchema, CognitionWindowContentResultSchema } from '../../modules/cognition/cognition-model-port.js';
import type {
  CognitionAdmissionDecisionInsert,
  CognitionCommandFinalization,
  CognitionCommandRecord,
  CognitionExplicitCommandInsert,
  CognitionInterpretationInsert,
  CognitionJudgmentStandardProposalPayloadInsert,
  CognitionModelCallInsert,
  CognitionModelAttemptInsert,
  CognitionModelAttemptSettlement,
  CognitionModelAttemptSummary,
  CognitionModelPreparation,
  CognitionOperationClaim,
  CognitionOperationInsert,
  CognitionOperationRecord,
  CognitionOperationTransition,
  CognitionProposalInsert,
  CognitionProposalRecord,
  CognitionSuccessfulModelOutput,
  CognitionTriggerInsert,
} from '../../modules/cognition/cognition-persistence-contract.js';
import type { ReadModelStore } from '../../support/read-models/read-model-store.js';
import { type CognitionInterpretationRow, decodeCognitionInterpretationRow } from './cognition-interpretation-row-codec.js';
import {
  cognitionModelAttemptSummary,
  hasUnsettledCognitionModelRound,
  insertCognitionModelAttempt,
  settleCognitionModelAttempt,
} from './cognition-model-attempt-store.js';
import { type CommandRow, commandFromRow, OPERATION_SELECT, type OperationJoinRow, operationFromRow } from './cognition-operation-row-codec.js';
import { temporalColumns, temporalValidityFromRow } from './cognition-temporal-columns.js';
import type { SqliteDatabase } from './database.js';
import { cognitionModelPurposeFor } from '../../modules/cognition/cognition-model-permission.js';
import { insertJudgmentStandardProposalPayload, judgmentStandardProposalPayloadDigest } from './cognition-judgment-standard-proposal-store.js';
import { CognitionProposalRecordSchema } from './cognition-proposal-row-schema.js';

const NON_TERMINAL_STATES = ['received', 'waiting_for_evidence', 'target_resolved', 'interpreting', 'retry_pending', 'applying'] as const;

/** Persists Cognition operations and their read-model invalidations atomically. */
export class CognitionOperationStore {
  constructor(
    protected readonly db: SqliteDatabase,
    protected readonly readModels: ReadModelStore,
  ) {}

  insertTrigger(record: CognitionTriggerInsert): void {
    this.requireOne(
      this.db.run(
        `INSERT INTO cg_triggers
           (trigger_id, kind, source_id, source_revision_id, request_id_fingerprint,
            target_span_refs_json, context_span_refs_json, observed_deletion_generation,
            processor_version, priority, created_at_ms, subject_key, readiness_ref_json)
         VALUES (?, ?, (SELECT source_id FROM se_source_revisions WHERE source_revision_id = ?),
                 ?, ?, '[]', '[]', ?, ?, ?, ?, ?, ?)`,
        record.triggerId,
        record.kind,
        record.sourceRevisionId,
        record.sourceRevisionId,
        record.requestIdFingerprint,
        record.observedDeletionGeneration,
        record.processorVersion,
        record.priority,
        record.createdAtMs,
        record.subjectKey ?? null,
        record.readinessRef === undefined ? null : JSON.stringify(record.readinessRef),
      ),
    );
  }

  insertOperation(record: CognitionOperationInsert): void {
    this.db.transaction(() => {
      this.requireOne(
        this.db.run(
          `INSERT INTO cg_operations
           (operation_id, trigger_id, operation_kind, model_purpose, state, input_digest, permission_snapshot_json,
            policy_evaluation_id, policy_candidate_id, policy_validity_generation, policy_payload_digest, guidance_asset_id,
            user_max_rounds, effective_max_rounds,
            interpretation_rounds, retry_count, due_at_ms, waiting_deadline_ms,
            last_error_code, claim_token, claimed_at_ms, lease_until_ms,
            result_revision_id, failure_code, created_at_ms, updated_at_ms, terminal_at_ms,
            started_at_ms, finished_at_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)`,
          record.operationId,
          record.triggerId,
          record.operationKind,
          record.modelPurpose ?? cognitionModelPurposeFor(record.operationKind),
          record.state,
          record.inputDigest,
          record.permissionSnapshot === null ? null : JSON.stringify(record.permissionSnapshot),
          record.policyEvaluationId ?? null,
          record.policyCandidateId ?? null,
          record.policyValidityGeneration ?? null,
          record.policyPayloadDigest ?? null,
          record.guidanceAssetId ?? null,
          record.userMaxRounds ?? null,
          record.effectiveMaxRounds ?? null,
          record.interpretationRounds,
          record.retryCount,
          record.nextRunAtMs,
          record.waitingDeadlineMs,
          record.lastErrorCode,
          record.claimToken,
          record.claimedAtMs,
          record.leaseUntilMs,
          record.resultRevisionId,
          record.failureCode,
          record.createdAtMs,
          record.updatedAtMs,
          record.terminalAtMs,
          record.terminalAtMs,
        ),
      );
      this.recordSourceOperationChange(record.operationId, record.createdAtMs);
      this.recordOperationProjectionChange(record.operationId, record.createdAtMs);
    });
  }

  insertExplicitCommand(record: CognitionExplicitCommandInsert): void {
    this.requireOne(
      this.db.run(
        `INSERT INTO cg_explicit_commands
           (command_id, operation_id, channel, command_kind, command_text, use_for_evolution,
            caller_idempotency_key, agent_registration_id, target_hint_json, target_cognition_id, final_result,
            final_cognition_id, final_detail_code, notification_delivered_at_ms,
            created_at_ms, finalized_at_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        record.commandId,
        record.operationId,
        record.channel,
        record.kind,
        record.commandText,
        record.useForEvolution ? 1 : 0,
        record.callerIdempotencyKey,
        record.agentRegistrationId,
        record.targetHint === null ? null : JSON.stringify(record.targetHint),
        record.targetCognitionId,
        record.finalResult,
        record.finalCognitionId,
        record.finalDetailCode,
        record.notificationDeliveredAtMs,
        record.createdAtMs,
        record.finalizedAtMs,
      ),
    );
  }

  redactEvolutionCorrectionText(commandId: string): void {
    this.requireOne(
      this.db.run(
        "UPDATE cg_explicit_commands SET command_text = '' WHERE command_id = ? AND command_kind = 'CORRECT' AND use_for_evolution = 1 AND command_text <> ''",
        commandId,
      ),
    );
  }

  creationOperationForRevision(revisionId: string): string | null {
    return (
      this.db.get<{ operationId: string }>('SELECT created_by_operation_id AS operationId FROM cg_revisions WHERE cognitive_revision_id = ?', revisionId)
        ?.operationId ?? null
    );
  }

  getOperation(operationId: string): CognitionOperationRecord | null {
    const row = this.db.get<OperationJoinRow>(`${OPERATION_SELECT} WHERE operation.operation_id = ?`, operationId);
    return row === undefined ? null : operationFromRow(row);
  }

  getOperationInputDigest(operationId: string): string | null {
    const row = this.db.get<{ input_digest: unknown }>(
      `SELECT operation.input_digest FROM cg_operations AS operation
       JOIN cg_triggers AS trigger ON trigger.trigger_id = operation.trigger_id
       WHERE operation.operation_id = ?`,
      operationId,
    );
    if (row === undefined) return null;
    if (typeof row.input_digest !== 'string' || row.input_digest.length === 0) throw new CognitionStateCorrupt();
    return row.input_digest;
  }

  getOperationState(operationId: string): CognitionOperationRecord['state'] | null {
    const row = this.db.get<{ state: string }>('SELECT state FROM cg_operations WHERE operation_id = ?', operationId);
    if (row === undefined) return null;
    const parsed = CognitionOperationStateSchema.safeParse(row.state);
    if (!parsed.success) throw new CognitionStateCorrupt();
    return parsed.data;
  }

  listEvolutionFailureTraces(limit: number): readonly CognitionFailureTrace[] {
    return readCognitionFailureTraces(this.db, limit);
  }

  listEvolutionFailureTracesAfter(afterSeq: number, limit: number): readonly CognitionFailureTrace[] {
    return readCognitionFailureTraces(this.db, limit, afterSeq);
  }

  listModelRouteTraces(operationKind: 'INTERPRETATION' | 'CONSOLIDATION', limit: number): readonly CognitionFailureTrace[] {
    return readCognitionFailureTraces(this.db, limit, undefined, operationKind);
  }

  findCommandByIdempotency(channel: string, callerIdempotencyKey: string): CognitionCommandRecord | null {
    const row = this.db.get<CommandRow>('SELECT * FROM cg_explicit_commands WHERE channel = ? AND caller_idempotency_key = ?', channel, callerIdempotencyKey);
    return row === undefined ? null : commandFromRow(row);
  }

  findCommandByOperationId(operationId: string): CognitionCommandRecord | null {
    const row = this.db.get<CommandRow>('SELECT * FROM cg_explicit_commands WHERE operation_id = ?', operationId);
    return row === undefined ? null : commandFromRow(row);
  }

  findActiveCommandByTarget(cognitionId: string): CognitionCommandRecord | null {
    const row = this.db.get<CommandRow>(
      `SELECT * FROM cg_explicit_commands
       WHERE target_cognition_id = ? AND finalized_at_ms IS NULL`,
      cognitionId,
    );
    return row === undefined ? null : commandFromRow(row);
  }

  findCommandById(commandId: string): CognitionCommandRecord | null {
    const row = this.db.get<CommandRow>('SELECT * FROM cg_explicit_commands WHERE command_id = ?', commandId);
    return row === undefined ? null : commandFromRow(row);
  }

  updateTriggerTargetRefs(
    triggerId: string,
    sourceRevisionId: string | null,
    targetSpanRefs: readonly CognitionTargetSpanRef[],
    contextSpanRefs: readonly CognitionTargetSpanRef[],
    observedDeletionGeneration: number,
  ): void {
    this.requireOne(
      this.db.run(
        `UPDATE cg_triggers
         SET source_id = (
               SELECT source_id FROM se_source_revisions WHERE source_revision_id = ?
             ),
             source_revision_id = ?, target_span_refs_json = ?, context_span_refs_json = ?,
             observed_deletion_generation = ?
         WHERE trigger_id = ?`,
        sourceRevisionId,
        sourceRevisionId,
        JSON.stringify(targetSpanRefs),
        JSON.stringify(contextSpanRefs),
        observedDeletionGeneration,
        triggerId,
      ),
    );
  }

  claimDue(nowMs: number, limit: number, leaseMs: number): CognitionOperationClaim[] {
    // Match the existing partial index predicate so SQLite can exclude terminal
    // history. The narrower due-state predicate below still decides eligibility.
    const due = this.db.all<{ operation_id: string }>(
      `SELECT operation.operation_id
       FROM cg_operations AS operation
       JOIN cg_triggers AS trigger ON trigger.trigger_id = operation.trigger_id
       WHERE operation.claim_token IS NULL
         AND operation.state IN (
           'received', 'waiting_for_evidence', 'target_resolved', 'interpreting',
           'retry_pending', 'applying', 'failed', 'conflict'
         )
         AND (
           (operation.state IN ('received', 'waiting_for_evidence', 'retry_pending', 'target_resolved')
             AND COALESCE(operation.due_at_ms, operation.created_at_ms) <= ?)
           OR (operation.state = 'applying'
             AND COALESCE(operation.due_at_ms, operation.created_at_ms) <= ?)
         )
       ORDER BY trigger.priority DESC, operation.created_at_ms ASC
       LIMIT ?`,
      nowMs,
      nowMs,
      limit,
    );
    const claims: CognitionOperationClaim[] = [];
    for (const { operation_id: operationId } of due) {
      const claimToken = randomUUID();
      const claimedAtMs = Date.now();
      const leaseUntilMs = claimedAtMs + leaseMs;
      const claimed = this.db.run(
        `UPDATE cg_operations
         SET claim_token = ?, claimed_at_ms = ?, lease_until_ms = ?, updated_at_ms = ?,
             started_at_ms = COALESCE(started_at_ms, ?)
         WHERE operation_id = ? AND claim_token IS NULL
           AND (state IN ('received', 'waiting_for_evidence', 'retry_pending', 'target_resolved') OR state = 'applying')`,
        claimToken,
        claimedAtMs,
        leaseUntilMs,
        claimedAtMs,
        claimedAtMs,
        operationId,
      );
      if (claimed.changes !== 1) {
        continue;
      }
      claims.push({ operationId, claimToken, claimedAtMs, leaseUntilMs });
    }
    return claims;
  }

  renewClaim(operationId: string, claimToken: string, leaseUntilMs: number): boolean {
    return (
      this.db.run(
        `UPDATE cg_operations SET lease_until_ms = ?, updated_at_ms = ?
         WHERE operation_id = ? AND claim_token = ?`,
        leaseUntilMs,
        Date.now(),
        operationId,
        claimToken,
      ).changes === 1
    );
  }

  recoverExpiredClaims(nowMs: number, errorCode: string): number {
    const nonTerminal = NON_TERMINAL_STATES.map(() => '?').join(', ');
    return this.db.transaction(() => {
      this.db.run(
        `UPDATE cg_model_attempt_facts
         SET state = 'UNKNOWN', error_code = 'MODEL_ATTEMPT_UNSETTLED', settled_at_ms = ?
         WHERE state = 'SENT' AND operation_id IN (
           SELECT operation_id FROM cg_operations
           WHERE claim_token IS NOT NULL AND lease_until_ms <= ? AND state = 'interpreting'
         )`,
        nowMs,
        nowMs,
      );
      return this.db.run(
        `UPDATE cg_operations
       SET claim_token = NULL, claimed_at_ms = NULL, lease_until_ms = NULL,
           due_at_ms = ?, last_error_code = ?, updated_at_ms = ?,
           state = CASE WHEN state = 'interpreting' THEN 'retry_pending' ELSE state END
       WHERE claim_token IS NOT NULL AND lease_until_ms <= ?
         AND state IN (${nonTerminal})`,
        nowMs,
        errorCode,
        nowMs,
        nowMs,
        ...NON_TERMINAL_STATES,
      ).changes;
    });
  }

  transitionOperation(operationId: string, claimToken: string, transition: CognitionOperationTransition): boolean {
    const changedAtMs = Date.now();
    const assignments: string[] = ['state = ?', 'updated_at_ms = ?'];
    const parameters: Array<string | number | null> = [transition.state, changedAtMs];
    const push = (column: string, value: string | number | null | undefined): void => {
      if (value !== undefined) {
        assignments.push(`${column} = ?`);
        parameters.push(value);
      }
    };
    if (transition.permissionSnapshot !== undefined) {
      assignments.push('permission_snapshot_json = ?');
      parameters.push(transition.permissionSnapshot === null ? null : JSON.stringify(transition.permissionSnapshot));
    }
    push('interpretation_rounds', transition.interpretationRounds);
    push('retry_count', transition.retryCount);
    push('due_at_ms', transition.nextRunAtMs);
    push('waiting_deadline_ms', transition.waitingDeadlineMs);
    push('last_error_code', transition.lastErrorCode);
    push('result_revision_id', transition.resultRevisionId);
    push('failure_code', transition.failureCode);
    push('terminal_at_ms', transition.terminalAtMs);
    if (transition.terminalAtMs !== undefined && transition.terminalAtMs !== null) {
      push('finished_at_ms', transition.terminalAtMs);
    }
    if (transition.releaseClaim === true) {
      assignments.push('claim_token = NULL', 'claimed_at_ms = NULL', 'lease_until_ms = NULL');
    }
    return this.db.transaction(() => {
      const changed =
        this.db.run(
          `UPDATE cg_operations SET ${assignments.join(', ')}
         WHERE operation_id = ? AND claim_token = ?`,
          ...parameters,
          operationId,
          claimToken,
        ).changes === 1;
      if (changed) {
        this.recordSourceOperationChange(operationId, changedAtMs);
        this.recordOperationProjectionChange(operationId, changedAtMs);
        this.invalidateQualityForConsolidationTransition(operationId, changedAtMs);
      }
      return changed;
    });
  }

  finalizeCommand(commandId: string, finalization: CognitionCommandFinalization): boolean {
    return (
      this.db.run(
        `UPDATE cg_explicit_commands
         SET final_result = ?, final_cognition_id = ?, final_detail_code = ?, finalized_at_ms = ?
         WHERE command_id = ? AND final_result IS NULL`,
        finalization.finalResult,
        finalization.finalCognitionId,
        finalization.finalDetailCode,
        finalization.finalizedAtMs,
        commandId,
      ).changes === 1
    );
  }

  finalizeCommandForOperation(operationId: string, finalization: CognitionCommandFinalization): boolean {
    return (
      this.db.run(
        `UPDATE cg_explicit_commands
         SET final_result = ?, final_cognition_id = ?, final_detail_code = ?, finalized_at_ms = ?
         WHERE operation_id = ? AND final_result IS NULL`,
        finalization.finalResult,
        finalization.finalCognitionId,
        finalization.finalDetailCode,
        finalization.finalizedAtMs,
        operationId,
      ).changes === 1
    );
  }

  markCommandNotificationDelivered(commandId: string, deliveredAtMs: number): boolean {
    return (
      this.db.run(
        `UPDATE cg_explicit_commands SET notification_delivered_at_ms = ?
         WHERE command_id = ? AND final_result IS NOT NULL AND notification_delivered_at_ms IS NULL`,
        deliveredAtMs,
        commandId,
      ).changes === 1
    );
  }

  private recordSourceOperationChange(operationId: string, createdAtMs: number): void {
    const source = this.db.get<{ source_id: string }>(
      `SELECT revision.source_id
       FROM cg_operations AS operation
       JOIN cg_triggers AS trigger ON trigger.trigger_id = operation.trigger_id
       JOIN se_source_revisions AS revision ON revision.source_revision_id = trigger.source_revision_id
       WHERE operation.operation_id = ?`,
      operationId,
    );
    if (source === undefined) return;
    this.readModels.recordOwnerChange({
      space: 'sources',
      ownerKind: 'SOURCE',
      ownerObjectId: source.source_id,
      dueAtMs: createdAtMs,
      createdAtMs,
      summaryDelta: 0,
    });
  }

  protected recordOperationProjectionChange(operationId: string, createdAtMs: number): void {
    this.readModels.recordOwnerChange({
      space: 'workshop',
      ownerKind: 'OPERATION',
      ownerObjectId: operationId,
      dueAtMs: createdAtMs,
      createdAtMs,
      summaryDelta: 0,
    });
    this.readModels.recordOwnerChange({
      space: 'garden',
      ownerKind: 'OPERATION',
      ownerObjectId: operationId,
      dueAtMs: createdAtMs,
      createdAtMs,
      summaryDelta: 0,
    });
  }

  private invalidateQualityForConsolidationTransition(operationId: string, changedAtMs: number): void {
    const invalidated = this.db.run(
      `UPDATE cg_quality_evaluation_state
       SET due_at_ms=MIN(due_at_ms, ?), last_cognition_watermark=NULL,
           sweep_token=NULL, sweep_stage='IDLE', scan_after_key=NULL,
           sweep_cognition_watermark=NULL, sweep_source_watermark=NULL
       WHERE state_id=1 AND EXISTS (
         SELECT 1 FROM cg_operations
         WHERE operation_id=? AND operation_kind='CONSOLIDATION'
       )`,
      changedAtMs,
      operationId,
    );
    if (invalidated.changes === 0) return;
    this.requireOne(invalidated);
    this.db.run('DELETE FROM cg_quality_evaluation_seen');
  }

  insertModelCall(record: CognitionModelCallInsert): void {
    this.requireOne(
      this.db.run(
        `INSERT INTO cg_model_calls
           (model_call_id, operation_id, round_no, http_attempts, repair_used,
            latency_ms, status, error_code, call_kind, model_purpose, model_profile_fingerprint,
            input_token_count, output_token_count, cost_microunits,
            input_binding_digest, attempt_limit, repair_limit, usage_completeness,
            window_content_result_json, window_boundary_review_json,
            consolidation_judgment_json, created_at_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        record.modelCallId,
        record.operationId,
        record.roundNo,
        record.httpAttempts,
        record.repairUsed,
        record.latencyMs,
        record.status,
        record.errorCode,
        record.callKind,
        record.modelPurpose ?? cognitionModelPurposeFor(record.callKind),
        record.modelProfileFingerprint,
        record.inputTokenCount,
        record.outputTokenCount,
        record.costMicrounits,
        record.inputBindingDigest ?? null,
        record.attemptLimit ?? null,
        record.repairLimit ?? null,
        record.usageCompleteness ?? 'UNAVAILABLE',
        record.windowContentResult === null ? null : JSON.stringify(record.windowContentResult),
        record.windowBoundaryReview === null ? null : JSON.stringify(record.windowBoundaryReview),
        record.consolidationJudgment === null ? null : JSON.stringify(record.consolidationJudgment),
        record.createdAtMs,
      ),
    );
  }

  freezeModelPreparation(operationId: string, claimToken: string, preparation: CognitionModelPreparation): boolean {
    return (
      this.db.run(
        `UPDATE cg_operations SET model_preparation_json = ?, updated_at_ms = ?
       WHERE operation_id = ? AND claim_token = ? AND model_preparation_json IS NULL
         AND state IN ('target_resolved', 'retry_pending')`,
        JSON.stringify(preparation),
        Date.now(),
        operationId,
        claimToken,
      ).changes === 1
    );
  }

  insertModelAttempt(record: CognitionModelAttemptInsert): void {
    insertCognitionModelAttempt(this.db, record);
  }

  settleModelAttempt(attemptId: string, settlement: CognitionModelAttemptSettlement): void {
    settleCognitionModelAttempt(this.db, attemptId, settlement);
  }

  modelAttemptSummary(modelCallId: string): CognitionModelAttemptSummary {
    return cognitionModelAttemptSummary(this.db, modelCallId);
  }

  hasUnsettledModelRound(operationId: string): boolean {
    return hasUnsettledCognitionModelRound(this.db, operationId);
  }

  successfulModelOutput(operationId: string): CognitionSuccessfulModelOutput | null {
    const row = this.db.get<{
      model_call_id: string;
      round_no: number;
      window_content_result_json: string | null;
      window_boundary_review_json: string | null;
      consolidation_judgment_json: string | null;
    }>(
      `SELECT model_call_id, round_no, window_content_result_json, window_boundary_review_json,
              consolidation_judgment_json
       FROM cg_model_calls
       WHERE operation_id = ? AND status = 'SUCCEEDED'
       ORDER BY round_no DESC, created_at_ms DESC, model_call_id DESC
       LIMIT 1`,
      operationId,
    );
    if (row === undefined) return null;
    const content =
      row.window_content_result_json === null ? null : CognitionWindowContentResultSchema.safeParse(JSON.parse(row.window_content_result_json) as unknown);
    const boundary =
      row.window_boundary_review_json === null ? null : CognitionWindowBoundaryReviewSchema.safeParse(JSON.parse(row.window_boundary_review_json) as unknown);
    const consolidation =
      row.consolidation_judgment_json === null ? null : CognitionConsolidationJudgmentSchema.safeParse(JSON.parse(row.consolidation_judgment_json) as unknown);
    if ((content !== null && !content.success) || (boundary !== null && !boundary.success) || (consolidation !== null && !consolidation.success))
      throw new CognitionStateCorrupt();
    const modelCall = {
      modelCallId: row.model_call_id,
      roundNo: row.round_no,
      windowContentResult: content === null ? null : content.data,
      windowBoundaryReview: boundary === null ? null : boundary.data,
      consolidationJudgment: consolidation === null ? null : consolidation.data,
    };
    return {
      ...modelCall,
      interpretations: this.db
        .all<CognitionInterpretationRow>(
          `SELECT * FROM cg_interpretations
           WHERE operation_id = ? AND model_call_id = ?
           ORDER BY round_no, created_at_ms, interpretation_id`,
          operationId,
          modelCall.modelCallId,
        )
        .map(decodeCognitionInterpretationRow),
    };
  }

  insertInterpretation(record: CognitionInterpretationInsert): void {
    const temporal = temporalColumns(record.temporalValidity);
    this.requireOne(
      this.db.run(
        `INSERT INTO cg_interpretations
           (interpretation_id, operation_id, model_call_id, round_no, statement,
            proposed_type, applicability_json, allowed_influence_json,
            temporal_validity, effective_from_ms, expires_at_ms, uncertainty,
            assertion_status, rationale_summary,
            target_span_refs_json, source_revision_refs_json,
            relation_judgments_json, judgment_standard_payload_json,
            judgment_standard_author_evidence_span_id,
            judgment_standard_applicability_evidence_span_refs_json, created_at_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        record.interpretationId,
        record.operationId,
        record.modelCallId,
        record.roundNo,
        record.statement,
        record.proposedType,
        JSON.stringify(record.applicability),
        JSON.stringify(record.proposedAllowedInfluence),
        temporal.kind,
        temporal.effectiveFromMs,
        temporal.expiresAtMs,
        record.uncertainty,
        record.assertionStatus,
        record.rationaleSummary,
        JSON.stringify(record.targetSpanIds),
        JSON.stringify(record.sourceRevisionIds),
        JSON.stringify(record.relationJudgments),
        record.judgmentStandard == null ? null : JSON.stringify(record.judgmentStandard.payload),
        record.judgmentStandard?.authorEvidenceSpanId ?? null,
        record.judgmentStandard == null ? null : JSON.stringify(record.judgmentStandard.applicabilityEvidenceSpanIds),
        record.createdAtMs,
      ),
    );
  }

  findProposalByIdentity(proposalIdentity: string): CognitionProposalRecord | null {
    interface ProposalRow {
      proposal_id: string;
      proposal_identity: string;
      operation_id: string;
      interpretation_id: string | null;
      canonical_statement: string;
      statement_digest: string;
      cognition_type: string;
      applicability_json: string;
      allowed_influence_json: string;
      temporal_validity: string;
      effective_from_ms: number | null;
      expires_at_ms: number | null;
      uncertainty: number;
      assertion_status: string;
      disposition: string;
      cognition_id: string | null;
      created_at_ms: number;
    }
    const row = this.db.get<ProposalRow>('SELECT * FROM cg_proposals WHERE proposal_identity = ?', proposalIdentity);
    if (row === undefined) {
      return null;
    }
    const parsed = CognitionProposalRecordSchema.safeParse({
      proposalId: row.proposal_id,
      proposalIdentity: row.proposal_identity,
      operationId: row.operation_id,
      interpretationId: row.interpretation_id,
      canonicalStatement: row.canonical_statement,
      statementDigest: row.statement_digest,
      type: row.cognition_type,
      applicability: JSON.parse(row.applicability_json),
      effectiveAllowedInfluence: JSON.parse(row.allowed_influence_json),
      temporalValidity: temporalValidityFromRow(row.temporal_validity, row.effective_from_ms, row.expires_at_ms),
      uncertainty: row.uncertainty,
      assertionStatus: row.assertion_status,
      disposition: row.disposition,
      cognitionId: row.cognition_id,
      createdAtMs: row.created_at_ms,
    });
    if (!parsed.success) {
      throw new CognitionStateCorrupt();
    }
    return parsed.data;
  }

  insertProposal(record: CognitionProposalInsert): void {
    const temporal = temporalColumns(record.temporalValidity);
    this.requireOne(
      this.db.run(
        `INSERT INTO cg_proposals
           (proposal_id, proposal_identity, operation_id, interpretation_id, canonical_statement,
            statement_digest, cognition_type, applicability_json, allowed_influence_json,
            temporal_validity, effective_from_ms, expires_at_ms, uncertainty,
            assertion_status, disposition, cognition_id, created_at_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        record.proposalId,
        record.proposalIdentity,
        record.operationId,
        record.interpretationId,
        record.canonicalStatement,
        record.statementDigest,
        record.type,
        JSON.stringify(record.applicability),
        JSON.stringify(record.effectiveAllowedInfluence),
        temporal.kind,
        temporal.effectiveFromMs,
        temporal.expiresAtMs,
        record.uncertainty,
        record.assertionStatus,
        record.disposition,
        record.cognitionId,
        record.createdAtMs,
      ),
    );
  }

  insertJudgmentStandardProposalPayload(record: CognitionJudgmentStandardProposalPayloadInsert): void {
    this.requireOne(insertJudgmentStandardProposalPayload(this.db, record));
  }

  judgmentStandardProposalPayloadDigest(proposalId: string): string | null {
    return judgmentStandardProposalPayloadDigest(this.db, proposalId);
  }

  insertAdmissionDecision(record: CognitionAdmissionDecisionInsert): void {
    this.requireOne(
      this.db.run(
        `INSERT INTO cg_admission_decisions (
         admission_decision_id, operation_id, proposal_id, decision, reason_code,
         explanation, result_cognition_id, result_revision_id, created_at_ms
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        record.admissionDecisionId,
        record.operationId,
        record.proposalId,
        record.decision,
        record.reasonCode,
        record.explanation,
        record.resultCognitionId,
        record.resultRevisionId,
        record.createdAtMs,
      ),
    );
  }

  attachProposalAdmissionDecision(proposalId: string, admissionDecisionId: string): void {
    this.requireOne(
      this.db.run(
        `UPDATE cg_proposals SET terminal_admission_decision_id = ?
       WHERE proposal_id = ? AND (
         terminal_admission_decision_id IS NULL OR EXISTS (
           SELECT 1 FROM cg_admission_decisions AS prior
           WHERE prior.admission_decision_id = cg_proposals.terminal_admission_decision_id
             AND prior.decision = 'DEFERRED'
         )
       )`,
        admissionDecisionId,
        proposalId,
      ),
    );
  }

  findNonTerminalSubjectOperationId(subjectKey: string): string | null {
    const nonTerminal = NON_TERMINAL_STATES.map(() => '?').join(', ');
    const row = this.db.get<{ operation_id: string }>(
      `SELECT operation.operation_id
       FROM cg_operations AS operation
       JOIN cg_triggers AS trigger ON trigger.trigger_id = operation.trigger_id
       WHERE trigger.subject_key = ? AND operation.state IN (${nonTerminal})
       ORDER BY operation.created_at_ms ASC LIMIT 1`,
      subjectKey,
      ...NON_TERMINAL_STATES,
    );
    return row?.operation_id ?? null;
  }

  protected requireOne(result: { changes: number }): void {
    if (result.changes !== 1) {
      throw new CognitionStateCorrupt();
    }
  }

  protected advanceOwnerWatermark(): void {
    this.requireOne(
      this.db.run(
        `UPDATE cg_owner_state
       SET watermark = watermark + 1, context_watermark = context_watermark + 1
       WHERE owner_id = 1`,
      ),
    );
  }
}
