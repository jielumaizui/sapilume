import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import {
  CognitionChannelSchema,
  CognitionCommandKindSchema,
  CognitionOperationStateSchema,
  CognitionTargetHintSchema,
  CognitionTriggerKindSchema,
  EffectiveCognitionScopeSchema,
  ExplicitCommandResultSchema,
  CognitionStateCorrupt,
  type CognitionTargetSpanRef,
} from '../../modules/cognition/cognition-contract.js';
import {
  AllowedInfluenceSchema,
  CognitionPersistenceSchema,
  CognitionScopeSchema,
  CognitionTypeSchema,
  CognitionModelUncertaintySchema,
  TemporalValiditySchema,
} from '../../modules/cognition/cognition-model-port.js';
import type {
  CognitionCommandFinalization,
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
import { temporalColumns, temporalValidityFromRow } from './cognition-temporal-columns.js';

const NON_TERMINAL_STATES = [
  'received',
  'waiting_for_evidence',
  'target_resolved',
  'interpreting',
  'retry_pending',
  'applying',
] as const;

const TargetSpanRefSchema = z
  .object({
    evidenceSpanId: z.string().min(1),
    sourceRevisionId: z.string().min(1),
    sourceId: z.string().min(1),
  })
  .strict();

const PermissionSnapshotSchema = z
  .object({
    generation: z.number().int().min(1),
    matchedPermissionIds: z.array(z.string().min(1)),
    providerId: z.string().min(1),
    profileGeneration: z.number().int().min(1),
    processingLocation: z.enum(['LOCAL', 'REMOTE']),
  })
  .strict();

const WindowPlanSchema = z
  .object({
    coveredThroughSeq: z.number().int().nonnegative(),
    partialThroughOrdinal: z.number().int().nonnegative(),
    lastTurnSourceId: z.string().min(1).nullable(),
    startSeq: z.number().int().nonnegative(),
    endSeq: z.number().int().nonnegative(),
  })
  .strict();

const OperationRecordSchema = z
  .object({
    operationId: z.string().min(1),
    triggerId: z.string().min(1),
    state: CognitionOperationStateSchema,
    inputDigest: z.string().min(1),
    permissionSnapshot: PermissionSnapshotSchema.nullable(),
    interpretationRounds: z.number().int().nonnegative(),
    retryCount: z.number().int().nonnegative(),
    nextRunAtMs: z.number().int().nullable(),
    waitingDeadlineMs: z.number().int().nullable(),
    lastErrorCode: z.string().min(1).nullable(),
    claimToken: z.string().min(1).nullable(),
    claimedAtMs: z.number().int().nullable(),
    leaseUntilMs: z.number().int().nullable(),
    resultRevisionId: z.string().min(1).nullable(),
    failureCode: z.string().min(1).nullable(),
    createdAtMs: z.number().int(),
    updatedAtMs: z.number().int(),
    terminalAtMs: z.number().int().nullable(),
    triggerKind: CognitionTriggerKindSchema,
    sourceRevisionId: z.string().min(1).nullable(),
    targetSpanRefs: z.array(TargetSpanRefSchema),
    contextSpanRefs: z.array(TargetSpanRefSchema),
    observedDeletionGeneration: z.number().int().nonnegative(),
    processorVersion: z.string().min(1),
    priority: z.number().int().nonnegative(),
    subjectKey: z.string().min(1).nullable(),
    windowPlan: WindowPlanSchema.nullable(),
  })
  .strict();

const CommandRecordSchema = z
  .object({
    commandId: z.string().min(1),
    operationId: z.string().min(1),
    channel: CognitionChannelSchema,
    kind: CognitionCommandKindSchema,
    commandText: z.string().min(1),
    projectId: z.string().min(1).nullable(),
    callerIdempotencyKey: z.string().min(1),
    agentRegistrationId: z.string().min(1).nullable(),
    targetHint: CognitionTargetHintSchema.nullable(),
    finalResult: ExplicitCommandResultSchema.nullable(),
    finalCognitionId: z.string().min(1).nullable(),
    finalDetailCode: z.string().min(1).nullable(),
    notificationDeliveredAtMs: z.number().int().nullable(),
    createdAtMs: z.number().int(),
    finalizedAtMs: z.number().int().nullable(),
  })
  .strict();

const InterpretationRecordSchema = z
  .object({
    interpretationId: z.string().min(1),
    operationId: z.string().min(1),
    modelCallId: z.string().min(1),
    roundNo: z.number().int().min(1),
    statement: z.string().min(1),
    proposedType: CognitionTypeSchema,
    proposedScope: CognitionScopeSchema,
    proposedAllowedInfluence: z.array(AllowedInfluenceSchema).min(1),
    persistence: CognitionPersistenceSchema,
    temporalValidity: TemporalValiditySchema,
    uncertainty: CognitionModelUncertaintySchema,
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
    type: CognitionTypeSchema,
    effectiveScope: EffectiveCognitionScopeSchema,
    scopeProjectId: z.string().min(1),
    scopeAgentRegistrationId: z.string().min(1).nullable(),
    effectiveAllowedInfluence: z.array(AllowedInfluenceSchema).min(1),
    temporalValidity: TemporalValiditySchema,
    disposition: z.enum(['COMMITTED', 'NO_CHANGE_IDEMPOTENT', 'DEFERRED']),
    cognitionId: z.string().min(1).nullable(),
    createdAtMs: z.number().int(),
  })
  .strict();

interface OperationJoinRow {
  operation_id: string;
  trigger_id: string;
  state: string;
  input_digest: string;
  permission_snapshot_json: string | null;
  interpretation_rounds: number;
  retry_count: number;
  next_run_at_ms: number | null;
  waiting_deadline_ms: number | null;
  last_error_code: string | null;
  claim_token: string | null;
  claimed_at_ms: number | null;
  lease_until_ms: number | null;
  result_revision_id: string | null;
  failure_code: string | null;
  created_at_ms: number;
  updated_at_ms: number;
  terminal_at_ms: number | null;
  kind: string;
  source_revision_id: string | null;
  target_span_refs_json: string | null;
  context_span_refs_json: string | null;
  observed_deletion_generation: number;
  processor_version: string;
  priority: number;
  subject_key: string | null;
  window_plan_json: string | null;
}

interface CommandRow {
  command_id: string;
  operation_id: string;
  channel: string;
  command_kind: string;
  command_text: string;
  project_id: string | null;
  caller_idempotency_key: string;
  agent_registration_id: string | null;
  target_hint_json: string | null;
  final_result: string | null;
  final_cognition_id: string | null;
  final_detail_code: string | null;
  notification_delivered_at_ms: number | null;
  created_at_ms: number;
  finalized_at_ms: number | null;
}

const OPERATION_SELECT = `SELECT operation.operation_id, operation.trigger_id, operation.state,
       operation.input_digest, operation.permission_snapshot_json,
       operation.interpretation_rounds, operation.retry_count, operation.next_run_at_ms,
       operation.waiting_deadline_ms, operation.last_error_code, operation.claim_token,
       operation.claimed_at_ms, operation.lease_until_ms, operation.result_revision_id,
       operation.failure_code, operation.created_at_ms, operation.updated_at_ms,
       operation.terminal_at_ms, trigger.kind, trigger.source_revision_id,
       trigger.target_span_refs_json, trigger.context_span_refs_json,
       trigger.observed_deletion_generation, trigger.processor_version, trigger.priority,
       trigger.subject_key, trigger.window_plan_json
  FROM cg_operations AS operation
  JOIN cg_triggers AS trigger ON trigger.trigger_id = operation.trigger_id`;

/** SQLite adapter for Cognition; it only touches cg_* tables. */
export class CognitionOperationStore {
  constructor(protected readonly db: SqliteDatabase) {}

  insertTrigger(record: CognitionTriggerInsert): void {
    this.requireOne(
      this.db.run(
        `INSERT INTO cg_triggers
           (trigger_id, kind, source_revision_id, target_span_refs_json, context_span_refs_json,
            observed_deletion_generation, processor_version, priority, created_at_ms, subject_key)
         VALUES (?, ?, ?, NULL, NULL, ?, ?, ?, ?, ?)`,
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
            interpretation_rounds, retry_count, next_run_at_ms, waiting_deadline_ms,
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
  }

  insertExplicitCommand(record: CognitionExplicitCommandInsert): void {
    this.requireOne(
      this.db.run(
        `INSERT INTO cg_explicit_commands
           (command_id, operation_id, channel, command_kind, command_text, project_id,
            caller_idempotency_key, agent_registration_id, target_hint_json, final_result,
            final_cognition_id, final_detail_code, notification_delivered_at_ms,
            created_at_ms, finalized_at_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        record.commandId,
        record.operationId,
        record.channel,
        record.kind,
        record.commandText,
        record.projectId,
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
    return row === undefined ? null : this.toOperation(row);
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
    return row === undefined ? null : this.toCommand(row);
  }

  findCommandByOperationId(operationId: string): CognitionCommandRecord | null {
    const row = this.db.get<CommandRow>(
      'SELECT * FROM cg_explicit_commands WHERE operation_id = ?',
      operationId,
    );
    return row === undefined ? null : this.toCommand(row);
  }

  findCommandById(commandId: string): CognitionCommandRecord | null {
    const row = this.db.get<CommandRow>(
      'SELECT * FROM cg_explicit_commands WHERE command_id = ?',
      commandId,
    );
    return row === undefined ? null : this.toCommand(row);
  }

  updateTriggerTargetRefs(
    triggerId: string,
    sourceRevisionId: string | null,
    targetSpanRefs: readonly CognitionTargetSpanRef[],
    contextSpanRefs: readonly CognitionTargetSpanRef[] | null,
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
        contextSpanRefs === null ? null : JSON.stringify(contextSpanRefs),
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
             AND COALESCE(operation.next_run_at_ms, operation.created_at_ms) <= ?)
           OR (operation.state = 'applying'
             AND COALESCE(operation.next_run_at_ms, operation.created_at_ms) <= ?)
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
           next_run_at_ms = ?, last_error_code = ?, updated_at_ms = ?,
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
    push('next_run_at_ms', transition.nextRunAtMs);
    push('waiting_deadline_ms', transition.waitingDeadlineMs);
    push('last_error_code', transition.lastErrorCode);
    push('result_revision_id', transition.resultRevisionId);
    push('failure_code', transition.failureCode);
    push('terminal_at_ms', transition.terminalAtMs);
    if (transition.releaseClaim === true) {
      assignments.push('claim_token = NULL', 'claimed_at_ms = NULL', 'lease_until_ms = NULL');
    }
    return (
      this.db.run(
        `UPDATE cg_operations SET ${assignments.join(', ')}
         WHERE operation_id = ? AND claim_token = ?`,
        ...parameters,
        operationId,
        claimToken,
      ).changes === 1
    );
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
        targetSpanRefs: this.parseSpanRefs(row.target_span_refs_json),
      }));
  }

  discardOperationForDeletedSource(operationId: string, terminalAtMs: number): boolean {
    const nonTerminal = NON_TERMINAL_STATES.map(() => '?').join(', ');
    return (
      this.db.run(
        `UPDATE cg_operations
         SET state = 'discarded_deleted_generation', terminal_at_ms = ?, updated_at_ms = ?,
             claim_token = NULL, claimed_at_ms = NULL, lease_until_ms = NULL,
             next_run_at_ms = NULL, waiting_deadline_ms = NULL
         WHERE operation_id = ? AND state IN (${nonTerminal})`,
        terminalAtMs,
        terminalAtMs,
        operationId,
        ...NON_TERMINAL_STATES,
      ).changes === 1
    );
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
            proposed_type, proposed_scope, proposed_allowed_influence_json, persistence,
            temporal_validity, effective_from_ms, expires_at_ms, uncertainty,
            target_span_refs_json, source_revision_refs_json,
            relation_kind, relation_revision_id, created_at_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        record.interpretationId,
        record.operationId,
        record.modelCallId,
        record.roundNo,
        record.statement,
        record.proposedType,
        record.proposedScope,
        JSON.stringify(record.proposedAllowedInfluence),
        record.persistence,
        temporal.kind,
        temporal.effectiveFromMs,
        temporal.expiresAtMs,
        record.uncertainty,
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
      proposed_scope: string;
      proposed_allowed_influence_json: string;
      persistence: string;
      temporal_validity: string;
      effective_from_ms: number | null;
      expires_at_ms: number | null;
      uncertainty: string;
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
          proposedScope: row.proposed_scope,
          proposedAllowedInfluence: JSON.parse(row.proposed_allowed_influence_json),
          persistence: row.persistence,
          temporalValidity: temporalValidityFromRow(
            row.temporal_validity,
            row.effective_from_ms,
            row.expires_at_ms,
          ),
          uncertainty: row.uncertainty,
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
      type: string;
      effective_scope: string;
      scope_project_id: string;
      scope_agent_registration_id: string | null;
      effective_allowed_influence_json: string;
      temporal_validity: string;
      effective_from_ms: number | null;
      expires_at_ms: number | null;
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
      type: row.type,
      effectiveScope: row.effective_scope,
      scopeProjectId: row.scope_project_id,
      scopeAgentRegistrationId: row.scope_agent_registration_id,
      effectiveAllowedInfluence: JSON.parse(row.effective_allowed_influence_json),
      temporalValidity: temporalValidityFromRow(
        row.temporal_validity,
        row.effective_from_ms,
        row.expires_at_ms,
      ),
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
            statement_digest, type, effective_scope, scope_project_id,
            scope_agent_registration_id, effective_allowed_influence_json,
            temporal_validity, effective_from_ms, expires_at_ms, disposition, cognition_id, created_at_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        record.proposalId,
        record.proposalIdentity,
        record.operationId,
        record.canonicalStatement,
        record.statementDigest,
        record.type,
        record.effectiveScope,
        record.scopeProjectId,
        record.scopeAgentRegistrationId,
        JSON.stringify(record.effectiveAllowedInfluence),
        temporal.kind,
        temporal.effectiveFromMs,
        temporal.expiresAtMs,
        record.disposition,
        record.cognitionId,
        record.createdAtMs,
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

  private toOperation(row: OperationJoinRow): CognitionOperationRecord {
    const parsed = OperationRecordSchema.safeParse({
      operationId: row.operation_id,
      triggerId: row.trigger_id,
      state: row.state,
      inputDigest: row.input_digest,
      permissionSnapshot:
        row.permission_snapshot_json === null ? null : JSON.parse(row.permission_snapshot_json),
      interpretationRounds: row.interpretation_rounds,
      retryCount: row.retry_count,
      nextRunAtMs: row.next_run_at_ms,
      waitingDeadlineMs: row.waiting_deadline_ms,
      lastErrorCode: row.last_error_code,
      claimToken: row.claim_token,
      claimedAtMs: row.claimed_at_ms,
      leaseUntilMs: row.lease_until_ms,
      resultRevisionId: row.result_revision_id,
      failureCode: row.failure_code,
      createdAtMs: row.created_at_ms,
      updatedAtMs: row.updated_at_ms,
      terminalAtMs: row.terminal_at_ms,
      triggerKind: row.kind,
      sourceRevisionId: row.source_revision_id,
      targetSpanRefs: this.parseSpanRefs(row.target_span_refs_json),
      contextSpanRefs: this.parseSpanRefs(row.context_span_refs_json),
      observedDeletionGeneration: row.observed_deletion_generation,
      processorVersion: row.processor_version,
      priority: row.priority,
      subjectKey: row.subject_key,
      windowPlan: row.window_plan_json === null ? null : JSON.parse(row.window_plan_json),
    });
    if (!parsed.success) {
      throw new CognitionStateCorrupt();
    }
    return parsed.data;
  }

  private toCommand(row: CommandRow): CognitionCommandRecord {
    const parsed = CommandRecordSchema.safeParse({
      commandId: row.command_id,
      operationId: row.operation_id,
      channel: row.channel,
      kind: row.command_kind,
      commandText: row.command_text,
      projectId: row.project_id,
      callerIdempotencyKey: row.caller_idempotency_key,
      agentRegistrationId: row.agent_registration_id,
      targetHint: row.target_hint_json === null ? null : JSON.parse(row.target_hint_json),
      finalResult: row.final_result,
      finalCognitionId: row.final_cognition_id,
      finalDetailCode: row.final_detail_code,
      notificationDeliveredAtMs: row.notification_delivered_at_ms,
      createdAtMs: row.created_at_ms,
      finalizedAtMs: row.finalized_at_ms,
    });
    if (!parsed.success) {
      throw new CognitionStateCorrupt();
    }
    return parsed.data;
  }

  private parseSpanRefs(json: string | null): CognitionTargetSpanRef[] {
    if (json === null) {
      return [];
    }
    const parsed = z.array(TargetSpanRefSchema).safeParse(JSON.parse(json));
    if (!parsed.success) {
      throw new CognitionStateCorrupt();
    }
    return parsed.data;
  }

  protected requireOne(result: { changes: number }): void {
    if (result.changes !== 1) {
      throw new CognitionStateCorrupt();
    }
  }
}
