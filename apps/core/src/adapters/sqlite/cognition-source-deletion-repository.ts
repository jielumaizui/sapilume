import { createHash, randomUUID } from 'node:crypto';
import { CognitionStateCorrupt } from '../../modules/cognition/cognition-contract.js';
import { CognitionTypeSchema } from '../../modules/cognition/cognition-domain-contract.js';
import type {
  CognitionHeadIdentity,
  ExclusiveSourceCognition,
  ExclusiveSourceCognitionCandidates,
  ExclusiveSourceCognitionSnapshot,
} from '../../modules/cognition/cognition-persistence-contract.js';
import type { ReadModelStore } from '../../support/read-models/read-model-store.js';
import type { SqliteDatabase } from './database.js';

interface ExclusiveRow {
  cognition_id: string;
  current_revision_id: string;
  statement: string;
  cognition_type: string;
  basis_count: number;
}

interface SourceDeletionImpactRow {
  degrade_count: number;
}

interface CognitionHeadStateRow {
  watermark: number;
  active_head_count: number;
}

interface CognitionHeadRow {
  cognition_id: string;
  current_revision_id: string;
}

const RETRACTION_BATCH_SIZE = 1_000;

function utf8Excerpt(statement: string): string {
  const bytes = Buffer.from(statement, 'utf8');
  if (bytes.byteLength <= 512) return statement;
  let end = 512;
  while (end > 0 && (bytes[end]! & 0xc0) === 0x80) end -= 1;
  return bytes.subarray(0, end).toString('utf8');
}

export const EXCLUSIVE_SOURCE_CTE = `WITH target_revision(source_revision_id) AS MATERIALIZED (
  SELECT CAST(value AS TEXT) FROM json_each(?)
), exclusive AS (
  SELECT cognition.cognition_id, cognition.current_revision_id,
         COUNT(*) AS basis_count
  FROM target_revision
  JOIN cg_revision_evidence AS target_basis
    ON target_basis.source_revision_id = target_revision.source_revision_id
   AND target_basis.link_role = 'BASIS'
  JOIN cg_cognitions AS cognition
    ON cognition.current_revision_id = target_basis.cognitive_revision_id
   AND cognition.lifecycle_state = 'ACTIVE'
  WHERE NOT EXISTS (
      SELECT 1 FROM cg_revision_evidence AS other_basis
      WHERE other_basis.cognitive_revision_id = cognition.current_revision_id
        AND other_basis.link_role = 'BASIS'
        AND other_basis.source_revision_id NOT IN (
          SELECT source_revision_id FROM target_revision
        )
    )
  GROUP BY cognition.cognition_id, cognition.current_revision_id
)`;

/** Set-based Cognition owner leaf for Source cascade preview and confirmation. */
export class CognitionSourceDeletionRepository {
  // Rebuildable process-local cache. cg_owner_state remains the sole version
  // authority, and every cache miss hashes the exact sorted owner set.
  private cachedHeadIdentity: CognitionHeadIdentity | null = null;

  constructor(
    private readonly db: SqliteDatabase,
    private readonly readModels: ReadModelStore,
  ) {}

  private cognitionHeadState(): CognitionHeadStateRow {
    const state = this.db.get<CognitionHeadStateRow>(
      `SELECT watermark, active_head_count
       FROM cg_owner_state WHERE owner_id = 1`,
    );
    if (
      state === undefined || !Number.isSafeInteger(state.watermark) || state.watermark < 0 ||
      !Number.isSafeInteger(state.active_head_count) || state.active_head_count < 0
    ) throw new CognitionStateCorrupt();
    return state;
  }

  cognitionHeadIdentity(): CognitionHeadIdentity {
    const state = this.cognitionHeadState();
    const cached = this.cachedHeadIdentity;
    if (
      cached !== null && cached.watermark === state.watermark &&
      cached.activeHeadCount === state.active_head_count
    ) return cached;
    const hash = createHash('sha256');
    const length = Buffer.allocUnsafe(4);
    let activeHeadCount = 0;
    for (const row of this.db.iterate<CognitionHeadRow>(
      `SELECT cognition_id, current_revision_id FROM cg_cognitions
       WHERE lifecycle_state = 'ACTIVE' AND current_revision_id IS NOT NULL
       ORDER BY cognition_id, current_revision_id`,
    )) {
      if (row.cognition_id.length === 0 || row.current_revision_id.length === 0) {
        throw new CognitionStateCorrupt();
      }
      for (const value of [row.cognition_id, row.current_revision_id]) {
        length.writeUInt32BE(Buffer.byteLength(value, 'utf8'));
        hash.update(length).update(value, 'utf8');
      }
      activeHeadCount += 1;
    }
    const confirmed = this.cognitionHeadState();
    if (
      confirmed.watermark !== state.watermark ||
      confirmed.active_head_count !== state.active_head_count ||
      activeHeadCount !== state.active_head_count
    ) throw new CognitionStateCorrupt();
    const identity: CognitionHeadIdentity = {
      watermark: state.watermark,
      currentHeadDigest: hash.digest('hex'),
      activeHeadCount,
    };
    this.cachedHeadIdentity = identity;
    return identity;
  }

  countExclusiveSourceDeletionCandidates(
    sourceRevisionIds: readonly string[],
  ): ExclusiveSourceCognitionCandidates {
    const watermark = this.cognitionHeadState().watermark;
    if (sourceRevisionIds.length === 0) return { watermark, count: 0, overflow: false };
    const targetRevisionIds = JSON.stringify(sourceRevisionIds);
    const candidateCount = this.db.get<{ count: number }>(
      `${EXCLUSIVE_SOURCE_CTE}
       SELECT COUNT(*) AS count FROM (
         SELECT cognition_id FROM exclusive LIMIT 50001
       )`,
      targetRevisionIds,
    )?.count;
    if (candidateCount === undefined) throw new CognitionStateCorrupt();
    return {
      watermark,
      count: Math.min(candidateCount, 50_000),
      overflow: candidateCount > 50_000,
    };
  }

  materializeExclusiveSourceDeletionSnapshot(input: {
    readonly sourceRevisionIds: readonly string[];
    readonly expectedWatermark: number;
    readonly expectedCount: number;
  }): ExclusiveSourceCognitionSnapshot | null {
    if (
      !Number.isSafeInteger(input.expectedCount) || input.expectedCount < 0 || input.expectedCount > 50_000 ||
      this.cognitionHeadState().watermark !== input.expectedWatermark
    ) return null;
    if (input.sourceRevisionIds.length === 0) {
      if (input.expectedCount !== 0) return null;
    }
    const targetRevisionIds = JSON.stringify(input.sourceRevisionIds);
    const rows = this.db.iterate<ExclusiveRow>(
      `${EXCLUSIVE_SOURCE_CTE}
       SELECT exclusive.cognition_id, exclusive.current_revision_id,
              revision.statement, revision.cognition_type, exclusive.basis_count
       FROM exclusive
       JOIN cg_revisions AS revision
         ON revision.cognitive_revision_id = exclusive.current_revision_id
       ORDER BY exclusive.cognition_id
       LIMIT 50001`,
      targetRevisionIds,
    );
    const items: ExclusiveSourceCognition[] = [];
    for (const row of rows) {
      const type = CognitionTypeSchema.safeParse(row.cognition_type);
      if (
        row.cognition_id.length === 0 || row.current_revision_id.length === 0 ||
        row.statement.length === 0 || !type.success ||
        !Number.isSafeInteger(row.basis_count) || row.basis_count < 1
      ) throw new CognitionStateCorrupt();
      items.push({
        cognitionId: row.cognition_id,
        currentRevisionId: row.current_revision_id,
        cognitionType: type.data,
        statementExcerpt: utf8Excerpt(row.statement),
        basisCount: row.basis_count,
      });
    }
    const headIdentity = this.cognitionHeadIdentity();
    if (items.length !== input.expectedCount || headIdentity.watermark !== input.expectedWatermark) {
      return null;
    }
    const impact = this.db.get<SourceDeletionImpactRow>(
      `WITH target_revision(source_revision_id) AS MATERIALIZED (
         SELECT CAST(value AS TEXT) FROM json_each(?)
       ), degraded AS (
         SELECT cognition.cognition_id
         FROM target_revision
         JOIN cg_revision_evidence AS target_basis
           ON target_basis.source_revision_id = target_revision.source_revision_id
          AND target_basis.link_role = 'BASIS'
         JOIN cg_cognitions AS cognition
           ON cognition.current_revision_id = target_basis.cognitive_revision_id
          AND cognition.lifecycle_state = 'ACTIVE'
         WHERE EXISTS (
           SELECT 1 FROM cg_revision_evidence AS other_basis
           WHERE other_basis.cognitive_revision_id = cognition.current_revision_id
             AND other_basis.link_role = 'BASIS'
             AND other_basis.source_revision_id NOT IN (
               SELECT source_revision_id FROM target_revision
             )
         )
         GROUP BY cognition.cognition_id
       )
       SELECT COUNT(*) AS degrade_count FROM degraded`,
      targetRevisionIds,
    );
    if (impact === undefined) throw new CognitionStateCorrupt();
    const keepCount = headIdentity.activeHeadCount - items.length - impact.degrade_count;
    if (
      keepCount < 0 ||
      headIdentity.watermark !== input.expectedWatermark
    ) return null;
    return {
      watermark: input.expectedWatermark,
      overflow: false,
      currentHeadDigest: headIdentity.currentHeadDigest,
      deleteCount: items.length,
      degradeCount: impact.degrade_count,
      keepCount,
      items,
    };
  }

  retractExclusiveSourceCognitions(input: {
    readonly operationId: string;
    readonly items: readonly ExclusiveSourceCognition[];
    readonly createdAtMs: number;
  }): void {
    if (input.items.length === 0) return;
    this.db.transaction(() => {
      for (let offset = 0; offset < input.items.length; offset += RETRACTION_BATCH_SIZE) {
        const rows = input.items
          .slice(offset, offset + RETRACTION_BATCH_SIZE)
          .map((item) => ({
            cognitionId: item.cognitionId,
            expectedRevisionId: item.currentRevisionId,
            nextRevisionId: randomUUID(),
          }));
        const payload = JSON.stringify(rows);
        const inserted = this.db.run(
          `INSERT INTO cg_revisions (
             cognitive_revision_id, cognition_id, revision_no, statement, cognition_type,
             applicability_json, allowed_influence_json, temporal_validity, effective_from_ms,
             expires_at_ms, uncertainty, assertion_status, created_by_operation_id,
             lifecycle_state, created_at_ms
           )
           SELECT json_extract(item.value, '$.nextRevisionId'), revision.cognition_id,
                  revision.revision_no + 1, revision.statement, revision.cognition_type,
                  revision.applicability_json, revision.allowed_influence_json,
                  revision.temporal_validity, revision.effective_from_ms, revision.expires_at_ms,
                  revision.uncertainty, revision.assertion_status, ?, 'RETRACTED', ?
           FROM json_each(?) AS item
           JOIN cg_cognitions AS cognition
             ON cognition.cognition_id = json_extract(item.value, '$.cognitionId')
            AND cognition.current_revision_id = json_extract(item.value, '$.expectedRevisionId')
            AND cognition.lifecycle_state = 'ACTIVE'
           JOIN cg_revisions AS revision
             ON revision.cognitive_revision_id = cognition.current_revision_id
            AND revision.lifecycle_state = 'ACTIVE'`,
          input.operationId,
          input.createdAtMs,
          payload,
        ).changes;
        if (inserted !== rows.length) throw new CognitionStateCorrupt();
        const parents = this.db.run(
          `INSERT INTO cg_revision_parents (
             cognitive_revision_id, parent_revision_id, relation, created_at_ms
           )
           SELECT json_extract(value, '$.nextRevisionId'),
                  json_extract(value, '$.expectedRevisionId'), 'RETRACTS', ?
           FROM json_each(?)`,
          input.createdAtMs,
          payload,
        ).changes;
        if (parents !== rows.length) throw new CognitionStateCorrupt();
        const expectedEvidence = this.db.get<{ count: number }>(
          `SELECT COUNT(*) AS count
           FROM json_each(?) AS item
           JOIN cg_revision_evidence AS evidence
             ON evidence.cognitive_revision_id = json_extract(item.value, '$.expectedRevisionId')`,
          payload,
        )?.count;
        if (expectedEvidence === undefined || expectedEvidence < rows.length) {
          throw new CognitionStateCorrupt();
        }
        const evidence = this.db.run(
          `INSERT INTO cg_revision_evidence (
             cognitive_revision_id, evidence_span_id, source_revision_id, link_role, ordinal
           )
           SELECT json_extract(item.value, '$.nextRevisionId'), evidence.evidence_span_id,
                  evidence.source_revision_id, evidence.link_role, evidence.ordinal
           FROM json_each(?) AS item
           JOIN cg_revision_evidence AS evidence
             ON evidence.cognitive_revision_id = json_extract(item.value, '$.expectedRevisionId')`,
          payload,
        ).changes;
        if (evidence !== expectedEvidence) throw new CognitionStateCorrupt();
        const changed = this.db.run(
          `UPDATE cg_cognitions AS cognition
           SET current_revision_id = json_extract(item.value, '$.nextRevisionId'),
               lifecycle_state = 'WITHDRAWN'
           FROM json_each(?) AS item
           WHERE cognition.cognition_id = json_extract(item.value, '$.cognitionId')
             AND cognition.current_revision_id = json_extract(item.value, '$.expectedRevisionId')`,
          payload,
        ).changes;
        if (changed !== rows.length) throw new CognitionStateCorrupt();
        const previousRevisionIds = JSON.stringify(rows.map((row) => row.expectedRevisionId));
        this.db.run(
          `UPDATE cg_relations SET lifecycle_state = 'HISTORICAL'
           WHERE lifecycle_state = 'ACTIVE'
             AND (from_revision_id IN (SELECT CAST(value AS TEXT) FROM json_each(?))
               OR to_revision_id IN (SELECT CAST(value AS TEXT) FROM json_each(?)))`,
          previousRevisionIds,
          previousRevisionIds,
        );
        this.db.run(
          `UPDATE cg_relation_candidates SET state = 'HISTORICAL', updated_at_ms = ?
           WHERE state = 'ACCEPTED' AND accepted_relation_id IN (
             SELECT relation_id FROM cg_relations
             WHERE lifecycle_state = 'HISTORICAL'
               AND (from_revision_id IN (SELECT CAST(value AS TEXT) FROM json_each(?))
                 OR to_revision_id IN (SELECT CAST(value AS TEXT) FROM json_each(?)))
           )`,
          input.createdAtMs,
          previousRevisionIds,
          previousRevisionIds,
        );
      }
      this.advanceOwnerWatermark();
      const changes = input.items.map((item) => ({
        space: 'hive' as const,
        ownerKind: 'COGNITION',
        ownerObjectId: item.cognitionId,
        dueAtMs: input.createdAtMs,
        createdAtMs: input.createdAtMs,
        summaryDelta: 0,
      }));
      this.readModels.recordOwnerChanges(changes);
      this.readModels.recordOwnerChanges(changes.map((change) => ({
        ...change,
        space: 'garden' as const,
      })));
    });
  }

  private advanceOwnerWatermark(): void {
    if (this.db.run(
      `UPDATE cg_owner_state
       SET watermark = watermark + 1, context_watermark = context_watermark + 1
       WHERE owner_id = 1`,
    ).changes !== 1) throw new CognitionStateCorrupt();
  }
}
