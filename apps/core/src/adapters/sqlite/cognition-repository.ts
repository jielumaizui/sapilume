import type { CognitionConsolidationCutPlan, CognitionConsolidationCutRecord } from '../../modules/cognition/cognition-consolidation-contract.js';
import { type CognitionLexicalProjection, CognitionStateCorrupt, type CognitionTargetSpanRef } from '../../modules/cognition/cognition-contract.js';
import type {
  CognitionCommitInsert,
  CognitionExportRevisionPage,
  CognitionHeadIdentity,
  CognitionMultiHeadMergeInsert,
  CognitionRelationCandidateInsert,
  CognitionRepository,
  CognitionRevisionEvidenceRef,
  CognitionRevisionHeadRecord,
  CognitionSemanticRelationInsert,
  CognitionSuccessorInsert,
  ConversationEpisodeRecord,
  CoverageSegmentInsert,
  DistillationStateRecord,
  ExclusiveSourceCognition,
  ExclusiveSourceCognitionCandidatePage,
  ExclusiveSourceCognitionSnapshot,
  WindowPlanFacts,
} from '../../modules/cognition/cognition-persistence-contract.js';
import type { ReadModelStore } from '../../support/read-models/read-model-store.js';
import { CognitionConsolidationRepository } from './cognition-consolidation-repository.js';
import { CognitionDistillationStateRepository } from './cognition-distillation-state-repository.js';
import { CognitionEpisodeRepository } from './cognition-episode-repository.js';
import { CognitionExportRepository } from './cognition-export-repository.js';
import { CognitionReadinessStore } from './cognition-readiness-store.js';
import { advanceCognitionContextWatermark } from './cognition-owner-state.js';
import { type CognitionRevisionHeadRow, decodeCognitionRevisionHead } from './cognition-row-codec.js';
import { CognitionSemanticMergeStore } from './cognition-semantic-merge-store.js';
import { CognitionSourceDeletionRepository } from './cognition-source-deletion-repository.js';
import { temporalColumns } from './cognition-temporal-columns.js';
import type { SqliteDatabase } from './database.js';

const HIVE_RELATION_RECEIPT_BATCH_SIZE = 1_000;
const REVISION_HEAD_SELECT = `SELECT revision.cognitive_revision_id, revision.cognition_id, revision.revision_no,
       revision.statement, revision.cognition_type, revision.applicability_json,
       revision.allowed_influence_json, revision.temporal_validity, revision.effective_from_ms,
       revision.expires_at_ms, revision.uncertainty, revision.assertion_status,
       revision.created_by_operation_id, revision.created_at_ms,
       cognition.lifecycle_state, cognition.current_revision_id
  FROM cg_revisions AS revision
  JOIN cg_cognitions AS cognition ON cognition.cognition_id = revision.cognition_id`;

export class SqliteCognitionRepository extends CognitionReadinessStore implements CognitionRepository {
  private onHeadChanged: ((cognitionId: string) => void) | null = null;
  private readonly sourceDeletion: CognitionSourceDeletionRepository;
  private readonly exportEnumeration: CognitionExportRepository;
  private readonly episodes: CognitionEpisodeRepository;
  private readonly consolidations: CognitionConsolidationRepository;
  private readonly distillationStates: CognitionDistillationStateRepository;
  private readonly semanticMerges: CognitionSemanticMergeStore;

  constructor(db: SqliteDatabase, readModels: ReadModelStore) {
    super(db, readModels);
    this.sourceDeletion = new CognitionSourceDeletionRepository(db, readModels);
    this.exportEnumeration = new CognitionExportRepository(db);
    this.episodes = new CognitionEpisodeRepository(db);
    this.consolidations = new CognitionConsolidationRepository(db);
    this.distillationStates = new CognitionDistillationStateRepository(db);
    this.semanticMerges = new CognitionSemanticMergeStore(db);
  }

  attachWithdrawalInvalidation(invalidate: (cognitionId: string) => void): void {
    this.onHeadChanged = invalidate;
  }

  planConsolidationCuts(input: { readonly episodeId: string; readonly subjectKey: string }): readonly CognitionConsolidationCutPlan[] {
    return this.consolidations.planCuts(input.episodeId, input.subjectKey);
  }
  insertConsolidationCut(record: CognitionConsolidationCutRecord): void {
    this.consolidations.insert(record);
  }
  getConsolidationCut(operationId: string): CognitionConsolidationCutRecord | null {
    return this.consolidations.get(operationId);
  }
  currentConsolidationDeniedAgentIds(ids: readonly string[]): readonly string[] {
    return this.consolidations.currentDeniedAgents(ids);
  }
  applyConsolidationDeniedAgents(cognitionId: string, agentIds: readonly string[], userId: string, nowMs: number): void {
    this.consolidations.applyDeniedAgents(cognitionId, agentIds, userId, nowMs);
  }

  enumerateExportableRevisions(input: { readonly afterRevisionId: string | null; readonly limit: number }): CognitionExportRevisionPage {
    return this.exportEnumeration.enumerateExportableRevisions(input);
  }

  transact<T>(operation: () => T): T {
    return this.db.transaction(operation);
  }

  cognitionHeadIdentity(): CognitionHeadIdentity {
    return this.sourceDeletion.cognitionHeadIdentity();
  }

  scanExclusiveSourceDeletionCandidates(input: {
    readonly sourceRevisionIds: readonly string[];
    readonly afterRevisionId: string | null;
    readonly limit: number;
  }): ExclusiveSourceCognitionCandidatePage {
    return this.sourceDeletion.scanExclusiveSourceDeletionCandidates(input);
  }

  materializeExclusiveSourceDeletionSnapshot(input: {
    readonly sourceRevisionIds: readonly string[];
    readonly expectedWatermark: number;
    readonly expectedCount: number;
  }): ExclusiveSourceCognitionSnapshot | null {
    return this.sourceDeletion.materializeExclusiveSourceDeletionSnapshot(input);
  }

  retractExclusiveSourceCognitions(input: {
    readonly operationId: string;
    readonly sourceId: string;
    readonly items: readonly ExclusiveSourceCognition[];
    readonly createdAtMs: number;
  }): void {
    this.sourceDeletion.retractExclusiveSourceCognitions(input);
  }

  insertCognitionWithFirstRevision(record: CognitionCommitInsert): void {
    const temporal = temporalColumns(record.temporalValidity);
    this.requireOne(
      this.db.run(
        `INSERT INTO cg_cognitions (cognition_id, current_revision_id, lifecycle_state, created_at_ms)
         VALUES (?, NULL, 'ACTIVE', ?)`,
        record.cognitionId,
        record.createdAtMs,
      ),
    );
    this.requireOne(
      this.db.run(
        `INSERT INTO cg_revisions
           (cognitive_revision_id, cognition_id, revision_no, statement, cognition_type,
            applicability_json,
            allowed_influence_json, temporal_validity, effective_from_ms, expires_at_ms,
            uncertainty, assertion_status, created_by_operation_id, lifecycle_state, created_at_ms)
         VALUES (?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'ACTIVE', ?)`,
        record.revisionId,
        record.cognitionId,
        record.statement,
        record.type,
        JSON.stringify(record.applicability),
        JSON.stringify(record.allowedInfluence),
        temporal.kind,
        temporal.effectiveFromMs,
        temporal.expiresAtMs,
        record.uncertainty,
        record.assertion,
        record.createdByOperationId,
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
    this.requireOne(
      this.db.run(
        `UPDATE cg_cognitions
       SET current_revision_id = ?,
           current_statement_utf8_bytes = (
             SELECT length(CAST(statement AS BLOB)) FROM cg_revisions
             WHERE cognitive_revision_id = ?
           )
       WHERE cognition_id = ? AND current_revision_id IS NULL`,
        record.revisionId,
        record.revisionId,
        record.cognitionId,
      ),
    );
    this.advanceActiveHeadCount(1);
    this.advanceOwnerWatermark();
    this.recordHiveChange(record.cognitionId, record.createdAtMs);
  }

  // ---- F1-06: distillation state, coverage, succession and head CAS ----

  ensureDistillationState(input: {
    readonly subjectKey: string;
    readonly subjectKind: 'CONVERSATION_STREAM' | 'FILE_DISTILLATION';
    readonly agentRegistrationId: string | null;
    readonly connectorInstallationId: string | null;
    readonly nativeSessionId: string | null;
    readonly sourceRevisionId: string | null;
    readonly processorVersion: string;
    readonly nowMs: number;
  }): DistillationStateRecord {
    return this.distillationStates.ensure(input);
  }

  getDistillationState(subjectKey: string): DistillationStateRecord | null {
    return this.distillationStates.get(subjectKey);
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
    this.distillationStates.update(subjectKey, patch, updatedAtMs);
  }

  insertCoverageSegment(record: CoverageSegmentInsert): void {
    this.episodes.insertSegment(record);
  }

  getOpenConversationEpisode(subjectKey: string): ConversationEpisodeRecord | null {
    return this.episodes.getOpen(subjectKey);
  }

  createConversationEpisode(input: {
    readonly episodeId: string;
    readonly subjectKey: string;
    readonly startSeq: number;
    readonly processorVersion: string;
    readonly createdAtMs: number;
  }): ConversationEpisodeRecord {
    return this.episodes.create(input);
  }

  updateConversationEpisode(input: {
    readonly episodeId: string;
    readonly endSeq: number;
    readonly boundaryReasonCode: string;
    readonly openClaimSpanRefs: readonly string[];
    readonly close: boolean;
    readonly updatedAtMs: number;
  }): void {
    this.episodes.update(input);
  }

  coverageScanProgress(subjectKey: string): { scanThroughSeq: number; partialThroughOrdinal: number } {
    return this.episodes.scanProgress(subjectKey);
  }

  contiguousCoveredThroughSeq(subjectKey: string, candidateEndSeq: number): number {
    return this.episodes.contiguousThrough(subjectKey, candidateEndSeq);
  }

  hasCoverageSegment(subjectKey: string, kind: string, gapCode: string, startSeq: number): boolean {
    return this.episodes.hasSegment(subjectKey, kind, gapCode, startSeq);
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
    const row = this.db.get<CognitionRevisionHeadRow>(`${REVISION_HEAD_SELECT} WHERE revision.cognitive_revision_id = ?`, revisionId);
    return row === undefined ? null : this.toRevisionHead(row);
  }

  listRevisionHeads(revisionIds: readonly string[]): readonly CognitionRevisionHeadRecord[] {
    const uniqueRevisionIds = [...new Set(revisionIds)];
    if (uniqueRevisionIds.length === 0) {
      return [];
    }
    const placeholders = uniqueRevisionIds.map(() => '?').join(', ');
    return this.db
      .all<CognitionRevisionHeadRow>(`${REVISION_HEAD_SELECT} WHERE revision.cognitive_revision_id IN (${placeholders})`, ...uniqueRevisionIds)
      .map((row) => this.toRevisionHead(row));
  }

  listConflictedRevisionIds(revisionIds: readonly string[]): readonly string[] {
    const uniqueRevisionIds = [...new Set(revisionIds)];
    if (uniqueRevisionIds.length === 0) return [];
    const placeholders = uniqueRevisionIds.map(() => '?').join(', ');
    return this.db
      .all<{ revision_id: string }>(
        `SELECT from_revision_id AS revision_id FROM cg_relations
       WHERE lifecycle_state = 'ACTIVE' AND relation_type = 'CONTRADICTS'
         AND from_revision_id IN (${placeholders})
       UNION
       SELECT to_revision_id AS revision_id FROM cg_relations
       WHERE lifecycle_state = 'ACTIVE' AND relation_type = 'CONTRADICTS'
         AND to_revision_id IN (${placeholders})`,
        ...uniqueRevisionIds,
        ...uniqueRevisionIds,
      )
      .map((row) => row.revision_id);
  }

  private toRevisionHead(row: CognitionRevisionHeadRow): CognitionRevisionHeadRecord {
    return decodeCognitionRevisionHead(row);
  }

  listRevisionBasisRefs(revisionId: string): readonly { readonly evidenceSpanId: string; readonly sourceRevisionId: string }[] {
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
        if (!['BASIS', 'COMMENT', 'CONTEXT', 'RELATION'].includes(row.link_role)) {
          throw new CognitionStateCorrupt();
        }
        return {
          evidenceSpanId: row.evidence_span_id,
          sourceRevisionId: row.source_revision_id,
          linkRole: row.link_role as CognitionRevisionEvidenceRef['linkRole'],
          ordinal: row.ordinal,
        };
      });
  }

  listRevisionEvidenceRefsForRevisions(revisionIds: readonly string[]): readonly (CognitionRevisionEvidenceRef & { readonly revisionId: string })[] {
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
        if (!['BASIS', 'COMMENT', 'CONTEXT', 'RELATION'].includes(row.link_role)) {
          throw new CognitionStateCorrupt();
        }
        return {
          revisionId: row.cognitive_revision_id,
          evidenceSpanId: row.evidence_span_id,
          sourceRevisionId: row.source_revision_id,
          linkRole: row.link_role as CognitionRevisionEvidenceRef['linkRole'],
          ordinal: row.ordinal,
        };
      });
  }

  insertRevisionSuccessor(record: CognitionSuccessorInsert): void {
    const temporal = temporalColumns(record.temporalValidity);
    this.requireOne(
      this.db.run(
        `INSERT INTO cg_revisions
           (cognitive_revision_id, cognition_id, revision_no, statement, cognition_type,
            applicability_json,
            allowed_influence_json, temporal_validity, effective_from_ms, expires_at_ms,
            uncertainty, assertion_status, created_by_operation_id, lifecycle_state, created_at_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        record.revisionId,
        record.cognitionId,
        record.revisionNo,
        record.statement,
        record.type,
        JSON.stringify(record.applicability),
        JSON.stringify(record.allowedInfluence),
        temporal.kind,
        temporal.effectiveFromMs,
        temporal.expiresAtMs,
        record.uncertainty,
        record.assertion,
        record.createdByOperationId,
        record.revisionLifecycle,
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
        record.parentRelation,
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
           VALUES (?, ?, ?, 'COMMENT', ?)`,
          record.revisionId,
          ref.evidenceSpanId,
          ref.sourceRevisionId,
          ref.ordinal,
        ),
      );
    }
  }

  commitMultiHeadMerge(record: CognitionMultiHeadMergeInsert): void {
    const parents = this.semanticMerges.commit(record);
    this.advanceActiveHeadCount(-(parents.length - 1));
    for (const parent of parents) this.historicizeRelations(parent.revisionId, record.createdAtMs);
    this.advanceOwnerWatermark();
    for (const parent of parents) {
      this.recordHiveChange(parent.cognitionId, record.createdAtMs);
    }
    for (const parent of parents.slice(1)) this.onHeadChanged?.(parent.cognitionId);
    advanceCognitionContextWatermark(this.db);
  }

  compareAndSwapHead(cognitionId: string, expectedCurrentRevisionId: string, nextCurrentRevisionId: string, nextLifecycle?: 'ACTIVE' | 'WITHDRAWN'): boolean {
    const changed =
      this.db.run(
        `UPDATE cg_cognitions
         SET current_revision_id = ?, lifecycle_state = COALESCE(?, lifecycle_state),
             current_statement_utf8_bytes = (
               SELECT length(CAST(statement AS BLOB)) FROM cg_revisions
               WHERE cognitive_revision_id = ?
             )
         WHERE cognition_id = ? AND current_revision_id = ? AND lifecycle_state = 'ACTIVE'`,
        nextCurrentRevisionId,
        nextLifecycle ?? null,
        nextCurrentRevisionId,
        cognitionId,
        expectedCurrentRevisionId,
      ).changes === 1;
    if (changed) {
      const changedAtMs = Date.now();
      if (nextLifecycle === 'WITHDRAWN') this.advanceActiveHeadCount(-1);
      this.historicizeRelations(expectedCurrentRevisionId, changedAtMs);
      this.advanceOwnerWatermark();
      this.recordHiveChange(cognitionId, changedAtMs);
      if (nextLifecycle === 'WITHDRAWN') this.onHeadChanged?.(cognitionId);
    }
    return changed;
  }

  private advanceActiveHeadCount(delta: number): void {
    if (!Number.isSafeInteger(delta) || delta === 0) throw new CognitionStateCorrupt();
    if (
      this.db.run(
        `UPDATE cg_owner_state SET active_head_count = active_head_count + ?
       WHERE owner_id = 1 AND active_head_count + ? >= 0`,
        delta,
        delta,
      ).changes !== 1
    )
      throw new CognitionStateCorrupt();
  }

  getCurrentHead(cognitionId: string): CognitionRevisionHeadRecord | null {
    const row = this.db.get<CognitionRevisionHeadRow>(
      `${REVISION_HEAD_SELECT} WHERE revision.cognitive_revision_id =
         (SELECT current_revision_id FROM cg_cognitions WHERE cognition_id = ?)`,
      cognitionId,
    );
    return row === undefined ? null : this.toRevisionHead(row);
  }

  hasJudgmentStandardPayload(revisionId: string): boolean {
    if (this.db.get('SELECT 1 FROM cg_judgment_standard_payloads WHERE cognitive_revision_id = ?', revisionId) !== undefined) return true;
    if (
      this.db.get(
        `SELECT 1 FROM cg_admission_decisions
         WHERE result_revision_id = ? AND reason_code = 'DIRECT_USER_NORM'`,
        revisionId,
      ) !== undefined
    ) {
      throw new CognitionStateCorrupt();
    }
    return false;
  }

  copyJudgmentStandardPayloadForRetraction(sourceRevisionId: string, targetRevisionId: string, createdAtMs: number): boolean {
    return (
      this.db.run(
        `INSERT INTO cg_judgment_standard_payloads (
           cognitive_revision_id, semantic_form, command_id, payload_version,
           payload_json, canonical_digest, norm_source_revision_id,
           norm_evidence_span_id, material_applicability_covered, created_at_ms
         )
         SELECT ?, semantic_form, NULL, payload_version, payload_json,
                canonical_digest, norm_source_revision_id, norm_evidence_span_id,
                material_applicability_covered, ?
         FROM cg_judgment_standard_payloads
         WHERE cognitive_revision_id = ?`,
        targetRevisionId,
        createdAtMs,
        sourceRevisionId,
      ).changes === 1
    );
  }

  insertSemanticRelation(record: CognitionSemanticRelationInsert): void {
    const symmetric = record.relation === 'CONTRADICTS' || record.relation === 'RELATED';
    const [fromRevisionId, toRevisionId] =
      symmetric && record.fromRevisionId > record.toRevisionId ? [record.toRevisionId, record.fromRevisionId] : [record.fromRevisionId, record.toRevisionId];
    this.requireOne(
      this.db.run(
        `INSERT INTO cg_relations
           (relation_id, from_revision_id, to_revision_id, relation_type,
            admission_decision_id, created_by_operation_id, explanation,
            lifecycle_state, created_at_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'ACTIVE', ?)`,
        record.relationId,
        fromRevisionId,
        toRevisionId,
        record.relation,
        record.admissionDecisionId,
        record.createdByOperationId,
        record.explanation,
        record.createdAtMs,
      ),
    );
    this.recordHiveRelationChanges([record.relationId], record.createdAtMs);
    advanceCognitionContextWatermark(this.db);
  }

  insertRelationCandidate(record: CognitionRelationCandidateInsert): void {
    this.requireOne(
      this.db.run(
        `INSERT INTO cg_relation_candidates (
         candidate_id, interpretation_id, operation_id, from_proposal_id,
         from_cognition_id, from_revision_id, to_cognition_id, to_revision_id,
         relation_type, confidence, explanation, state, decision_reason_code,
         created_at_ms, updated_at_ms
       )
       SELECT ?, ?, ?, ?, ?, ?, revision.cognition_id, ?, ?, ?, ?, ?, ?, ?, ?
       FROM cg_revisions AS revision WHERE revision.cognitive_revision_id = ?`,
        record.candidateId,
        record.interpretationId,
        record.operationId,
        record.fromProposalId,
        record.fromCognitionId,
        record.fromRevisionId,
        record.toRevisionId,
        record.relationType,
        record.confidence,
        record.explanation,
        record.state,
        record.decisionReasonCode,
        record.createdAtMs,
        record.createdAtMs,
        record.toRevisionId,
      ),
    );
  }

  acceptRelationCandidate(input: {
    readonly candidateId: string;
    readonly fromProposalId: string;
    readonly fromCognitionId: string;
    readonly fromRevisionId: string;
    readonly admissionDecisionId: string;
    readonly relationId: string;
    readonly updatedAtMs: number;
  }): void {
    this.requireOne(
      this.db.run(
        `UPDATE cg_relation_candidates
       SET from_proposal_id = ?, from_cognition_id = ?, from_revision_id = ?,
           state = 'ACCEPTED', decision_reason_code = 'RELATION_ADMITTED',
           admission_decision_id = ?, accepted_relation_id = ?, updated_at_ms = ?
       WHERE candidate_id = ? AND state = 'PROPOSED'`,
        input.fromProposalId,
        input.fromCognitionId,
        input.fromRevisionId,
        input.admissionDecisionId,
        input.relationId,
        input.updatedAtMs,
        input.candidateId,
      ),
    );
  }

  private historicizeRelations(revisionId: string, nowMs: number): void {
    const relationIds = this.db
      .all<{ relation_id: string }>(
        `SELECT relation_id FROM cg_relations
       WHERE lifecycle_state = 'ACTIVE' AND (from_revision_id = ? OR to_revision_id = ?)`,
        revisionId,
        revisionId,
      )
      .map((row) => row.relation_id);
    if (relationIds.length === 0) return;
    const payload = JSON.stringify(relationIds);
    this.db.run(
      `UPDATE cg_relations SET lifecycle_state = 'HISTORICAL'
       WHERE relation_id IN (SELECT CAST(value AS TEXT) FROM json_each(?))`,
      payload,
    );
    this.db.run(
      `UPDATE cg_relation_candidates SET state = 'HISTORICAL', updated_at_ms = ?
       WHERE state = 'ACCEPTED'
         AND accepted_relation_id IN (SELECT CAST(value AS TEXT) FROM json_each(?))`,
      nowMs,
      payload,
    );
    this.recordHiveRelationChanges(relationIds, nowMs);
  }

  private recordHiveChange(cognitionId: string, createdAtMs: number): void {
    this.readModels.recordOwnerChange({
      space: 'hive',
      ownerKind: 'COGNITION',
      ownerObjectId: cognitionId,
      dueAtMs: createdAtMs,
      createdAtMs,
      summaryDelta: 0,
    });
    this.readModels.recordOwnerChange({
      space: 'garden',
      ownerKind: 'COGNITION',
      ownerObjectId: cognitionId,
      dueAtMs: createdAtMs,
      createdAtMs,
      summaryDelta: 0,
    });
    const head = this.db.get<{ effective_from_ms: number | null; expires_at_ms: number | null }>(
      `SELECT revision.effective_from_ms, revision.expires_at_ms
       FROM cg_cognitions AS cognition
       JOIN cg_revisions AS revision
         ON revision.cognitive_revision_id = cognition.current_revision_id
       WHERE cognition.cognition_id = ?`,
      cognitionId,
    );
    const dueTimes = new Set<number>();
    if (head?.effective_from_ms !== null && head?.effective_from_ms !== undefined && head.effective_from_ms > createdAtMs) dueTimes.add(head.effective_from_ms);
    if (head?.expires_at_ms !== null && head?.expires_at_ms !== undefined && head.expires_at_ms > createdAtMs) dueTimes.add(head.expires_at_ms);
    if (dueTimes.size > 0) {
      this.readModels.recordOwnerChanges(
        [...dueTimes].map((dueAtMs) => ({
          space: 'garden' as const,
          ownerKind: 'COGNITION',
          ownerObjectId: cognitionId,
          dueAtMs,
          createdAtMs,
          summaryDelta: 0,
        })),
      );
    }
  }

  private recordHiveRelationChanges(relationIds: readonly string[], createdAtMs: number): void {
    for (let offset = 0; offset < relationIds.length; offset += HIVE_RELATION_RECEIPT_BATCH_SIZE) {
      this.readModels.recordOwnerChanges(
        relationIds.slice(offset, offset + HIVE_RELATION_RECEIPT_BATCH_SIZE).map((relationId) => ({
          space: 'hive',
          ownerKind: 'RELATION',
          ownerObjectId: relationId,
          dueAtMs: createdAtMs,
          createdAtMs,
          summaryDelta: 0,
        })),
      );
    }
  }

  /** A DEFERRED-held identity converges to the commit that produced it. */
  commitExistingProposal(proposalId: string, cognitionId: string, changedAtMs: number): boolean {
    const changed = this.db.get<{ operation_id: string }>(
      `UPDATE cg_proposals SET disposition = 'COMMITTED', cognition_id = ?
       WHERE proposal_id = ? AND disposition = 'DEFERRED'
       RETURNING operation_id`,
      cognitionId,
      proposalId,
    );
    if (changed === undefined) return false;
    this.recordOperationProjectionChange(changed.operation_id, changedAtMs);
    return true;
  }

  readLexicalProjection(revisionId: string): CognitionLexicalProjection | null {
    const head = this.getRevisionHead(revisionId);
    if (head === null || !head.isCurrentHead || head.lifecycle !== 'ACTIVE' || head.deleted) return null;
    return {
      revisionId: head.revisionId,
      cognitionId: head.cognitionId,
      statement: head.statement,
      type: head.type,
      applicability: head.applicability,
      temporalValidity: head.temporalValidity,
    };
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
         WHERE cognition.lifecycle_state = 'ACTIVE' AND revision.lifecycle_state = 'ACTIVE'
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
}
