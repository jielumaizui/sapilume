import { z } from 'zod';
import {
  EffectiveCognitionScopeSchema,
  type CognitionTargetSpanRef,
} from '../../modules/cognition/cognition-contract.js';
import { CognitionStateCorrupt } from '../../modules/cognition/cognition-contract.js';
import {
  AllowedInfluenceSchema,
  CognitionTypeSchema,
  CognitionModelUncertaintySchema,
  TemporalValiditySchema,
} from '../../modules/cognition/cognition-model-port.js';
import type {
  CognitionCommitInsert,
  CognitionRepository,
  CognitionRevisionEvidenceRef,
  CognitionRevisionHeadRecord,
  CognitionSemanticRelationInsert,
  SourceChangeSuspension,
  CognitionSuccessorInsert,
  CoverageSegmentInsert,
  DistillationStateRecord,
  WindowPlanFacts,
} from '../../modules/cognition/cognition-persistence-contract.js';
import type { SqliteDatabase } from './database.js';
import { CognitionOperationStore } from './cognition-operation-store.js';
import { temporalColumns, temporalValidityFromRow } from './cognition-temporal-columns.js';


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

export class SqliteCognitionRepository extends CognitionOperationStore implements CognitionRepository {
  constructor(db: SqliteDatabase) {
    super(db);
  }

  transact<T>(operation: () => T): T {
    return this.db.transaction(operation);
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

}
