import type { SqliteDatabase } from '../../adapters/sqlite/database.js';
import { ReadModelStoreCorrupt } from './read-model-store.js';

export interface GardenSummary {
  readonly allowedSources: number;
  readonly formingOperations: number;
  readonly formingProposals: number;
  readonly activeCognitions: number;
  readonly deliverableInfluences: number;
}

/**
 * The grant-shape half of the deliverable rule: one granted, current-generation
 * CONTEXT_DELIVERY grant that names exactly one receiving Agent registration
 * (every other dimension explicitly ANY) and is not DENYed for this cognition.
 * Kept in lockstep with dataUseGrantCovers by a global-read-models equivalence
 * test; SQL cannot call the TS predicate, so drift would surface there first.
 */
export const DELIVERY_GRANT_EXISTS = `EXISTS (
  SELECT 1 FROM dl_data_use_grants AS grant_row
  JOIN dl_data_use_generations AS generation
    ON generation.use_kind = grant_row.use_kind
  WHERE grant_row.use_kind = 'CONTEXT_DELIVERY'
    AND grant_row.state = 'granted'
    AND grant_row.generation = generation.current_generation
    AND json_extract(grant_row.scope_json, '$.agent.mode') = 'EXACT'
    AND json_extract(grant_row.scope_json, '$.source.mode') = 'ANY'
    AND json_extract(grant_row.scope_json, '$.operation.mode') = 'ANY'
    AND json_extract(grant_row.scope_json, '$.processingLocation.mode') = 'ANY'
    AND json_extract(grant_row.scope_json, '$.provider.mode') = 'ANY'
    AND json_extract(grant_row.scope_json, '$.profileGeneration.mode') = 'ANY'
    AND json_extract(grant_row.scope_json, '$.binding.mode') = 'ANY'
    AND json_extract(grant_row.scope_json, '$.modelRole.mode') = 'ANY'
    AND json_extract(grant_row.scope_json, '$.modelPurpose.mode') = 'ANY'
    AND json_extract(grant_row.scope_json, '$.destinationFingerprint.mode') = 'ANY'
    AND NOT EXISTS (
      SELECT 1 FROM cg_delivery_exceptions AS exception
      WHERE exception.cognition_id = cognition.cognition_id
        AND exception.agent_registration_id = json_extract(grant_row.scope_json, '$.agent.value')
        AND exception.decision = 'DENY'
    )
)`;

export const GARDEN_SUMMARY_SQL = `SELECT sources.garden_source_count AS allowed_sources,
       garden.forming_operations, garden.forming_proposals,
       garden.active_cognitions, garden.deliverable_influences
  FROM app_garden_summary AS garden
  JOIN app_projection_watermarks AS sources ON sources.projection_kind = 'SOURCES'
  WHERE garden.summary_id = 1`;

/** The single Support owner for the small, rebuildable Garden summary. */
export class GardenSummaryReadModel {
  constructor(private readonly db: SqliteDatabase) {}

  read(): GardenSummary {
    const row = this.db.get<{
      allowed_sources: number;
      forming_operations: number;
      forming_proposals: number;
      active_cognitions: number;
      deliverable_influences: number;
    }>(GARDEN_SUMMARY_SQL);
    if (row === undefined) throw new ReadModelStoreCorrupt();
    return {
      allowedSources: row.allowed_sources,
      formingOperations: row.forming_operations,
      formingProposals: row.forming_proposals,
      activeCognitions: row.active_cognitions,
      deliverableInfluences: row.deliverable_influences,
    };
  }

  applyOperations(operationIds: readonly string[], nowMs: number): void {
    if (operationIds.length === 0) return;
    const selected = JSON.stringify([...new Set(operationIds)]);
    const before = this.db.get<{ forming: number; proposals: number }>(
      `SELECT COALESCE(sum(forming_count), 0) AS forming,
              COALESCE(sum(proposal_count), 0) AS proposals
       FROM app_garden_operation_contributions
       WHERE operation_id IN (SELECT CAST(value AS TEXT) FROM json_each(?))`,
      selected,
    );
    this.db.run(
      `INSERT INTO app_garden_operation_contributions (
         operation_id, forming_count, proposal_count
       )
       SELECT CAST(selected.value AS TEXT),
              CASE WHEN operation.terminal_at_ms IS NULL AND operation.operation_id IS NOT NULL
                THEN 1 ELSE 0 END,
              CASE WHEN operation.operation_id IS NULL THEN 0 ELSE (
                SELECT count(*) FROM cg_proposals AS proposal
                WHERE proposal.operation_id = operation.operation_id
                  AND proposal.disposition = 'DEFERRED'
              ) END
       FROM json_each(?) AS selected
       LEFT JOIN cg_operations AS operation
         ON operation.operation_id = CAST(selected.value AS TEXT)
       WHERE true
       ON CONFLICT(operation_id) DO UPDATE SET
         forming_count = excluded.forming_count,
         proposal_count = excluded.proposal_count`,
      selected,
    );
    const after = this.db.get<{ forming: number; proposals: number }>(
      `SELECT COALESCE(sum(forming_count), 0) AS forming,
              COALESCE(sum(proposal_count), 0) AS proposals
       FROM app_garden_operation_contributions
       WHERE operation_id IN (SELECT CAST(value AS TEXT) FROM json_each(?))`,
      selected,
    );
    this.updateSummary(
      'forming_operations = forming_operations + ?, forming_proposals = forming_proposals + ?',
      [
        (after?.forming ?? 0) - (before?.forming ?? 0),
        (after?.proposals ?? 0) - (before?.proposals ?? 0),
      ],
      nowMs,
    );
  }

  /** Expand one immutable cognition operation into the canonical heads it changed. */
  applyCognitionOperations(operationIds: readonly string[], nowMs: number): void {
    const ids = [...new Set(operationIds)];
    if (ids.length === 0) return;
    const rows = this.db.all<{ cognition_id: string }>(
      `SELECT DISTINCT revision.cognition_id
       FROM json_each(?) AS selected
       JOIN cg_revisions AS revision
         ON revision.created_by_operation_id = CAST(selected.value AS TEXT)`,
      JSON.stringify(ids),
    );
    this.applyCognitions(rows.map((row) => row.cognition_id), nowMs);
  }

  applyCognitions(cognitionIds: readonly string[], nowMs: number): void {
    if (cognitionIds.length === 0) return;
    const selected = JSON.stringify([...new Set(cognitionIds)]);
    const before = this.db.get<{ active: number; influences: number }>(
      `SELECT COALESCE(sum(active_count), 0) AS active,
              COALESCE(sum(deliverable_influence_count), 0) AS influences
       FROM app_garden_cognition_contributions
       WHERE cognition_id IN (SELECT CAST(value AS TEXT) FROM json_each(?))`,
      selected,
    );
    this.db.run(
      `INSERT INTO app_garden_cognition_contributions (
         cognition_id, active_count, influence_count, deliverable_influence_count,
         effective_from_ms, expires_at_ms
       )
       SELECT CAST(selected.value AS TEXT),
              CASE WHEN cognition.lifecycle_state = 'ACTIVE'
                     AND revision.lifecycle_state = 'ACTIVE' THEN 1 ELSE 0 END,
              CASE WHEN cognition.lifecycle_state = 'ACTIVE'
                     AND revision.lifecycle_state = 'ACTIVE'
                THEN json_array_length(revision.allowed_influence_json) ELSE 0 END,
              CASE WHEN cognition.lifecycle_state = 'ACTIVE'
                     AND revision.lifecycle_state = 'ACTIVE'
                     AND (revision.temporal_validity NOT IN ('EFFECTIVE_FROM', 'EFFECTIVE_DURING')
                          OR revision.effective_from_ms <= ?)
                     AND (revision.temporal_validity NOT IN ('EXPIRES_AT', 'EFFECTIVE_DURING')
                          OR revision.expires_at_ms > ?)
                     AND ${DELIVERY_GRANT_EXISTS}
                THEN json_array_length(revision.allowed_influence_json) ELSE 0 END,
              revision.effective_from_ms, revision.expires_at_ms
       FROM json_each(?) AS selected
       LEFT JOIN cg_cognitions AS cognition
         ON cognition.cognition_id = CAST(selected.value AS TEXT)
       LEFT JOIN cg_revisions AS revision
         ON revision.cognitive_revision_id = cognition.current_revision_id
       WHERE true
       ON CONFLICT(cognition_id) DO UPDATE SET
         active_count = excluded.active_count,
         influence_count = excluded.influence_count,
         deliverable_influence_count = excluded.deliverable_influence_count,
         effective_from_ms = excluded.effective_from_ms,
         expires_at_ms = excluded.expires_at_ms`,
      nowMs,
      nowMs,
      selected,
    );
    const after = this.db.get<{ active: number; influences: number }>(
      `SELECT COALESCE(sum(active_count), 0) AS active,
              COALESCE(sum(deliverable_influence_count), 0) AS influences
       FROM app_garden_cognition_contributions
       WHERE cognition_id IN (SELECT CAST(value AS TEXT) FROM json_each(?))`,
      selected,
    );
    this.updateSummary(
      'active_cognitions = active_cognitions + ?, deliverable_influences = deliverable_influences + ?',
      [
        (after?.active ?? 0) - (before?.active ?? 0),
        (after?.influences ?? 0) - (before?.influences ?? 0),
      ],
      nowMs,
    );
  }

  applyDeliveryPolicy(nowMs: number): void {
    this.db.run(
      `UPDATE app_garden_cognition_contributions AS contribution
       SET deliverable_influence_count = CASE WHEN contribution.active_count = 1
         AND (contribution.effective_from_ms IS NULL OR contribution.effective_from_ms <= ?)
         AND (contribution.expires_at_ms IS NULL OR contribution.expires_at_ms > ?)
         AND EXISTS (
           SELECT 1 FROM cg_cognitions AS cognition
           WHERE cognition.cognition_id = contribution.cognition_id
             AND ${DELIVERY_GRANT_EXISTS}
         ) THEN contribution.influence_count ELSE 0 END`,
      nowMs,
      nowMs,
    );
    if (this.db.run(
      `UPDATE app_garden_summary
       SET deliverable_influences = COALESCE((
             SELECT sum(deliverable_influence_count)
             FROM app_garden_cognition_contributions
           ), 0),
           updated_at_ms = ?
       WHERE summary_id = 1`,
      nowMs,
    ).changes !== 1) throw new ReadModelStoreCorrupt();
  }

  private updateSummary(assignments: string, values: readonly number[], nowMs: number): void {
    if (this.db.run(
      `UPDATE app_garden_summary SET ${assignments}, updated_at_ms = ? WHERE summary_id = 1`,
      ...values,
      nowMs,
    ).changes !== 1) throw new ReadModelStoreCorrupt();
  }
}
