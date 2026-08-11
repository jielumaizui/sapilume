import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import {
  CognitionStateCorrupt,
  type CognitionTargetSpanRef,
} from '../../modules/cognition/cognition-contract.js';
import {
  AllowedInfluenceSchema,
  ApplicabilityProfileSchema,
  ProposedCognitionTypeSchema,
  TemporalValiditySchema,
} from '../../modules/cognition/cognition-model-port.js';
import type {
  CognitionCommandFinalization,
  CognitionAdmissionDecisionInsert,
  CognitionCommandRecord,
  CognitionExplicitCommandInsert,
  CognitionInterpretationInsert,
  CognitionInterpretationRecord,
  CognitionModelCallInsert,
  CognitionOperationClaim,
  CognitionOperationInsert,
  CognitionOperationRecord,
  CognitionOperationTransition,
  CognitionProposalInsert,
  CognitionProposalRecord,
  CognitionTriggerInsert,
} from '../../modules/cognition/cognition-persistence-contract.js';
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

const NON_TERMINAL_STATES = [
  'received',
  'waiting_for_evidence',
  'target_resolved',
  'interpreting',
  'retry_pending',
  'applying',
] as const;

const InterpretationRecordSchema = z
  .object({
    interpretationId: z.string().min(1),
    operationId: z.string().min(1),
    modelCallId: z.string().min(1),
    roundNo: z.number().int().min(1),
    statement: z.string().min(1),
    proposedType: ProposedCognitionTypeSchema,
    applicability: ApplicabilityProfileSchema,
    proposedAllowedInfluence: z.array(AllowedInfluenceSchema).min(1),
    temporalValidity: TemporalValiditySchema,
    uncertainty: z.number().min(0).max(1),
    assertionStatus: z.enum(['AUTO_DERIVED', 'SOURCE_ASSERTED_UNVERIFIED']),
    rationaleSummary: z.string().max(512),
    targetSpanIds: z.array(z.string().min(1)).min(1),
    sourceRevisionIds: z.array(z.string().min(1)),
    relationKind: z.enum(['SAME', 'NARROWS', 'CONTRADICTS']).nullable(),
    relationRevisionId: z.string().min(1).nullable(),
    createdAtMs: z.number().int(),
  })
  .strict()
  .superRefine((record, context) => {
    // The relation claim is an all-or-nothing pair (F1-07).
    if ((record.relationKind === null) !== (record.relationRevisionId === null)) {
      context.addIssue({
        code: 'custom',
        path: ['relationKind'],
        message: 'relation kind and revision id must both be set or both be null',
      });
    }
  });

const ProposalRecordSchema = z
  .object({
    proposalId: z.string().min(1),
    proposalIdentity: z.string().min(1),
    operationId: z.string().min(1),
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
           (trigger_id, kind, source_revision_id, target_span_refs_json, context_span_refs_json,
            observed_deletion_generation, processor_version, priority, created_at_ms, subject_key)
         VALUES (?, ?, ?, '[]', '[]', ?, ?, ?, ?, ?)`,
        record.triggerId,
        record.kind,
        record.sourceRevisionId,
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
           (operation_id, trigger_id, state, input_digest, permission_snapshot_json,
            interpretation_rounds, retry_count, due_at_ms, waiting_deadline_ms,
            last_error_code, claim_token, claimed_at_ms, lease_until_ms,
            result_revision_id, failure_code, created_at_ms, updated_at_ms, terminal_at_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        record.operationId,
        record.triggerId,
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
      ),
    );
    this.recordWorkshopChange(record.operationId, record.createdAtMs);
  }

  insertExplicitCommand(record: CognitionExplicitCommandInsert): void {
    this.requireOne(
      this.db.run(
        `INSERT INTO cg_explicit_commands
           (command_id, operation_id, channel, command_kind, command_text,
            caller_idempotency_key, agent_registration_id, target_hint_json, final_result,
            final_cognition_id, final_detail_code, notification_delivered_at_ms,
            created_at_ms, finalized_at_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        record.commandId,
        record.operationId,
        record.channel,
        record.kind,
        record.commandText,
        record.callerIdempotencyKey,
        record.agentRegistrationId,
        record.targetHint === null ? null : JSON.stringify(record.targetHint),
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
         SET source_revision_id = ?, target_span_refs_json = ?, context_span_refs_json = ?,
             observed_deletion_generation = ?
         WHERE trigger_id = ?`,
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
         SET claim_token = ?, claimed_at_ms = ?, lease_until_ms = ?, updated_at_ms = ?
         WHERE operation_id = ? AND claim_token IS NULL
           AND (state IN ('received', 'waiting_for_evidence', 'retry_pending') OR state = 'applying')`,
        claimToken,
        claimedAtMs,
        leaseUntilMs,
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
       SET claim_token = ?, claimed_at_ms = ?, lease_until_ms = ?, updated_at_ms = ?
       WHERE operation_id = ? AND claim_token IS NULL
         AND (state IN ('received', 'waiting_for_evidence', 'retry_pending') OR state = 'applying')`,
      claimToken,
      claimedAtMs,
      leaseUntilMs,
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
         SET state = 'discarded_deleted_generation', terminal_at_ms = ?, updated_at_ms = ?,
             claim_token = NULL, claimed_at_ms = NULL, lease_until_ms = NULL,
             due_at_ms = NULL, waiting_deadline_ms = NULL
         WHERE operation_id = ? AND state IN (${nonTerminal})`,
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
    });
  }

  insertModelCall(record: CognitionModelCallInsert): void {
    this.requireOne(
      this.db.run(
        `INSERT INTO cg_model_calls
           (model_call_id, operation_id, round_no, http_attempts, repair_used,
            latency_ms, status, error_code, created_at_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        record.modelCallId,
        record.operationId,
        record.roundNo,
        record.httpAttempts,
        record.repairUsed,
        record.latencyMs,
        record.status,
        record.errorCode,
        record.createdAtMs,
      ),
    );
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
            relation_kind, relation_revision_id, created_at_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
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
        record.createdAtMs,
      ),
    );
  }

  listInterpretations(operationId: string): CognitionInterpretationRecord[] {
    interface InterpretationRow {
      interpretation_id: string;
      operation_id: string;
      model_call_id: string;
      round_no: number;
      statement: string;
      proposed_type: string;
      applicability_json: string;
      allowed_influence_json: string;
      temporal_validity: string;
      effective_from_ms: number | null;
      expires_at_ms: number | null;
      uncertainty: number;
      assertion_status: string;
      rationale_summary: string;
      target_span_refs_json: string;
      source_revision_refs_json: string;
      relation_kind: string | null;
      relation_revision_id: string | null;
      created_at_ms: number;
    }
    return this.db
      .all<InterpretationRow>(
        `SELECT * FROM cg_interpretations WHERE operation_id = ?
         ORDER BY round_no, created_at_ms, interpretation_id`,
        operationId,
      )
      .map((row) => {
        const parsed = InterpretationRecordSchema.safeParse({
          interpretationId: row.interpretation_id,
          operationId: row.operation_id,
          modelCallId: row.model_call_id,
          roundNo: row.round_no,
          statement: row.statement,
          proposedType: row.proposed_type,
          applicability: JSON.parse(row.applicability_json),
          proposedAllowedInfluence: JSON.parse(row.allowed_influence_json),
          temporalValidity: temporalValidityFromRow(
            row.temporal_validity,
            row.effective_from_ms,
            row.expires_at_ms,
          ),
          uncertainty: row.uncertainty,
          assertionStatus: row.assertion_status,
          rationaleSummary: row.rationale_summary,
          targetSpanIds: JSON.parse(row.target_span_refs_json),
          sourceRevisionIds: JSON.parse(row.source_revision_refs_json),
          relationKind: row.relation_kind,
          relationRevisionId: row.relation_revision_id,
          createdAtMs: row.created_at_ms,
        });
        if (!parsed.success) {
          throw new CognitionStateCorrupt();
        }
        return parsed.data;
      });
  }

  findProposalByIdentity(proposalIdentity: string): CognitionProposalRecord | null {
    interface ProposalRow {
      proposal_id: string;
      proposal_identity: string;
      operation_id: string;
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
           (proposal_id, proposal_identity, operation_id, canonical_statement,
            statement_digest, cognition_type, applicability_json, allowed_influence_json,
            temporal_validity, effective_from_ms, expires_at_ms, uncertainty,
            assertion_status, disposition, cognition_id, created_at_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        record.proposalId,
        record.proposalIdentity,
        record.operationId,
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
      'UPDATE cg_owner_state SET watermark = watermark + 1 WHERE owner_id = 1',
    ));
  }
}
