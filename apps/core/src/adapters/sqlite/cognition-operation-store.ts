import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import {
  CognitionConsolidationJudgmentSchema,
} from '../../modules/cognition/cognition-consolidation-contract.js';
import {
  CognitionStateCorrupt,
  type CognitionTargetSpanRef,
} from '../../modules/cognition/cognition-contract.js';
import {
  AllowedInfluenceSchema,
  ApplicabilityProfileSchema,
  ProposedCognitionTypeSchema,
  TemporalValiditySchema,
} from '../../modules/cognition/cognition-domain-contract.js';
import type {
  CognitionCommandFinalization,
  CognitionAdmissionDecisionInsert,
  CognitionCommandRecord,
  CognitionExplicitCommandInsert,
  CognitionInterpretationInsert,
  CognitionInterpretationPageCursor,
  CognitionInterpretationRecord,
  CognitionModelCallInsert,
  CognitionSuccessfulModelCallRecord,
  CognitionOperationClaim,
  CognitionOperationInsert,
  CognitionOperationRecord,
  CognitionOperationTransition,
  CognitionProposalInsert,
  CognitionProposalRecord,
  CognitionTriggerInsert,
} from '../../modules/cognition/cognition-persistence-contract.js';
import {
  CognitionWindowBoundaryReviewSchema,
  CognitionWindowContentResultSchema,
} from '../../modules/cognition/cognition-model-port.js';
import type { SqliteDatabase } from './database.js';
import type { ReadModelStore } from '../../support/read-models/read-model-store.js';
import { temporalColumns, temporalValidityFromRow } from './cognition-temporal-columns.js';
import {
  OPERATION_SELECT,
  commandFromRow,
  operationFromRow,
  parseCognitionTargetSpanRefs,
  type CommandRow,
  type OperationJoinRow,
} from './cognition-operation-row-codec.js';
import {
  decodeCognitionInterpretationRow,
  type CognitionInterpretationRow,
} from './cognition-interpretation-row-codec.js';

const NON_TERMINAL_STATES = [
  'received',
  'waiting_for_evidence',
  'target_resolved',
  'interpreting',
  'retry_pending',
  'applying',
] as const;

const ProposalRecordSchema = z
  .object({
    proposalId: z.string().min(1),
    proposalIdentity: z.string().min(1),
    operationId: z.string().min(1),
    interpretationId: z.string().min(1).nullable(),
    canonicalStatement: z.string().min(1),
    statementDigest: z.string().min(1),
    type: ProposedCognitionTypeSchema,
    applicability: ApplicabilityProfileSchema,
    effectiveAllowedInfluence: z.array(AllowedInfluenceSchema).min(1),
    temporalValidity: TemporalValiditySchema,
    uncertainty: z.number().min(0).max(1),
    assertionStatus: z.enum(['AUTO_DERIVED', 'SOURCE_ASSERTED_UNVERIFIED']),
    disposition: z.enum(['COMMITTED', 'NO_CHANGE_IDEMPOTENT', 'DEFERRED']),
    cognitionId: z.string().min(1).nullable(),
    createdAtMs: z.number().int(),
  })
  .strict();

/** SQLite adapter for Cognition; it only touches cg_* tables. */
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
            processor_version, priority, created_at_ms, subject_key)
         VALUES (?, ?, (SELECT source_id FROM se_source_revisions WHERE source_revision_id = ?),
                 ?, ?, '[]', '[]', ?, ?, ?, ?, ?)`,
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
      ),
    );
  }

  insertOperation(record: CognitionOperationInsert): void {
    this.requireOne(
      this.db.run(
        `INSERT INTO cg_operations
           (operation_id, trigger_id, operation_kind, state, input_digest, permission_snapshot_json,
            interpretation_rounds, retry_count, due_at_ms, waiting_deadline_ms,
            last_error_code, claim_token, claimed_at_ms, lease_until_ms,
            result_revision_id, failure_code, created_at_ms, updated_at_ms, terminal_at_ms,
            started_at_ms, finished_at_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)`,
        record.operationId,
        record.triggerId,
        record.operationKind,
        record.state,
        record.inputDigest,
        record.permissionSnapshot === null
          ? null
          : JSON.stringify(record.permissionSnapshot),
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
    this.recordWorkshopChange(record.operationId, record.createdAtMs);
  }

  insertExplicitCommand(record: CognitionExplicitCommandInsert): void {
    this.requireOne(
      this.db.run(
        `INSERT INTO cg_explicit_commands
           (command_id, operation_id, channel, command_kind, command_text,
            caller_idempotency_key, agent_registration_id, target_hint_json, target_cognition_id, final_result,
            final_cognition_id, final_detail_code, notification_delivered_at_ms,
            created_at_ms, finalized_at_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        record.commandId,
        record.operationId,
        record.channel,
        record.kind,
        record.commandText,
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

  getOperation(operationId: string): CognitionOperationRecord | null {
    const row = this.db.get<OperationJoinRow>(
      `${OPERATION_SELECT} WHERE operation.operation_id = ?`,
      operationId,
    );
    return row === undefined ? null : operationFromRow(row);
  }

  findCommandByIdempotency(
    channel: string,
    callerIdempotencyKey: string,
  ): CognitionCommandRecord | null {
    const row = this.db.get<CommandRow>(
      'SELECT * FROM cg_explicit_commands WHERE channel = ? AND caller_idempotency_key = ?',
      channel,
      callerIdempotencyKey,
    );
    return row === undefined ? null : commandFromRow(row);
  }

  findCommandByOperationId(operationId: string): CognitionCommandRecord | null {
    const row = this.db.get<CommandRow>(
      'SELECT * FROM cg_explicit_commands WHERE operation_id = ?',
      operationId,
    );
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
    const row = this.db.get<CommandRow>(
      'SELECT * FROM cg_explicit_commands WHERE command_id = ?',
      commandId,
    );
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
    const due = this.db.all<{ operation_id: string }>(
      `SELECT operation.operation_id
       FROM cg_operations AS operation
       JOIN cg_triggers AS trigger ON trigger.trigger_id = operation.trigger_id
       WHERE operation.claim_token IS NULL
         AND (
           (operation.state IN ('received', 'waiting_for_evidence', 'retry_pending')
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
           AND (state IN ('received', 'waiting_for_evidence', 'retry_pending') OR state = 'applying')`,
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

  claimSpecific(operationId: string, leaseMs: number): CognitionOperationClaim | null {
    const claimToken = randomUUID();
    const claimedAtMs = Date.now();
    const leaseUntilMs = claimedAtMs + leaseMs;
    const claimed = this.db.run(
      `UPDATE cg_operations
       SET claim_token = ?, claimed_at_ms = ?, lease_until_ms = ?, updated_at_ms = ?,
           started_at_ms = COALESCE(started_at_ms, ?)
       WHERE operation_id = ? AND claim_token IS NULL
         AND (state IN ('received', 'waiting_for_evidence', 'retry_pending') OR state = 'applying')`,
      claimToken,
      claimedAtMs,
      leaseUntilMs,
      claimedAtMs,
      claimedAtMs,
      operationId,
    );
    return claimed.changes === 1
      ? { operationId, claimToken, claimedAtMs, leaseUntilMs }
      : null;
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
  }

  transitionOperation(
    operationId: string,
    claimToken: string,
    transition: CognitionOperationTransition,
  ): boolean {
    const assignments: string[] = ['state = ?', 'updated_at_ms = ?'];
    const parameters: Array<string | number | null> = [transition.state, Date.now()];
    const push = (column: string, value: string | number | null | undefined): void => {
      if (value !== undefined) {
        assignments.push(`${column} = ?`);
        parameters.push(value);
      }
    };
    if (transition.permissionSnapshot !== undefined) {
      assignments.push('permission_snapshot_json = ?');
      parameters.push(
        transition.permissionSnapshot === null
          ? null
          : JSON.stringify(transition.permissionSnapshot),
      );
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
    const changed = this.db.run(
        `UPDATE cg_operations SET ${assignments.join(', ')}
         WHERE operation_id = ? AND claim_token = ?`,
        ...parameters,
        operationId,
        claimToken,
      ).changes === 1;
    if (changed) this.recordWorkshopChange(operationId, Date.now());
    return changed;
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

  finalizeCommandForOperation(
    operationId: string,
    finalization: CognitionCommandFinalization,
  ): boolean {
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

  listNonTerminalOperationTargets(): Array<{
    operationId: string;
    targetSpanRefs: readonly CognitionTargetSpanRef[];
  }> {
    const nonTerminal = NON_TERMINAL_STATES.map(() => '?').join(', ');
    return this.db
      .all<{ operation_id: string; target_span_refs_json: string | null }>(
        `SELECT operation.operation_id, trigger.target_span_refs_json
         FROM cg_operations AS operation
         JOIN cg_triggers AS trigger ON trigger.trigger_id = operation.trigger_id
         WHERE operation.state IN (${nonTerminal})`,
        ...NON_TERMINAL_STATES,
      )
      .map((row) => ({
        operationId: row.operation_id,
        targetSpanRefs: parseCognitionTargetSpanRefs(row.target_span_refs_json),
      }));
  }

  discardOperationForDeletedSource(operationId: string, terminalAtMs: number): boolean {
    const nonTerminal = NON_TERMINAL_STATES.map(() => '?').join(', ');
    const changed = this.db.run(
        `UPDATE cg_operations
         SET state = 'discarded_deleted_generation', terminal_at_ms = ?, finished_at_ms = ?, updated_at_ms = ?,
             claim_token = NULL, claimed_at_ms = NULL, lease_until_ms = NULL,
             due_at_ms = NULL, waiting_deadline_ms = NULL
         WHERE operation_id = ? AND state IN (${nonTerminal})`,
        terminalAtMs,
        terminalAtMs,
        terminalAtMs,
        operationId,
        ...NON_TERMINAL_STATES,
      ).changes === 1;
    if (changed) this.recordWorkshopChange(operationId, terminalAtMs);
    return changed;
  }

  protected recordWorkshopChange(operationId: string, createdAtMs: number): void {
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

  insertModelCall(record: CognitionModelCallInsert): void {
    this.requireOne(
      this.db.run(
        `INSERT INTO cg_model_calls
           (model_call_id, operation_id, round_no, http_attempts, repair_used,
            latency_ms, status, error_code, call_kind, model_profile_fingerprint,
            input_token_count, output_token_count, cost_microunits,
            window_content_result_json, window_boundary_review_json,
            consolidation_judgment_json, created_at_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        record.modelCallId,
        record.operationId,
        record.roundNo,
        record.httpAttempts,
        record.repairUsed,
        record.latencyMs,
        record.status,
        record.errorCode,
        record.callKind,
        record.modelProfileFingerprint,
        record.inputTokenCount,
        record.outputTokenCount,
        record.costMicrounits,
        record.windowContentResult === null ? null : JSON.stringify(record.windowContentResult),
        record.windowBoundaryReview === null ? null : JSON.stringify(record.windowBoundaryReview),
        record.consolidationJudgment === null ? null : JSON.stringify(record.consolidationJudgment),
        record.createdAtMs,
      ),
    );
  }

  latestSuccessfulModelCall(operationId: string): CognitionSuccessfulModelCallRecord | null {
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
    const content = row.window_content_result_json === null
      ? null
      : CognitionWindowContentResultSchema.safeParse(
          JSON.parse(row.window_content_result_json) as unknown,
        );
    const boundary = row.window_boundary_review_json === null
      ? null
      : CognitionWindowBoundaryReviewSchema.safeParse(
          JSON.parse(row.window_boundary_review_json) as unknown,
        );
    const consolidation = row.consolidation_judgment_json === null
      ? null
      : CognitionConsolidationJudgmentSchema.safeParse(
          JSON.parse(row.consolidation_judgment_json) as unknown,
        );
    if (
      (content !== null && !content.success) ||
      (boundary !== null && !boundary.success) ||
      (consolidation !== null && !consolidation.success)
    ) throw new CognitionStateCorrupt();
    return {
      modelCallId: row.model_call_id,
      roundNo: row.round_no,
      windowContentResult: content === null ? null : content.data,
      windowBoundaryReview: boundary === null ? null : boundary.data,
      consolidationJudgment: consolidation === null ? null : consolidation.data,
    };
  }

  insertInterpretation(record: CognitionInterpretationInsert): void {
    if (
      (record.relationKind === null) !== (record.relationRevisionId === null) ||
      (record.relationKind === null) !== (record.relationConfidence === null) ||
      (record.relationKind === null && record.relationExplanation !== null)
    ) {
      throw new CognitionStateCorrupt();
    }
    const temporal = temporalColumns(record.temporalValidity);
    this.requireOne(
      this.db.run(
        `INSERT INTO cg_interpretations
           (interpretation_id, operation_id, model_call_id, round_no, statement,
            proposed_type, applicability_json, allowed_influence_json,
            temporal_validity, effective_from_ms, expires_at_ms, uncertainty,
            assertion_status, rationale_summary,
            target_span_refs_json, source_revision_refs_json,
            relation_kind, relation_revision_id, relation_confidence,
            relation_explanation, created_at_ms)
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
        record.relationKind,
        record.relationRevisionId,
        record.relationConfidence,
        record.relationExplanation,
        record.createdAtMs,
      ),
    );
  }

  listInterpretations(
    operationId: string,
    limit?: number,
    cursor?: CognitionInterpretationPageCursor | null,
  ): CognitionInterpretationRecord[] {
    const parameters: Array<string | number> = [operationId];
    const cursorSql = cursor === undefined || cursor === null
      ? ''
      : cursor.mode === 'AFTER_ID'
        ? 'AND (created_at_ms > ? OR (created_at_ms = ? AND interpretation_id > ?))'
        : cursor.mode === 'AT_OR_AFTER_CREATED_AT'
          ? 'AND created_at_ms >= ?'
          : 'AND created_at_ms > ?';
    if (cursor !== undefined && cursor !== null) {
      parameters.push(cursor.createdAtMs);
      if (cursor.mode === 'AFTER_ID') {
        parameters.push(cursor.createdAtMs, cursor.interpretationId);
      }
    }
    if (limit !== undefined) parameters.push(limit);
    return this.db
      .all<CognitionInterpretationRow>(
        `SELECT * FROM cg_interpretations WHERE operation_id = ?
         ${cursorSql}
         ORDER BY ${cursor === undefined
           ? 'round_no, created_at_ms, interpretation_id'
           : 'created_at_ms, interpretation_id'}
         ${limit === undefined ? '' : 'LIMIT ?'}`,
        ...parameters,
      )
      .map(decodeCognitionInterpretationRow);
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
    const row = this.db.get<ProposalRow>(
      'SELECT * FROM cg_proposals WHERE proposal_identity = ?',
      proposalIdentity,
    );
    if (row === undefined) {
      return null;
    }
    const parsed = ProposalRecordSchema.safeParse({
      proposalId: row.proposal_id,
      proposalIdentity: row.proposal_identity,
      operationId: row.operation_id,
      interpretationId: row.interpretation_id,
      canonicalStatement: row.canonical_statement,
      statementDigest: row.statement_digest,
      type: row.cognition_type,
      applicability: JSON.parse(row.applicability_json),
      effectiveAllowedInfluence: JSON.parse(row.allowed_influence_json),
      temporalValidity: temporalValidityFromRow(
        row.temporal_validity,
        row.effective_from_ms,
        row.expires_at_ms,
      ),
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

  insertAdmissionDecision(record: CognitionAdmissionDecisionInsert): void {
    this.requireOne(this.db.run(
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
    ));
  }

  attachProposalAdmissionDecision(proposalId: string, admissionDecisionId: string): void {
    this.requireOne(this.db.run(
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
    ));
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
    this.requireOne(this.db.run(
      `UPDATE cg_owner_state
       SET watermark = watermark + 1, context_watermark = context_watermark + 1
       WHERE owner_id = 1`,
    ));
  }
}
