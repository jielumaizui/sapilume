import type { PortableOwnerRestoreRecord, PortableOwnerRestoreWritePort } from '../../composition/portable-owner-records.js';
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
      SET watermark = ?, context_watermark = ?, active_head_count = ?
      WHERE owner_id = 1
    `,
      this.recordCount,
      this.contextRecordCount,
      activeHeads,
    );
  }
}
