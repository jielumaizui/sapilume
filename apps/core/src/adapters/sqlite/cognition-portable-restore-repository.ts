import { createHash } from 'node:crypto';
import type { PortableOwnerRestoreRecord, PortableOwnerRestoreWritePort } from '../../composition/portable-owner-records.js';
import { canonicalJudgmentStandardPayloadV1, JUDGMENT_STANDARD_PORTABLE_PROPOSAL_PREFIX } from '../../modules/cognition/judgment-standard-contract.js';
import { judgmentStandardPayloadDigest } from '../../modules/cognition/judgment-standard-digest.js';
import { TemporalValiditySchema } from '../../modules/cognition/cognition-domain-contract.js';
import { temporalColumns } from './cognition-temporal-columns.js';
import type { SqliteDatabase } from './database.js';

const CONTEXT_RECORD_TYPES = new Set(['REVISION', 'RELATION', 'TOPIC', 'TOPIC_MEMBERSHIP', 'COLLECTION', 'COLLECTION_ITEM', 'COLLECTION_EDGE']);

export class SqliteCognitionPortableRestoreRepository implements PortableOwnerRestoreWritePort {
  readonly ownerId = 'cognition' as const;
  private recordCount = 0;
  private contextRecordCount = 0;

  constructor(private readonly database: SqliteDatabase) {}

  writeRecord(record: PortableOwnerRestoreRecord): void {
    const body = record.body;
    this.recordCount += 1;
    if (CONTEXT_RECORD_TYPES.has(record.recordType)) this.contextRecordCount += 1;
    if (
      !Number.isSafeInteger(this.recordCount) ||
      !Number.isSafeInteger(this.contextRecordCount) ||
      this.recordCount > 500_000 ||
      this.contextRecordCount > 500_000
    ) {
      throw new Error('PORTABLE_COGNITION_WATERMARK_OVERFLOW');
    }
    switch (record.recordType) {
      case 'COGNITION':
        this.database.run(
          `
          INSERT INTO cg_cognitions (
            cognition_id, current_revision_id, lifecycle_state, created_at_ms, current_statement_utf8_bytes
          ) VALUES (?, ?, ?, ?, ?)
        `,
          body.cognitionId as string,
          body.currentRevisionId as string | null,
          body.lifecycleState as string,
          body.createdAtMs as number,
          body.currentStatementUtf8Bytes as number | null,
        );
        return;
      case 'JUDGMENT_STANDARD_PROPOSAL': {
        const payload = canonicalJudgmentStandardPayloadV1(body.payload);
        const payloadDigest = judgmentStandardPayloadDigest(payload);
        if (payloadDigest !== body.payloadDigest) throw new Error('PORTABLE_JUDGMENT_STANDARD_PAYLOAD_INVALID');
        const temporal = temporalColumns(TemporalValiditySchema.parse(body.temporalValidity));
        const portableStandardId = body.portableStandardId as string;
        const proposalId = createHash('sha256').update(`p5-portable-proposal\0${portableStandardId}`, 'utf8').digest('hex');
        const proposalIdentity = `${JUDGMENT_STANDARD_PORTABLE_PROPOSAL_PREFIX}${portableStandardId}`;
        const triggerId = `p5-portable-trigger-${proposalId}`;
        const operationId = `p5-portable-operation-${proposalId}`;
        const version2 = body.recordVersion === 2;
        const basisRefs = version2
          ? (body.basisRefs as readonly { readonly sourceRevisionId: string; readonly evidenceSpanId: string }[])
          : [{ sourceRevisionId: body.sourceRevisionId as string, evidenceSpanId: body.evidenceSpanId as string }];
        const authorEvidenceSpanId = version2 ? (body.authorEvidenceSpanId as string | null) : null;
        const applicabilityEvidenceSpanIds = version2 ? (body.applicabilityEvidenceSpanIds as readonly string[]) : [];
        const createdAtMs = body.createdAtMs as number;
        const targetSpanRefs = basisRefs.map((ref) => {
          const source = this.database.get<{ source_id: string; deletion_generation_observed: number }>(
            `SELECT revision.source_id, revision.deletion_generation_observed
             FROM se_source_revisions AS revision
             JOIN se_evidence AS evidence ON evidence.source_revision_id = revision.source_revision_id
             JOIN se_evidence_spans AS span ON span.evidence_id = evidence.evidence_id
             WHERE revision.source_revision_id = ? AND span.evidence_span_id = ?`,
            ref.sourceRevisionId,
            ref.evidenceSpanId,
          );
          if (source === undefined) throw new Error('PORTABLE_JUDGMENT_STANDARD_SOURCE_MISSING');
          return { ...ref, sourceId: source.source_id, deletionGenerationObserved: source.deletion_generation_observed };
        });
        const firstRef = targetSpanRefs[0];
        if (firstRef === undefined) throw new Error('PORTABLE_JUDGMENT_STANDARD_SOURCE_MISSING');
        this.database.run(
          `INSERT INTO cg_triggers (
             trigger_id, kind, source_id, source_revision_id, request_id_fingerprint,
             target_span_refs_json, context_span_refs_json, observed_deletion_generation,
             processor_version, priority, created_at_ms
           ) VALUES (?, 'USER_REVISION', ?, ?, ?, ?, '[]', ?, ?, 0, ?)`,
          triggerId,
          firstRef.sourceId,
          firstRef.sourceRevisionId,
          proposalId,
          JSON.stringify(targetSpanRefs.map(({ sourceRevisionId, evidenceSpanId, sourceId }) => ({ sourceRevisionId, evidenceSpanId, sourceId }))),
          firstRef.deletionGenerationObserved,
          version2 ? 'p5-portable-judgment-standard-v2' : 'p5-portable-judgment-standard-v1',
          createdAtMs,
        );
        this.database.run(
          `INSERT INTO cg_operations (
             operation_id, trigger_id, state, input_digest, permission_snapshot_json,
             priority, interpretation_rounds, retry_count, due_at_ms, waiting_deadline_ms,
             last_error_code, claim_token, claimed_at_ms, lease_until_ms, result_revision_id,
             failure_code, created_at_ms, updated_at_ms, terminal_at_ms
           ) VALUES (?, ?, 'completed', ?, NULL, 0, 0, 0, NULL, NULL, NULL, NULL, NULL, NULL,
                     NULL, NULL, ?, ?, ?)`,
          operationId,
          triggerId,
          `sha256:${proposalId}`,
          createdAtMs,
          createdAtMs,
          createdAtMs,
        );
        this.database.run(
          `INSERT INTO cg_proposals (
             proposal_id, proposal_identity, operation_id, canonical_statement, statement_digest,
             cognition_type, applicability_json, allowed_influence_json, temporal_validity,
             effective_from_ms, expires_at_ms, uncertainty, assertion_status, disposition,
             cognition_id, terminal_admission_decision_id, created_at_ms
           ) VALUES (?, ?, ?, ?, ?, 'UserDecision', ?, '["RETRIEVAL","REASONING","PLANNING"]',
                     ?, ?, ?, 1, 'SOURCE_ASSERTED_UNVERIFIED', 'DEFERRED', NULL, NULL, ?)`,
          proposalId,
          proposalIdentity,
          operationId,
          body.canonicalStatement as string,
          createHash('sha256')
            .update(body.canonicalStatement as string, 'utf8')
            .digest('hex'),
          JSON.stringify(payload.applicability),
          temporal.kind,
          temporal.effectiveFromMs,
          temporal.expiresAtMs,
          createdAtMs,
        );
        this.database.run(
          `INSERT INTO cg_judgment_standard_proposal_payloads (
             proposal_id, semantic_form, payload_version, payload_json, canonical_digest,
             author_evidence_span_id, applicability_evidence_span_refs_json,
             decision_episode_count, provenance_group_count, group_projection_generation,
             source_cut_digest, created_at_ms
           ) VALUES (?, 'JUDGMENT_STANDARD_V1', 1, ?, ?, ?, ?, 0, 0, 1, NULL, ?)`,
          proposalId,
          JSON.stringify(payload),
          payloadDigest,
          authorEvidenceSpanId,
          JSON.stringify(applicabilityEvidenceSpanIds),
          createdAtMs,
        );
        return;
      }
      case 'REVISION': {
        const encoded = Buffer.from(body.uncertaintyF64Be as string, 'base64url');
        const uncertainty = encoded.readDoubleBE(0);
        encoded.fill(0);
        this.database.run(
          `
          INSERT INTO cg_revisions (
            cognitive_revision_id, cognition_id, revision_no, statement, cognition_type,
            applicability_json, allowed_influence_json, temporal_validity, effective_from_ms,
            expires_at_ms, uncertainty, assertion_status, created_by_operation_id,
            portable_origin_id, lifecycle_state, created_at_ms
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?)
        `,
          body.revisionId as string,
          body.cognitionId as string,
          body.revisionNo as number,
          body.statement as string,
          body.cognitionType as string,
          body.applicabilityJsonUtf8 as string,
          body.allowedInfluenceJsonUtf8 as string,
          body.temporalValidity as string,
          body.effectiveFromMs as number | null,
          body.expiresAtMs as number | null,
          uncertainty,
          body.assertionStatus as string,
          body.originAlias as string,
          body.lifecycleState as string,
          body.createdAtMs as number,
        );
        return;
      }
      case 'REVISION_PARENT':
        this.database.run(
          `
          INSERT INTO cg_revision_parents (
            cognitive_revision_id, parent_revision_id, relation, created_at_ms
          ) VALUES (?, ?, ?, ?)
        `,
          body.revisionId as string,
          body.parentRevisionId as string,
          body.relation as string,
          body.createdAtMs as number,
        );
        return;
      case 'REVISION_EVIDENCE':
        this.database.run(
          `
          INSERT INTO cg_revision_evidence (
            cognitive_revision_id, evidence_span_id, source_revision_id, link_role, ordinal
          ) VALUES (?, ?, ?, ?, ?)
        `,
          body.revisionId as string,
          body.evidenceSpanId as string,
          body.sourceRevisionId as string,
          body.linkRole as string,
          body.ordinal as number,
        );
        return;
      case 'RELATION':
        this.database.run(
          `
          INSERT INTO cg_relations (
            relation_id, from_revision_id, to_revision_id, relation_type,
            admission_decision_id, created_by_operation_id, portable_origin_id,
            explanation, lifecycle_state, created_at_ms
          ) VALUES (?, ?, ?, ?, NULL, NULL, ?, ?, ?, ?)
        `,
          body.relationId as string,
          body.fromRevisionId as string,
          body.toRevisionId as string,
          body.relationType as string,
          body.originAlias as string,
          body.explanation as string | null,
          body.lifecycleState as string,
          body.createdAtMs as number,
        );
        return;
      case 'TOPIC':
        this.database.run(
          `
          INSERT INTO cg_topics (
            topic_id, display_name, state, suggested_by_operation_id,
            portable_origin_id, authorized_by_user_id, created_at_ms, updated_at_ms
          ) VALUES (?, ?, ?, NULL, ?, ?, ?, ?)
        `,
          body.topicId as string,
          body.displayName as string,
          body.state as string,
          body.originAlias as string | null,
          body.authorizedByUserId as string | null,
          body.createdAtMs as number,
          body.updatedAtMs as number,
        );
        return;
      case 'TOPIC_MEMBERSHIP':
        this.database.run(
          `
          INSERT INTO cg_topic_memberships (membership_seq, topic_id, cognition_id, created_at_ms)
          VALUES (?, ?, ?, ?)
        `,
          body.membershipSeq as number,
          body.topicId as string,
          body.cognitionId as string,
          body.createdAtMs as number,
        );
        return;
      case 'COLLECTION':
        this.database.run(
          `
          INSERT INTO cg_collections (
            collection_id, display_name, authorized_by_user_id, created_at_ms, updated_at_ms
          ) VALUES (?, ?, ?, ?, ?)
        `,
          body.collectionId as string,
          body.displayName as string,
          body.authorizedByUserId as string,
          body.createdAtMs as number,
          body.updatedAtMs as number,
        );
        return;
      case 'COLLECTION_ITEM':
        this.database.run(
          `
          INSERT INTO cg_collection_items (item_seq, collection_id, cognition_id, created_at_ms)
          VALUES (?, ?, ?, ?)
        `,
          body.itemSeq as number,
          body.collectionId as string,
          body.cognitionId as string,
          body.createdAtMs as number,
        );
        return;
      case 'COLLECTION_EDGE':
        this.database.run(
          `
          INSERT INTO cg_collection_edges (parent_collection_id, child_collection_id, created_at_ms)
          VALUES (?, ?, ?)
        `,
          body.parentCollectionId as string,
          body.childCollectionId as string,
          body.createdAtMs as number,
        );
        return;
      default:
        throw new Error('PORTABLE_COGNITION_RECORD_UNSUPPORTED');
    }
  }

  finalize(): void {
    const activeHeads = this.database.get<{ count: number }>(`
      SELECT COUNT(*) AS count FROM cg_cognitions
      WHERE lifecycle_state = 'ACTIVE' AND current_revision_id IS NOT NULL
    `)?.count;
    if (activeHeads === undefined || !Number.isSafeInteger(activeHeads) || activeHeads < 0 || activeHeads > 500_000) {
      throw new Error('PORTABLE_COGNITION_ACTIVE_HEAD_COUNT_INVALID');
    }
    this.database.run(
      `
      UPDATE cg_owner_state
      SET watermark = ?, context_watermark = ?, active_head_count = ?, readiness_scan_json = NULL
      WHERE owner_id = 1
    `,
      this.recordCount,
      this.contextRecordCount,
      activeHeads,
    );
  }
}
