import { CognitionStateCorrupt } from '../../modules/cognition/cognition-contract.js';
import type {
  CognitionExportRevision,
  CognitionExportRevisionPage,
  CognitionRevisionEvidenceRef,
} from '../../modules/cognition/cognition-persistence-contract.js';
import type { SqliteDatabase } from './database.js';
import {
  decodeCognitionRevisionHead,
  type CognitionRevisionHeadRow,
} from './cognition-row-codec.js';

export const EXPORT_ENUMERATION_MAX_PAGE = 500;

const EXPORT_HEAD_SELECT = `SELECT revision.cognitive_revision_id, revision.cognition_id,
       revision.revision_no, revision.statement, revision.cognition_type,
       revision.applicability_json, revision.allowed_influence_json,
       revision.temporal_validity, revision.effective_from_ms, revision.expires_at_ms,
       revision.uncertainty, revision.assertion_status, revision.created_by_operation_id,
       revision.created_at_ms, cognition.lifecycle_state, cognition.current_revision_id
  FROM cg_cognitions AS cognition
  JOIN cg_revisions AS revision
    ON revision.cognitive_revision_id = cognition.current_revision_id`;

/** Set-based Cognition owner leaf for the human-readable export enumeration. */
export class CognitionExportRepository {
  constructor(private readonly db: SqliteDatabase) {}

  enumerateExportableRevisions(input: {
    readonly afterRevisionId: string | null;
    readonly limit: number;
  }): CognitionExportRevisionPage {
    if (
      !Number.isSafeInteger(input.limit) ||
      input.limit < 1 ||
      input.limit > EXPORT_ENUMERATION_MAX_PAGE
    ) throw new CognitionStateCorrupt();
    const heads = this.db.all<CognitionRevisionHeadRow>(
      `${EXPORT_HEAD_SELECT}
       WHERE cognition.lifecycle_state = 'ACTIVE' AND revision.lifecycle_state = 'ACTIVE'
         AND revision.cognitive_revision_id > ?
       ORDER BY revision.cognitive_revision_id
       LIMIT ?`,
      input.afterRevisionId ?? '',
      input.limit,
    );
    const refsByRevision = new Map<string, CognitionRevisionEvidenceRef[]>();
    if (heads.length > 0) {
      const placeholders = heads.map(() => '?').join(', ');
      for (const row of this.db.iterate<{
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
        ...heads.map((row) => row.cognitive_revision_id),
      )) {
        if (!['BASIS', 'COMMENT', 'CONTEXT', 'RELATION'].includes(row.link_role)) {
          throw new CognitionStateCorrupt();
        }
        const refs = refsByRevision.get(row.cognitive_revision_id) ?? [];
        refs.push({
          evidenceSpanId: row.evidence_span_id,
          sourceRevisionId: row.source_revision_id,
          linkRole: row.link_role as CognitionRevisionEvidenceRef['linkRole'],
          ordinal: row.ordinal,
        });
        refsByRevision.set(row.cognitive_revision_id, refs);
      }
    }
    const revisions: CognitionExportRevision[] = heads.map((row) => {
      const head = decodeCognitionRevisionHead(row);
      if (!head.isCurrentHead || head.lifecycle !== 'ACTIVE') throw new CognitionStateCorrupt();
      return {
        revisionId: head.revisionId,
        cognitionId: head.cognitionId,
        revisionNo: head.revisionNo,
        statement: head.statement,
        type: head.type,
        applicability: head.applicability,
        allowedInfluence: head.allowedInfluence,
        temporalValidity: head.temporalValidity,
        uncertainty: head.uncertainty,
        assertion: head.assertion,
        revisionCreatedAtMs: head.revisionCreatedAtMs,
        provenanceRefs: refsByRevision.get(head.revisionId) ?? [],
      };
    });
    return {
      revisions,
      nextAfterRevisionId:
        revisions.length === input.limit ? revisions.at(-1)!.revisionId : null,
    };
  }
}
