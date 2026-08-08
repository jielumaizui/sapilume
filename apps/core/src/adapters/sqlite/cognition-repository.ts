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
  type CognitionTargetSpanRef,
} from '../../modules/cognition/cognition-contract.js';
import { CognitionStateCorrupt } from '../../modules/cognition/cognition-contract.js';
import {
  AllowedInfluenceSchema,
  CognitionPersistenceSchema,
  CognitionScopeSchema,
  CognitionTypeSchema,
  CognitionModelUncertaintySchema,
  TemporalValiditySchema,
  type TemporalValidity,
} from '../../modules/cognition/cognition-model-port.js';
import type {
  CognitionCommandFinalization,
  CognitionCommandRecord,
  CognitionCommitInsert,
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
  CognitionRepository,
  CognitionRevisionEvidenceRef,
  CognitionRevisionHeadRecord,
  CognitionSemanticRelationInsert,
  SourceChangeSuspension,
  CognitionSuccessorInsert,
  CognitionTriggerInsert,
  CoverageSegmentInsert,
  DistillationStateRecord,
  WindowPlanFacts,
} from '../../modules/cognition/cognition-persistence-contract.js';
import type { SqliteDatabase } from './database.js';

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

function temporalColumns(value: TemporalValidity): {
  readonly kind: TemporalValidity['kind'];
  readonly effectiveFromMs: number | null;
  readonly expiresAtMs: number | null;
} {
  // The Cognition owner validates model output before this adapter is called;
  // parse again at the persistence seam so a malformed direct repository
  // caller cannot smuggle a SQLite REAL/NaN temporal value into canonical
  // truth merely by escaping TypeScript's structural type.
  const parsed = TemporalValiditySchema.safeParse(value);
  if (!parsed.success) {
    throw new CognitionStateCorrupt();
  }
  switch (parsed.data.kind) {
    case 'STANDING':
      return { kind: parsed.data.kind, effectiveFromMs: null, expiresAtMs: null };
    case 'EFFECTIVE_FROM':
      return {
        kind: parsed.data.kind,
        effectiveFromMs: parsed.data.effectiveFromMs,
        expiresAtMs: null,
      };
    case 'EXPIRES_AT':
      return {
        kind: parsed.data.kind,
        effectiveFromMs: null,
        expiresAtMs: parsed.data.expiresAtMs,
      };
    case 'EFFECTIVE_DURING':
      return {
        kind: parsed.data.kind,
        effectiveFromMs: parsed.data.effectiveFromMs,
        expiresAtMs: parsed.data.expiresAtMs,
      };
  }
}

function temporalValidityFromRow(
  temporalValidity: string,
  effectiveFromMs: number | null,
  expiresAtMs: number | null,
): TemporalValidity {
  const raw: unknown =
    temporalValidity === 'STANDING'
      ? { kind: temporalValidity }
      : temporalValidity === 'EFFECTIVE_FROM'
        ? { kind: temporalValidity, effectiveFromMs }
        : temporalValidity === 'EXPIRES_AT'
          ? { kind: temporalValidity, expiresAtMs }
          : temporalValidity === 'EFFECTIVE_DURING'
            ? { kind: temporalValidity, effectiveFromMs, expiresAtMs }
            : { kind: temporalValidity };
  const parsed = TemporalValiditySchema.safeParse(raw);
  if (!parsed.success) {
    throw new CognitionStateCorrupt();
  }
  return parsed.data;
}

const DistillationStateSchema = z
  .object({
    subjectKey: z.string().min(1),
    subjectKind: z.enum(['CONVERSATION_STREAM', 'FILE_DISTILLATION']),
    agentRegistrationId: z.string().min(1).nullable(),
    connectorInstallationId: z.string().min(1).nullable(),
    nativeSessionId: z.string().min(1).nullable(),
    projectId: z.string().min(1),
    sourceRevisionId: z.string().min(1).nullable(),
    contiguousCoveredThroughSeq: z.number().int().nonnegative(),
    partialCoveredThroughOrdinal: z.number().int().nonnegative(),
    openTailRevisionId: z.string().min(1).nullable(),
    lastCoveredTurnSourceId: z.string().min(1).nullable(),
    processorVersion: z.string().min(1),
  })
  .strict();

const RevisionHeadSchema = z
  .object({
    revisionId: z.string().min(1),
    cognitionId: z.string().min(1),
    revisionNo: z.number().int().min(1),
    statement: z.string().min(1),
    type: CognitionTypeSchema,
    effectiveScope: EffectiveCognitionScopeSchema,
    scopeProjectId: z.string().min(1),
    scopeAgentRegistrationId: z.string().min(1).nullable(),
    scopeAuthorization: z.object({
      kind: z.enum(['COMMAND_TEXT', 'BROWSER_SCOPE_DIALOG']),
      commandId: z.string().min(1),
    }).strict().nullable(),
    allowedInfluence: z.array(AllowedInfluenceSchema).min(1),
    temporalValidity: TemporalValiditySchema,
    uncertainty: CognitionModelUncertaintySchema,
    assertion: z.enum(['USER_CONFIRMED', 'AUTO_DERIVED', 'SOURCE_ASSERTED_UNVERIFIED']),
    createdByOperationId: z.string().min(1),
    revisionCreatedAtMs: z.number().int().nonnegative(),
    lifecycle: z.enum(['ACTIVE', 'WITHDRAWN']),
    isCurrentHead: z.boolean(),
    deleted: z.boolean(),
  })
  .strict();

interface RevisionHeadRow {
  cognitive_revision_id: string;
  cognition_id: string;
  revision_no: number;
  statement: string;
  type: string;
  effective_scope: string;
  scope_project_id: string;
  scope_agent_registration_id: string | null;
  scope_authorization_kind: 'COMMAND_TEXT' | 'BROWSER_SCOPE_DIALOG' | null;
  scope_authorization_command_id: string | null;
  allowed_influence_json: string;
  temporal_validity: string;
  effective_from_ms: number | null;
  expires_at_ms: number | null;
  uncertainty: string;
  assertion: string;
  created_by_operation_id: string;
  created_at_ms: number;
  lifecycle: string;
  current_revision_id: string;
  deleted_at_ms: number | null;
}

const REVISION_HEAD_SELECT = `SELECT revision.cognitive_revision_id, revision.cognition_id, revision.revision_no,
       revision.statement, revision.type, revision.effective_scope,
       revision.scope_project_id, revision.scope_agent_registration_id,
       revision.scope_authorization_kind, revision.scope_authorization_command_id,
       revision.allowed_influence_json, revision.temporal_validity, revision.effective_from_ms,
       revision.expires_at_ms, revision.uncertainty, revision.assertion,
       revision.created_by_operation_id, revision.created_at_ms,
       cognition.lifecycle, cognition.current_revision_id, revision.deleted_at_ms
  FROM cg_revisions AS revision
  JOIN cg_cognitions AS cognition ON cognition.cognition_id = revision.cognition_id`;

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
export class SqliteCognitionRepository implements CognitionRepository {
  constructor(private readonly db: SqliteDatabase) {}

  transact<T>(operation: () => T): T {
    return this.db.transaction(operation);
  }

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

  insertCognitionWithFirstRevision(record: CognitionCommitInsert): void {
    this.requireScopeAuthorization(record.effectiveScope, record.scopeAuthorization);
    const temporal = temporalColumns(record.temporalValidity);
    this.requireOne(
      this.db.run(
        `INSERT INTO cg_cognitions (cognition_id, current_revision_id, lifecycle, created_at_ms)
         VALUES (?, ?, 'ACTIVE', ?)`,
        record.cognitionId,
        record.revisionId,
        record.createdAtMs,
      ),
    );
    this.requireOne(
      this.db.run(
        `INSERT INTO cg_revisions
           (cognitive_revision_id, cognition_id, revision_no, statement, type,
            effective_scope, scope_project_id, scope_agent_registration_id,
            allowed_influence_json, temporal_validity, effective_from_ms, expires_at_ms,
            uncertainty, assertion,
            created_by_operation_id, scope_authorization_kind, scope_authorization_command_id, created_at_ms)
         VALUES (?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        record.revisionId,
        record.cognitionId,
        record.statement,
        record.type,
        record.effectiveScope,
        record.scopeProjectId,
        record.scopeAgentRegistrationId,
        JSON.stringify(record.allowedInfluence),
        temporal.kind,
        temporal.effectiveFromMs,
        temporal.expiresAtMs,
        record.uncertainty,
        record.assertion,
        record.createdByOperationId,
        record.scopeAuthorization?.kind ?? null,
        record.scopeAuthorization?.commandId ?? null,
        record.createdAtMs,
      ),
    );
    for (const ref of record.basisSpanRefs) {
      this.requireOne(
        this.db.run(
          `INSERT INTO cg_revision_evidence
             (cognitive_revision_id, evidence_span_id, source_revision_id, link_role, ordinal)
           VALUES (?, ?, ?, 'BASIS', ?)`,
          record.revisionId,
          ref.evidenceSpanId,
          ref.sourceRevisionId,
          ref.ordinal,
        ),
      );
    }
  }

  // ---- F1-06: distillation state, coverage, succession and head CAS ----

  ensureDistillationState(input: {
    readonly subjectKey: string;
    readonly subjectKind: 'CONVERSATION_STREAM' | 'FILE_DISTILLATION';
    readonly agentRegistrationId: string | null;
    readonly connectorInstallationId: string | null;
    readonly nativeSessionId: string | null;
    readonly projectId: string;
    readonly sourceRevisionId: string | null;
    readonly processorVersion: string;
    readonly nowMs: number;
  }): DistillationStateRecord {
    this.db.run(
      `INSERT OR IGNORE INTO cg_distillation_states
         (subject_key, subject_kind, agent_registration_id, connector_installation_id,
          native_session_id, project_id, source_revision_id, processor_version,
          created_at_ms, updated_at_ms)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      input.subjectKey,
      input.subjectKind,
      input.agentRegistrationId,
      input.connectorInstallationId,
      input.nativeSessionId,
      input.projectId,
      input.sourceRevisionId,
      input.processorVersion,
      input.nowMs,
      input.nowMs,
    );
    const state = this.getDistillationState(input.subjectKey);
    if (state === null) {
      throw new CognitionStateCorrupt();
    }
    return state;
  }

  getDistillationState(subjectKey: string): DistillationStateRecord | null {
    const row = this.db.get<{
      subject_key: string;
      subject_kind: string;
      agent_registration_id: string | null;
      connector_installation_id: string | null;
      native_session_id: string | null;
      project_id: string;
      source_revision_id: string | null;
      contiguous_covered_through_seq: number;
      partial_covered_through_ordinal: number;
      open_tail_revision_id: string | null;
      last_covered_turn_source_id: string | null;
      processor_version: string;
    }>('SELECT * FROM cg_distillation_states WHERE subject_key = ?', subjectKey);
    if (row === undefined) {
      return null;
    }
    const parsed = DistillationStateSchema.safeParse({
      subjectKey: row.subject_key,
      subjectKind: row.subject_kind,
      agentRegistrationId: row.agent_registration_id,
      connectorInstallationId: row.connector_installation_id,
      nativeSessionId: row.native_session_id,
      projectId: row.project_id,
      sourceRevisionId: row.source_revision_id,
      contiguousCoveredThroughSeq: row.contiguous_covered_through_seq,
      partialCoveredThroughOrdinal: row.partial_covered_through_ordinal,
      openTailRevisionId: row.open_tail_revision_id,
      lastCoveredTurnSourceId: row.last_covered_turn_source_id,
      processorVersion: row.processor_version,
    });
    if (!parsed.success) {
      throw new CognitionStateCorrupt();
    }
    return parsed.data;
  }

  updateDistillationState(
    subjectKey: string,
    patch: {
      readonly contiguousCoveredThroughSeq?: number | undefined;
      readonly partialCoveredThroughOrdinal?: number | undefined;
      readonly openTailRevisionId?: string | null | undefined;
      readonly lastCoveredTurnSourceId?: string | null | undefined;
    },
    updatedAtMs: number,
  ): void {
    const assignments: string[] = ['updated_at_ms = ?'];
    const parameters: Array<string | number | null> = [updatedAtMs];
    const push = (column: string, value: string | number | null | undefined): void => {
      if (value !== undefined) {
        assignments.push(`${column} = ?`);
        parameters.push(value);
      }
    };
    push('contiguous_covered_through_seq', patch.contiguousCoveredThroughSeq);
    push('partial_covered_through_ordinal', patch.partialCoveredThroughOrdinal);
    if (patch.openTailRevisionId !== undefined) {
      assignments.push('open_tail_revision_id = ?');
      parameters.push(patch.openTailRevisionId);
    }
    if (patch.lastCoveredTurnSourceId !== undefined) {
      assignments.push('last_covered_turn_source_id = ?');
      parameters.push(patch.lastCoveredTurnSourceId);
    }
    this.requireOne(
      this.db.run(
        `UPDATE cg_distillation_states SET ${assignments.join(', ')} WHERE subject_key = ?`,
        ...parameters,
        subjectKey,
      ),
    );
  }

  insertCoverageSegment(record: CoverageSegmentInsert): void {
    this.requireOne(
      this.db.run(
        `INSERT INTO cg_coverage_segments
           (segment_id, subject_key, channel, kind, start_seq, end_seq,
            source_revision_refs_json, evidence_span_refs_json, overlap_revision_refs_json,
            window_status, window_result_json, operation_id, created_at_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        record.segmentId,
        record.subjectKey,
        record.channel,
        record.kind,
        record.startSeq,
        record.endSeq,
        JSON.stringify(record.sourceRevisionRefs),
        JSON.stringify(record.evidenceSpanRefs),
        record.overlapRevisionRefs === null ? null : JSON.stringify(record.overlapRevisionRefs),
        record.windowStatus,
        record.windowResult === null ? null : JSON.stringify(record.windowResult),
        record.operationId,
        record.createdAtMs,
      ),
    );
  }

  hasCoverageSegment(
    subjectKey: string,
    kind: string,
    windowStatus: string,
    startSeq: number,
  ): boolean {
    return (
      this.db.get<{ present: number }>(
        `SELECT 1 AS present FROM cg_coverage_segments
         WHERE subject_key = ? AND kind = ? AND window_status = ? AND start_seq = ? LIMIT 1`,
        subjectKey,
        kind,
        windowStatus,
        startSeq,
      ) !== undefined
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

  updateTriggerWindowPlan(
    triggerId: string,
    targetSpanRefs: readonly CognitionTargetSpanRef[],
    contextSpanRefs: readonly CognitionTargetSpanRef[],
    observedDeletionGeneration: number,
    plan: WindowPlanFacts,
  ): void {
    this.requireOne(
      this.db.run(
        `UPDATE cg_triggers
         SET target_span_refs_json = ?, context_span_refs_json = ?,
             observed_deletion_generation = ?, window_plan_json = ?
         WHERE trigger_id = ?`,
        JSON.stringify(targetSpanRefs),
        JSON.stringify(contextSpanRefs),
        observedDeletionGeneration,
        JSON.stringify(plan),
        triggerId,
      ),
    );
  }

  getRevisionHead(revisionId: string): CognitionRevisionHeadRecord | null {
    const row = this.db.get<RevisionHeadRow>(
      `${REVISION_HEAD_SELECT} WHERE revision.cognitive_revision_id = ?`,
      revisionId,
    );
    return row === undefined ? null : this.toRevisionHead(row);
  }

  listRevisionHeads(revisionIds: readonly string[]): readonly CognitionRevisionHeadRecord[] {
    const uniqueRevisionIds = [...new Set(revisionIds)];
    if (uniqueRevisionIds.length === 0) {
      return [];
    }
    const placeholders = uniqueRevisionIds.map(() => '?').join(', ');
    return this.db
      .all<RevisionHeadRow>(
        `${REVISION_HEAD_SELECT} WHERE revision.cognitive_revision_id IN (${placeholders})`,
        ...uniqueRevisionIds,
      )
      .map((row) => this.toRevisionHead(row));
  }

  private toRevisionHead(row: RevisionHeadRow): CognitionRevisionHeadRecord {
    const hasScopeAuthorization =
      row.scope_authorization_kind !== null || row.scope_authorization_command_id !== null;
    if (
      (row.scope_authorization_kind === null) !== (row.scope_authorization_command_id === null) ||
      (row.effective_scope === 'USER_GLOBAL' && !hasScopeAuthorization) ||
      (row.effective_scope !== 'USER_GLOBAL' && hasScopeAuthorization)
    ) {
      throw new CognitionStateCorrupt();
    }
    const parsed = RevisionHeadSchema.safeParse({
      revisionId: row.cognitive_revision_id,
      cognitionId: row.cognition_id,
      revisionNo: row.revision_no,
      statement: row.statement,
      type: row.type,
      effectiveScope: row.effective_scope,
      scopeProjectId: row.scope_project_id,
      scopeAgentRegistrationId: row.scope_agent_registration_id,
      scopeAuthorization:
        row.scope_authorization_kind === null || row.scope_authorization_command_id === null
          ? null
          : { kind: row.scope_authorization_kind, commandId: row.scope_authorization_command_id },
      allowedInfluence: JSON.parse(row.allowed_influence_json),
      temporalValidity: temporalValidityFromRow(
        row.temporal_validity,
        row.effective_from_ms,
        row.expires_at_ms,
      ),
      uncertainty: row.uncertainty,
      assertion: row.assertion,
      createdByOperationId: row.created_by_operation_id,
      revisionCreatedAtMs: row.created_at_ms,
      lifecycle: row.lifecycle,
      isCurrentHead: row.current_revision_id === row.cognitive_revision_id,
      deleted: row.deleted_at_ms !== null,
    });
    if (!parsed.success) {
      throw new CognitionStateCorrupt();
    }
    return parsed.data;
  }

  listRevisionBasisRefs(
    revisionId: string,
  ): readonly { readonly evidenceSpanId: string; readonly sourceRevisionId: string }[] {
    return this.db
      .all<{ evidence_span_id: string; source_revision_id: string }>(
        `SELECT evidence_span_id, source_revision_id FROM cg_revision_evidence
         WHERE cognitive_revision_id = ? AND link_role = 'BASIS' ORDER BY ordinal`,
        revisionId,
      )
      .map((row) => ({
        evidenceSpanId: row.evidence_span_id,
        sourceRevisionId: row.source_revision_id,
      }));
  }

  listRevisionEvidenceRefs(revisionId: string): readonly CognitionRevisionEvidenceRef[] {
    return this.db
      .all<{
        evidence_span_id: string;
        source_revision_id: string;
        link_role: string;
        ordinal: number;
      }>(
        `SELECT evidence_span_id, source_revision_id, link_role, ordinal
         FROM cg_revision_evidence
         WHERE cognitive_revision_id = ?
         ORDER BY link_role, ordinal`,
        revisionId,
      )
      .map((row) => {
        if (row.link_role !== 'BASIS' && row.link_role !== 'SUPPORT') {
          throw new CognitionStateCorrupt();
        }
        return {
          evidenceSpanId: row.evidence_span_id,
          sourceRevisionId: row.source_revision_id,
          linkRole: row.link_role,
          ordinal: row.ordinal,
        };
      });
  }

  listRevisionEvidenceRefsForRevisions(
    revisionIds: readonly string[],
  ): readonly (CognitionRevisionEvidenceRef & { readonly revisionId: string })[] {
    const uniqueRevisionIds = [...new Set(revisionIds)];
    if (uniqueRevisionIds.length === 0) {
      return [];
    }
    const placeholders = uniqueRevisionIds.map(() => '?').join(', ');
    return this.db
      .all<{
        cognitive_revision_id: string;
        evidence_span_id: string;
        source_revision_id: string;
        link_role: string;
        ordinal: number;
      }>(
        `SELECT cognitive_revision_id, evidence_span_id, source_revision_id, link_role, ordinal
         FROM cg_revision_evidence
         WHERE cognitive_revision_id IN (${placeholders})
         ORDER BY cognitive_revision_id, link_role, ordinal`,
        ...uniqueRevisionIds,
      )
      .map((row) => {
        if (row.link_role !== 'BASIS' && row.link_role !== 'SUPPORT') {
          throw new CognitionStateCorrupt();
        }
        return {
          revisionId: row.cognitive_revision_id,
          evidenceSpanId: row.evidence_span_id,
          sourceRevisionId: row.source_revision_id,
          linkRole: row.link_role,
          ordinal: row.ordinal,
        };
      });
  }

  upsertSourceChangeSuspension(
    input: SourceChangeSuspension & { readonly createdAtMs: number },
  ): void {
    this.db.run(
      `INSERT INTO cg_source_change_suspensions (
         operation_id, cognition_id, suspended_revision_id, source_id,
         source_revision_id, deletion_generation, created_at_ms
       ) VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (operation_id, cognition_id, source_revision_id) DO UPDATE SET
         suspended_revision_id = excluded.suspended_revision_id,
         source_id = excluded.source_id,
         deletion_generation = excluded.deletion_generation,
         created_at_ms = excluded.created_at_ms`,
      input.operationId,
      input.cognitionId,
      input.suspendedRevisionId,
      input.sourceId,
      input.sourceRevisionId,
      input.deletionGeneration,
      input.createdAtMs,
    );
  }

  listSourceChangeSuspensions(cognitionId: string): readonly SourceChangeSuspension[] {
    return this.db.all<{
      operation_id: string;
      cognition_id: string;
      suspended_revision_id: string;
      source_id: string;
      source_revision_id: string;
      deletion_generation: number;
    }>(
      `SELECT operation_id, cognition_id, suspended_revision_id, source_id,
              source_revision_id, deletion_generation
       FROM cg_source_change_suspensions
       WHERE cognition_id = ?
       ORDER BY created_at_ms, operation_id, source_revision_id`,
      cognitionId,
    ).map((row) => ({
      operationId: row.operation_id,
      cognitionId: row.cognition_id,
      suspendedRevisionId: row.suspended_revision_id,
      sourceId: row.source_id,
      sourceRevisionId: row.source_revision_id,
      deletionGeneration: row.deletion_generation,
    }));
  }

  cognitionIdsSuspendedBySourceChangeOperation(operationId: string): readonly string[] {
    return this.db.all<{ cognition_id: string }>(
      `SELECT DISTINCT cognition_id FROM cg_source_change_suspensions
       WHERE operation_id = ? ORDER BY cognition_id`,
      operationId,
    ).map((row) => row.cognition_id);
  }

  isSourceChangeSuspended(cognitionId: string): boolean {
    return this.db.get<{ n: number }>(
      'SELECT COUNT(*) AS n FROM cg_source_change_suspensions WHERE cognition_id = ?',
      cognitionId,
    )?.n !== 0;
  }

  suspendedCognitionIds(cognitionIds: readonly string[]): readonly string[] {
    const uniqueCognitionIds = [...new Set(cognitionIds)];
    if (uniqueCognitionIds.length === 0) {
      return [];
    }
    const placeholders = uniqueCognitionIds.map(() => '?').join(', ');
    return this.db
      .all<{ cognition_id: string }>(
        `SELECT DISTINCT cognition_id FROM cg_source_change_suspensions
         WHERE cognition_id IN (${placeholders})`,
        ...uniqueCognitionIds,
      )
      .map((row) => row.cognition_id);
  }

  clearSourceChangeSuspensions(cognitionId: string): void {
    this.db.run(
      'DELETE FROM cg_source_change_suspensions WHERE cognition_id = ?',
      cognitionId,
    );
  }

  insertRevisionSuccessor(record: CognitionSuccessorInsert): void {
    this.requireScopeAuthorization(record.effectiveScope, record.scopeAuthorization);
    const temporal = temporalColumns(record.temporalValidity);
    this.requireOne(
      this.db.run(
        `INSERT INTO cg_revisions
           (cognitive_revision_id, cognition_id, revision_no, statement, type,
            effective_scope, scope_project_id, scope_agent_registration_id,
            allowed_influence_json, temporal_validity, effective_from_ms, expires_at_ms,
            uncertainty, assertion,
            created_by_operation_id, scope_authorization_kind, scope_authorization_command_id, created_at_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        record.revisionId,
        record.cognitionId,
        record.revisionNo,
        record.statement,
        record.type,
        record.effectiveScope,
        record.scopeProjectId,
        record.scopeAgentRegistrationId,
        JSON.stringify(record.allowedInfluence),
        temporal.kind,
        temporal.effectiveFromMs,
        temporal.expiresAtMs,
        record.uncertainty,
        record.assertion,
        record.createdByOperationId,
        record.scopeAuthorization?.kind ?? null,
        record.scopeAuthorization?.commandId ?? null,
        record.createdAtMs,
      ),
    );
    this.requireOne(
      this.db.run(
        `INSERT INTO cg_revision_parents
           (cognitive_revision_id, parent_revision_id, relation, created_at_ms)
         VALUES (?, ?, ?, ?)`,
        record.revisionId,
        record.parentRevisionId,
        record.parentRelation ?? 'REINFORCEMENT',
        record.createdAtMs,
      ),
    );
    for (const ref of record.basisSpanRefs) {
      this.requireOne(
        this.db.run(
          `INSERT INTO cg_revision_evidence
             (cognitive_revision_id, evidence_span_id, source_revision_id, link_role, ordinal)
           VALUES (?, ?, ?, 'BASIS', ?)`,
          record.revisionId,
          ref.evidenceSpanId,
          ref.sourceRevisionId,
          ref.ordinal,
        ),
      );
    }
    for (const ref of record.supportSpanRefs ?? []) {
      this.requireOne(
        this.db.run(
          `INSERT INTO cg_revision_evidence
             (cognitive_revision_id, evidence_span_id, source_revision_id, link_role, ordinal)
           VALUES (?, ?, ?, 'SUPPORT', ?)`,
          record.revisionId,
          ref.evidenceSpanId,
          ref.sourceRevisionId,
          ref.ordinal,
        ),
      );
    }
  }

  compareAndSwapHead(
    cognitionId: string,
    expectedCurrentRevisionId: string,
    nextCurrentRevisionId: string,
    nextLifecycle?: 'ACTIVE' | 'WITHDRAWN',
  ): boolean {
    return (
      this.db.run(
        `UPDATE cg_cognitions
         SET current_revision_id = ?, lifecycle = COALESCE(?, lifecycle)
         WHERE cognition_id = ? AND current_revision_id = ?`,
        nextCurrentRevisionId,
        nextLifecycle ?? null,
        cognitionId,
        expectedCurrentRevisionId,
      ).changes === 1
    );
  }

  private requireScopeAuthorization(
    effectiveScope: CognitionCommitInsert['effectiveScope'],
    scopeAuthorization: CognitionCommitInsert['scopeAuthorization'],
  ): void {
    const hasAuthorization = scopeAuthorization !== null && scopeAuthorization !== undefined;
    if ((effectiveScope === 'USER_GLOBAL') !== hasAuthorization) {
      throw new CognitionStateCorrupt();
    }
  }

  getCurrentHead(cognitionId: string): CognitionRevisionHeadRecord | null {
    const row = this.db.get<{ current_revision_id: string }>(
      'SELECT current_revision_id FROM cg_cognitions WHERE cognition_id = ?',
      cognitionId,
    );
    if (row === undefined) {
      return null;
    }
    return this.getRevisionHead(row.current_revision_id);
  }

  insertSemanticRelation(record: CognitionSemanticRelationInsert): void {
    this.requireOne(
      this.db.run(
        `INSERT INTO cg_semantic_relations
           (relation_id, revision_id, related_revision_id, relation,
            created_by_operation_id, created_at_ms)
         VALUES (?, ?, ?, ?, ?, ?)`,
        record.relationId,
        record.revisionId,
        record.relatedRevisionId,
        record.relation,
        record.createdByOperationId,
        record.createdAtMs,
      ),
    );
  }

  /** A DEFERRED-held identity converges to the commit that produced it. */
  commitExistingProposal(proposalId: string, cognitionId: string): boolean {
    return (
      this.db.run(
        `UPDATE cg_proposals SET disposition = 'COMMITTED', cognition_id = ?
         WHERE proposal_id = ? AND disposition = 'DEFERRED'`,
        cognitionId,
        proposalId,
      ).changes === 1
    );
  }

  listCurrentRevisionRefs(): readonly {
    readonly revisionId: string;
    readonly cognitionId: string;
  }[] {
    return this.db
      .all<{ revision_id: string; cognition_id: string }>(
        `SELECT cognition.current_revision_id AS revision_id, cognition.cognition_id
         FROM cg_cognitions AS cognition
         JOIN cg_revisions AS revision
           ON revision.cognitive_revision_id = cognition.current_revision_id
         WHERE cognition.lifecycle = 'ACTIVE' AND revision.deleted_at_ms IS NULL
         ORDER BY revision.created_at_ms, revision_id`,
      )
      .map((row) => ({ revisionId: row.revision_id, cognitionId: row.cognition_id }));
  }

  revisionIdsWithBasisIn(sourceRevisionIds: readonly string[]): readonly string[] {
    if (sourceRevisionIds.length === 0) {
      return [];
    }
    const placeholders = sourceRevisionIds.map(() => '?').join(', ');
    return this.db
      .all<{ cognitive_revision_id: string }>(
        `SELECT DISTINCT cognitive_revision_id FROM cg_revision_evidence
         WHERE source_revision_id IN (${placeholders}) AND link_role = 'BASIS'`,
        ...sourceRevisionIds,
      )
      .map((row) => row.cognitive_revision_id);
  }

  revisionIdsWithEvidenceIn(sourceRevisionIds: readonly string[]): readonly string[] {
    if (sourceRevisionIds.length === 0) {
      return [];
    }
    const placeholders = sourceRevisionIds.map(() => '?').join(', ');
    return this.db
      .all<{ cognitive_revision_id: string }>(
        `SELECT DISTINCT cognitive_revision_id FROM cg_revision_evidence
         WHERE source_revision_id IN (${placeholders})`,
        ...sourceRevisionIds,
      )
      .map((row) => row.cognitive_revision_id);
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

  private requireOne(result: { changes: number }): void {
    if (result.changes !== 1) {
      throw new CognitionStateCorrupt();
    }
  }
}
