import { CognitionAssertionSchema, CognitionStateCorrupt } from '../../modules/cognition/cognition-contract.js';
import {
  AllowedInfluenceSchema,
  ApplicabilityProfileSchema,
  CognitionRelationExplanationSchema,
  CognitionRelationTypeSchema,
  CognitionTypeSchema,
  TemporalValiditySchema,
} from '../../modules/cognition/cognition-domain-contract.js';
import { JUDGMENT_STANDARD_PORTABLE_PROPOSAL_PREFIX, JudgmentStandardPayloadV1Schema } from '../../modules/cognition/judgment-standard-contract.js';
import { judgmentStandardPayloadDigest } from '../../modules/cognition/judgment-standard-digest.js';
import type {
  CognitionPortableExportReadPort,
  PortableCognitionCollectionEdgeRecord,
  PortableCognitionCollectionItemRecord,
  PortableCognitionCollectionRecord,
  PortableCognitionOriginFact,
  PortableCognitionRecord,
  PortableCognitionRelationRecord,
  PortableCognitionRevisionEvidenceRecord,
  PortableCognitionRevisionParentRecord,
  PortableCognitionRevisionRecord,
  PortableCognitionTopicMembershipRecord,
  PortableCognitionTopicRecord,
  PortableJudgmentStandardProposalRecord,
} from '../../modules/cognition/portable-export-contract.js';
import { temporalValidityFromRow } from './cognition-temporal-columns.js';
import type { SqliteDatabase } from './database.js';

const MAX_RECORD_TEXT_BYTES = 16 * 1024 * 1024;

function validNonnegative(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0;
}

function validPositive(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 1;
}

function boundedText(value: string, maximum = MAX_RECORD_TEXT_BYTES): boolean {
  const bytes = Buffer.byteLength(value, 'utf8');
  return bytes >= 1 && bytes <= maximum;
}

function rawJsonMatches(value: string, schema: { safeParse(input: unknown): { success: boolean } }): boolean {
  try {
    return schema.safeParse(JSON.parse(value)).success;
  } catch {
    return false;
  }
}

function safeUncertainty(value: number): boolean {
  return Number.isFinite(value) && value >= 0 && value <= 1;
}

function validCognitionLifecycle(value: string): value is PortableCognitionRecord['lifecycleState'] {
  return value === 'ACTIVE' || value === 'WITHDRAWN';
}

/** SQLite snapshot reader for the exact canonical Cognition export domain. */
export class SqliteCognitionPortableExportRepository implements CognitionPortableExportReadPort {
  constructor(private readonly db: SqliteDatabase) {}

  *originFacts(): Iterable<PortableCognitionOriginFact> {
    this.assertJudgmentStandardCompanions();
    for (const row of this.db.iterate<{
      relation_id: string;
      operation_id: string | null;
      admission_decision_id: string | null;
      portable_origin_id: string | null;
      origin_class: string | null;
    }>(`
      SELECT relation.relation_id, relation.created_by_operation_id AS operation_id,
             relation.admission_decision_id, relation.portable_origin_id, origin.origin_class
      FROM cg_relations relation
      LEFT JOIN se_portable_origins origin ON origin.portable_origin_id = relation.portable_origin_id
      WHERE NOT EXISTS (
        SELECT 1 FROM cg_judgment_standard_payloads payload
        WHERE payload.cognitive_revision_id IN (relation.from_revision_id, relation.to_revision_id)
      )
      ORDER BY relation.relation_id COLLATE BINARY
    `)) {
      if (!boundedText(row.relation_id, 4096)) throw new CognitionStateCorrupt();
      if (row.portable_origin_id !== null) {
        if (
          row.operation_id !== null ||
          row.admission_decision_id !== null ||
          row.origin_class !== 'COGNITION_DERIVATION' ||
          !boundedText(row.portable_origin_id, 43)
        )
          throw new CognitionStateCorrupt();
        yield {
          originKind: 'RELATION',
          primaryId: row.relation_id,
          provenance: 'PORTABLE_REEXPORT',
          previousOriginAlias: row.portable_origin_id,
        };
      } else {
        if (!boundedText(row.operation_id ?? '', 4096) || !boundedText(row.admission_decision_id ?? '', 4096)) throw new CognitionStateCorrupt();
        yield {
          originKind: 'RELATION',
          primaryId: row.relation_id,
          provenance: 'NATIVE',
          operationId: row.operation_id!,
          admissionDecisionId: row.admission_decision_id!,
        };
      }
    }
    for (const row of this.db.iterate<{
      revision_id: string;
      operation_id: string | null;
      portable_origin_id: string | null;
      origin_class: string | null;
    }>(`
      SELECT revision.cognitive_revision_id AS revision_id, revision.created_by_operation_id AS operation_id,
             revision.portable_origin_id, origin.origin_class
      FROM cg_revisions revision
      LEFT JOIN se_portable_origins origin ON origin.portable_origin_id = revision.portable_origin_id
      WHERE NOT EXISTS (
        SELECT 1
        FROM cg_judgment_standard_payloads payload
        JOIN cg_revisions standard_revision
          ON standard_revision.cognitive_revision_id = payload.cognitive_revision_id
        WHERE standard_revision.cognition_id = revision.cognition_id
      )
      ORDER BY revision.cognitive_revision_id COLLATE BINARY
    `)) {
      if (!boundedText(row.revision_id, 4096)) throw new CognitionStateCorrupt();
      if (row.portable_origin_id !== null) {
        if (row.operation_id !== null || row.origin_class !== 'COGNITION_DERIVATION' || !boundedText(row.portable_origin_id, 43))
          throw new CognitionStateCorrupt();
        yield {
          originKind: 'REVISION',
          primaryId: row.revision_id,
          provenance: 'PORTABLE_REEXPORT',
          previousOriginAlias: row.portable_origin_id,
        };
      } else {
        if (!boundedText(row.operation_id ?? '', 4096)) throw new CognitionStateCorrupt();
        yield {
          originKind: 'REVISION',
          primaryId: row.revision_id,
          provenance: 'NATIVE',
          operationId: row.operation_id!,
          admissionDecisionId: null,
        };
      }
    }
    for (const row of this.db.iterate<{
      topic_id: string;
      operation_id: string | null;
      portable_origin_id: string | null;
      origin_class: string | null;
    }>(`
      SELECT topic.topic_id, topic.suggested_by_operation_id AS operation_id,
             topic.portable_origin_id, origin.origin_class
      FROM cg_topics topic
      LEFT JOIN se_portable_origins origin ON origin.portable_origin_id = topic.portable_origin_id
      WHERE topic.suggested_by_operation_id IS NOT NULL OR topic.portable_origin_id IS NOT NULL
      ORDER BY topic.topic_id COLLATE BINARY
    `)) {
      if (!boundedText(row.topic_id, 4096)) throw new CognitionStateCorrupt();
      if (row.portable_origin_id !== null) {
        if (row.operation_id !== null || row.origin_class !== 'COGNITION_DERIVATION' || !boundedText(row.portable_origin_id, 43))
          throw new CognitionStateCorrupt();
        yield {
          originKind: 'TOPIC',
          primaryId: row.topic_id,
          provenance: 'PORTABLE_REEXPORT',
          previousOriginAlias: row.portable_origin_id,
        };
      } else {
        if (!boundedText(row.operation_id ?? '', 4096)) throw new CognitionStateCorrupt();
        yield {
          originKind: 'TOPIC',
          primaryId: row.topic_id,
          provenance: 'NATIVE',
          operationId: row.operation_id!,
          admissionDecisionId: null,
        };
      }
    }
  }

  *cognitions(): Iterable<PortableCognitionRecord> {
    this.assertJudgmentStandardCompanions();
    for (const row of this.db.iterate<{
      cognition_id: string;
      current_revision_id: string | null;
      lifecycle_state: string;
      created_at_ms: number;
      current_statement_utf8_bytes: number | null;
    }>(`
      SELECT cognition_id, current_revision_id, lifecycle_state, created_at_ms, current_statement_utf8_bytes
      FROM cg_cognitions cognition
      WHERE NOT EXISTS (
        SELECT 1
        FROM cg_judgment_standard_payloads payload
        JOIN cg_revisions revision ON revision.cognitive_revision_id = payload.cognitive_revision_id
        WHERE revision.cognition_id = cognition.cognition_id
      )
      ORDER BY json_array(cognition_id) COLLATE BINARY
    `)) {
      if (
        !boundedText(row.cognition_id, 4096) ||
        (row.current_revision_id !== null && !boundedText(row.current_revision_id, 4096)) ||
        !validCognitionLifecycle(row.lifecycle_state) ||
        !validNonnegative(row.created_at_ms) ||
        (row.current_statement_utf8_bytes !== null && !validPositive(row.current_statement_utf8_bytes)) ||
        (row.current_revision_id === null) !== (row.current_statement_utf8_bytes === null)
      )
        throw new CognitionStateCorrupt();
      yield {
        cognitionId: row.cognition_id,
        currentRevisionId: row.current_revision_id,
        lifecycleState: row.lifecycle_state,
        createdAtMs: row.created_at_ms,
        currentStatementUtf8Bytes: row.current_statement_utf8_bytes,
      };
    }
  }

  *revisions(): Iterable<PortableCognitionRevisionRecord> {
    for (const row of this.db.iterate<{
      cognitive_revision_id: string;
      cognition_id: string;
      revision_no: number;
      statement: string;
      cognition_type: string;
      applicability_json: string;
      allowed_influence_json: string;
      temporal_validity: string;
      effective_from_ms: number | null;
      expires_at_ms: number | null;
      uncertainty: number;
      assertion_status: string;
      lifecycle_state: string;
      created_at_ms: number;
    }>(`
      SELECT cognitive_revision_id, cognition_id, revision_no, statement, cognition_type,
             applicability_json, allowed_influence_json, temporal_validity, effective_from_ms,
             expires_at_ms, uncertainty, assertion_status, lifecycle_state, created_at_ms
      FROM cg_revisions revision
      WHERE NOT EXISTS (
        SELECT 1
        FROM cg_judgment_standard_payloads payload
        JOIN cg_revisions standard_revision
          ON standard_revision.cognitive_revision_id = payload.cognitive_revision_id
        WHERE standard_revision.cognition_id = revision.cognition_id
      )
      ORDER BY json_array(cognitive_revision_id) COLLATE BINARY
    `)) {
      if (
        !boundedText(row.cognitive_revision_id, 4096) ||
        !boundedText(row.cognition_id, 4096) ||
        !validPositive(row.revision_no) ||
        !boundedText(row.statement) ||
        !CognitionTypeSchema.safeParse(row.cognition_type).success ||
        !boundedText(row.applicability_json) ||
        !rawJsonMatches(row.applicability_json, ApplicabilityProfileSchema) ||
        !boundedText(row.allowed_influence_json) ||
        !rawJsonMatches(row.allowed_influence_json, {
          safeParse: (value) => {
            const parsed = Array.isArray(value) && value.length > 0 && value.every((entry) => AllowedInfluenceSchema.safeParse(entry).success);
            return { success: parsed };
          },
        }) ||
        !safeUncertainty(row.uncertainty) ||
        !CognitionAssertionSchema.safeParse(row.assertion_status).success ||
        (row.lifecycle_state !== 'ACTIVE' && row.lifecycle_state !== 'RETRACTED') ||
        !validNonnegative(row.created_at_ms)
      )
        throw new CognitionStateCorrupt();
      temporalValidityFromRow(row.temporal_validity, row.effective_from_ms, row.expires_at_ms);
      yield {
        revisionId: row.cognitive_revision_id,
        cognitionId: row.cognition_id,
        revisionNo: row.revision_no,
        statement: row.statement,
        cognitionType: row.cognition_type,
        applicabilityJsonUtf8: row.applicability_json,
        allowedInfluenceJsonUtf8: row.allowed_influence_json,
        temporalValidity: row.temporal_validity,
        effectiveFromMs: row.effective_from_ms,
        expiresAtMs: row.expires_at_ms,
        uncertainty: row.uncertainty,
        assertionStatus: row.assertion_status,
        lifecycleState: row.lifecycle_state,
        createdAtMs: row.created_at_ms,
      };
    }
  }

  *revisionParents(): Iterable<PortableCognitionRevisionParentRecord> {
    for (const row of this.db.iterate<{
      cognitive_revision_id: string;
      parent_revision_id: string;
      relation: string;
      created_at_ms: number;
    }>(`
      SELECT cognitive_revision_id, parent_revision_id, relation, created_at_ms
      FROM cg_revision_parents parent
      WHERE NOT EXISTS (
        SELECT 1 FROM cg_judgment_standard_payloads payload
        WHERE payload.cognitive_revision_id IN (parent.cognitive_revision_id, parent.parent_revision_id)
      )
      ORDER BY json_array(cognitive_revision_id, parent_revision_id, relation) COLLATE BINARY
    `)) {
      if (
        !boundedText(row.cognitive_revision_id, 4096) ||
        !boundedText(row.parent_revision_id, 4096) ||
        (row.relation !== 'REVISES' && row.relation !== 'MERGES' && row.relation !== 'RETRACTS') ||
        !validNonnegative(row.created_at_ms)
      )
        throw new CognitionStateCorrupt();
      yield {
        revisionId: row.cognitive_revision_id,
        parentRevisionId: row.parent_revision_id,
        relation: row.relation,
        createdAtMs: row.created_at_ms,
      };
    }
  }

  *revisionEvidence(): Iterable<PortableCognitionRevisionEvidenceRecord> {
    for (const row of this.db.iterate<{
      cognitive_revision_id: string;
      evidence_span_id: string;
      source_revision_id: string;
      link_role: string;
      ordinal: number;
    }>(`
      SELECT cognitive_revision_id, evidence_span_id, source_revision_id, link_role, ordinal
      FROM cg_revision_evidence evidence
      WHERE NOT EXISTS (
        SELECT 1 FROM cg_judgment_standard_payloads payload
        WHERE payload.cognitive_revision_id = evidence.cognitive_revision_id
      )
      ORDER BY json_array(cognitive_revision_id, evidence_span_id, link_role) COLLATE BINARY
    `)) {
      if (
        !boundedText(row.cognitive_revision_id, 4096) ||
        !boundedText(row.evidence_span_id, 4096) ||
        !boundedText(row.source_revision_id, 4096) ||
        (row.link_role !== 'BASIS' && row.link_role !== 'COMMENT' && row.link_role !== 'CONTEXT' && row.link_role !== 'RELATION') ||
        !validNonnegative(row.ordinal)
      )
        throw new CognitionStateCorrupt();
      yield {
        revisionId: row.cognitive_revision_id,
        evidenceSpanId: row.evidence_span_id,
        sourceRevisionId: row.source_revision_id,
        linkRole: row.link_role,
        ordinal: row.ordinal,
      };
    }
  }

  *relations(): Iterable<PortableCognitionRelationRecord> {
    for (const row of this.db.iterate<{
      relation_id: string;
      from_revision_id: string;
      to_revision_id: string;
      relation_type: string;
      explanation: string | null;
      lifecycle_state: string;
      created_at_ms: number;
    }>(`
      SELECT relation_id, from_revision_id, to_revision_id, relation_type, explanation, lifecycle_state, created_at_ms
      FROM cg_relations relation
      WHERE NOT EXISTS (
        SELECT 1 FROM cg_judgment_standard_payloads payload
        WHERE payload.cognitive_revision_id IN (relation.from_revision_id, relation.to_revision_id)
      )
      ORDER BY json_array(relation_id) COLLATE BINARY
    `)) {
      if (
        !boundedText(row.relation_id, 4096) ||
        !boundedText(row.from_revision_id, 4096) ||
        !boundedText(row.to_revision_id, 4096) ||
        !CognitionRelationTypeSchema.safeParse(row.relation_type).success ||
        !CognitionRelationExplanationSchema.safeParse(row.explanation).success ||
        (row.lifecycle_state !== 'ACTIVE' && row.lifecycle_state !== 'HISTORICAL') ||
        !validNonnegative(row.created_at_ms)
      )
        throw new CognitionStateCorrupt();
      yield {
        relationId: row.relation_id,
        fromRevisionId: row.from_revision_id,
        toRevisionId: row.to_revision_id,
        relationType: row.relation_type,
        explanation: row.explanation,
        lifecycleState: row.lifecycle_state,
        createdAtMs: row.created_at_ms,
      };
    }
  }

  *topics(): Iterable<PortableCognitionTopicRecord> {
    for (const row of this.db.iterate<{
      topic_id: string;
      display_name: string;
      state: string;
      authorized_by_user_id: string | null;
      requires_origin_alias: number;
      created_at_ms: number;
      updated_at_ms: number;
    }>(`
      SELECT topic_id, display_name, state, authorized_by_user_id,
             CASE WHEN suggested_by_operation_id IS NULL AND portable_origin_id IS NULL THEN 0 ELSE 1 END AS requires_origin_alias,
             created_at_ms, updated_at_ms
      FROM cg_topics ORDER BY json_array(topic_id) COLLATE BINARY
    `)) {
      if (
        !boundedText(row.topic_id, 4096) ||
        !boundedText(row.display_name, 512) ||
        (row.state !== 'SUGGESTED' && row.state !== 'CONFIRMED' && row.state !== 'CORRECTED') ||
        (row.authorized_by_user_id !== null && !boundedText(row.authorized_by_user_id, 4096)) ||
        (row.requires_origin_alias !== 0 && row.requires_origin_alias !== 1) ||
        !validNonnegative(row.created_at_ms) ||
        !validNonnegative(row.updated_at_ms)
      )
        throw new CognitionStateCorrupt();
      yield {
        topicId: row.topic_id,
        displayName: row.display_name,
        state: row.state,
        requiresOriginAlias: row.requires_origin_alias === 1,
        authorizedByUserId: row.authorized_by_user_id,
        createdAtMs: row.created_at_ms,
        updatedAtMs: row.updated_at_ms,
      };
    }
  }

  *topicMemberships(): Iterable<PortableCognitionTopicMembershipRecord> {
    for (const row of this.db.iterate<{
      membership_seq: number;
      topic_id: string;
      cognition_id: string;
      created_at_ms: number;
    }>(`
      SELECT membership_seq, topic_id, cognition_id, created_at_ms
      FROM cg_topic_memberships membership
      WHERE NOT EXISTS (
        SELECT 1
        FROM cg_judgment_standard_payloads payload
        JOIN cg_revisions revision ON revision.cognitive_revision_id = payload.cognitive_revision_id
        WHERE revision.cognition_id = membership.cognition_id
      )
      ORDER BY json_array(membership_seq) COLLATE BINARY
    `)) {
      if (
        !validPositive(row.membership_seq) ||
        !boundedText(row.topic_id, 4096) ||
        !boundedText(row.cognition_id, 4096) ||
        !validNonnegative(row.created_at_ms)
      )
        throw new CognitionStateCorrupt();
      yield {
        membershipSeq: row.membership_seq,
        topicId: row.topic_id,
        cognitionId: row.cognition_id,
        createdAtMs: row.created_at_ms,
      };
    }
  }

  *collections(): Iterable<PortableCognitionCollectionRecord> {
    for (const row of this.db.iterate<{
      collection_id: string;
      display_name: string;
      authorized_by_user_id: string;
      created_at_ms: number;
      updated_at_ms: number;
    }>(`
      SELECT collection_id, display_name, authorized_by_user_id, created_at_ms, updated_at_ms
      FROM cg_collections ORDER BY json_array(collection_id) COLLATE BINARY
    `)) {
      if (
        !boundedText(row.collection_id, 4096) ||
        !boundedText(row.display_name, 512) ||
        !boundedText(row.authorized_by_user_id, 4096) ||
        !validNonnegative(row.created_at_ms) ||
        !validNonnegative(row.updated_at_ms)
      )
        throw new CognitionStateCorrupt();
      yield {
        collectionId: row.collection_id,
        displayName: row.display_name,
        authorizedByUserId: row.authorized_by_user_id,
        createdAtMs: row.created_at_ms,
        updatedAtMs: row.updated_at_ms,
      };
    }
  }

  *collectionItems(): Iterable<PortableCognitionCollectionItemRecord> {
    for (const row of this.db.iterate<{
      item_seq: number;
      collection_id: string;
      cognition_id: string;
      created_at_ms: number;
    }>(`
      SELECT item_seq, collection_id, cognition_id, created_at_ms
      FROM cg_collection_items item
      WHERE NOT EXISTS (
        SELECT 1
        FROM cg_judgment_standard_payloads payload
        JOIN cg_revisions revision ON revision.cognitive_revision_id = payload.cognitive_revision_id
        WHERE revision.cognition_id = item.cognition_id
      )
      ORDER BY json_array(item_seq) COLLATE BINARY
    `)) {
      if (!validPositive(row.item_seq) || !boundedText(row.collection_id, 4096) || !boundedText(row.cognition_id, 4096) || !validNonnegative(row.created_at_ms))
        throw new CognitionStateCorrupt();
      yield {
        itemSeq: row.item_seq,
        collectionId: row.collection_id,
        cognitionId: row.cognition_id,
        createdAtMs: row.created_at_ms,
      };
    }
  }

  *collectionEdges(): Iterable<PortableCognitionCollectionEdgeRecord> {
    for (const row of this.db.iterate<{
      parent_collection_id: string;
      child_collection_id: string;
      created_at_ms: number;
    }>(`
      SELECT parent_collection_id, child_collection_id, created_at_ms
      FROM cg_collection_edges
      ORDER BY json_array(parent_collection_id, child_collection_id) COLLATE BINARY
    `)) {
      if (
        !boundedText(row.parent_collection_id, 4096) ||
        !boundedText(row.child_collection_id, 4096) ||
        row.parent_collection_id === row.child_collection_id ||
        !validNonnegative(row.created_at_ms)
      )
        throw new CognitionStateCorrupt();
      yield {
        parentCollectionId: row.parent_collection_id,
        childCollectionId: row.child_collection_id,
        createdAtMs: row.created_at_ms,
      };
    }
  }

  *judgmentStandardProposals(): Iterable<PortableJudgmentStandardProposalRecord> {
    this.assertJudgmentStandardCompanions();
    for (const row of this.db.iterate<{
      portable_standard_id: string;
      imported: number;
      statement: string;
      payload_json: string;
      canonical_digest: string;
      temporal_validity: string;
      effective_from_ms: number | null;
      expires_at_ms: number | null;
      norm_source_revision_id: string;
      norm_evidence_span_id: string;
      created_at_ms: number;
    }>(`
      SELECT cognition.cognition_id AS portable_standard_id, 0 AS imported,
             revision.statement, payload.payload_json, payload.canonical_digest,
             revision.temporal_validity, revision.effective_from_ms, revision.expires_at_ms,
             payload.norm_source_revision_id, payload.norm_evidence_span_id, revision.created_at_ms,
             json_array(cognition.cognition_id) AS sort_key
      FROM cg_cognitions cognition
      JOIN cg_revisions revision ON revision.cognitive_revision_id = cognition.current_revision_id
      JOIN cg_judgment_standard_payloads payload
        ON payload.cognitive_revision_id = revision.cognitive_revision_id
      WHERE cognition.lifecycle_state = 'ACTIVE' AND revision.lifecycle_state = 'ACTIVE'
      UNION ALL
      SELECT proposal.proposal_identity AS portable_standard_id, 1 AS imported,
             proposal.canonical_statement AS statement,
             payload.payload_json, payload.canonical_digest,
             proposal.temporal_validity, proposal.effective_from_ms, proposal.expires_at_ms,
             trigger.source_revision_id AS norm_source_revision_id,
             json_extract(trigger.target_span_refs_json, '$[0].evidenceSpanId') AS norm_evidence_span_id,
             proposal.created_at_ms, json_array(proposal.proposal_identity) AS sort_key
      FROM cg_proposals proposal
      JOIN cg_judgment_standard_proposal_payloads payload ON payload.proposal_id = proposal.proposal_id
      JOIN cg_operations operation ON operation.operation_id = proposal.operation_id
      JOIN cg_triggers trigger ON trigger.trigger_id = operation.trigger_id
      WHERE proposal.disposition = 'DEFERRED'
      ORDER BY sort_key COLLATE BINARY
    `)) {
      const portableStandardId =
        row.imported === 0
          ? row.portable_standard_id
          : row.imported === 1 && row.portable_standard_id.startsWith(JUDGMENT_STANDARD_PORTABLE_PROPOSAL_PREFIX)
            ? row.portable_standard_id.slice(JUDGMENT_STANDARD_PORTABLE_PROPOSAL_PREFIX.length)
            : null;
      let rawPayload: unknown;
      try {
        rawPayload = JSON.parse(row.payload_json);
      } catch {
        throw new CognitionStateCorrupt();
      }
      const payload = JudgmentStandardPayloadV1Schema.safeParse(rawPayload);
      const temporalValidity = TemporalValiditySchema.safeParse(temporalValidityFromRow(row.temporal_validity, row.effective_from_ms, row.expires_at_ms));
      if (
        portableStandardId === null ||
        !boundedText(portableStandardId, 512) ||
        !boundedText(row.statement) ||
        !payload.success ||
        judgmentStandardPayloadDigest(payload.data) !== row.canonical_digest ||
        !temporalValidity.success ||
        !boundedText(row.norm_source_revision_id, 4096) ||
        !boundedText(row.norm_evidence_span_id, 4096) ||
        !validNonnegative(row.created_at_ms)
      ) {
        throw new CognitionStateCorrupt();
      }
      yield {
        portableStandardId,
        canonicalStatement: row.statement,
        payload: payload.data,
        payloadDigest: row.canonical_digest,
        temporalValidity: temporalValidity.data,
        sourceRevisionId: row.norm_source_revision_id,
        evidenceSpanId: row.norm_evidence_span_id,
        createdAtMs: row.created_at_ms,
      };
    }
  }

  private assertJudgmentStandardCompanions(): void {
    if (
      this.db.get(`SELECT 1
        FROM cg_admission_decisions AS decision
        LEFT JOIN cg_judgment_standard_payloads AS payload
          ON payload.cognitive_revision_id = decision.result_revision_id
        WHERE decision.reason_code = 'DIRECT_USER_NORM'
          AND decision.result_revision_id IS NOT NULL
          AND payload.cognitive_revision_id IS NULL
        LIMIT 1`) !== undefined
    ) {
      throw new CognitionStateCorrupt();
    }
    if (
      this.db.get(
        `SELECT 1
         FROM cg_proposals AS proposal
         LEFT JOIN cg_judgment_standard_proposal_payloads AS payload
           ON payload.proposal_id = proposal.proposal_id
         WHERE instr(proposal.proposal_identity, ?) = 1
           AND proposal.disposition = 'DEFERRED'
           AND payload.proposal_id IS NULL
         LIMIT 1`,
        JUDGMENT_STANDARD_PORTABLE_PROPOSAL_PREFIX,
      ) !== undefined
    ) {
      throw new CognitionStateCorrupt();
    }
  }
}
