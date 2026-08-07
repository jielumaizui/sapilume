import type { SqliteDatabase } from '../../adapters/sqlite/database.js';
import type {
  LifecycleOperation,
  LifecycleParticipant,
  ParticipantResult,
} from '../../modules/data-lifecycle/data-lifecycle.js';
import { layoutHive, shortestHivePath, type HiveLayoutInput } from './hive-layout.js';
import type { HiveCell, HiveChange, HiveEdge, HiveTile } from './read-model-contract.js';
import type { ReadModelProjectionChange, ReadModelStore } from './read-model-store.js';

interface CurrentCognitionRow {
  cognition_id: string;
  cognitive_revision_id: string;
  origin_project_id: string;
  statement: string;
  cognition_type: string;
  effective_scope: string;
}

interface RelationRow {
  cognition_id: string;
  related_cognition_id: string;
  relation: 'NARROWS' | 'CONTRADICTS';
}

interface TiledRelationRow extends RelationRow {
  cognition_axial_q: number;
  cognition_axial_r: number;
  related_axial_q: number;
  related_axial_r: number;
}

interface CellRow {
  cognition_id: string;
  cognitive_revision_id: string;
  project_id: string;
  origin_project_id: string;
  title: string;
  cognition_type: string;
  effective_scope: string;
  axial_q: number;
  axial_r: number;
  tile_q: number;
  tile_r: number;
  layout_version: number;
}

function sameCell(row: CellRow, expected: HiveCell, originProjectId: string): boolean {
  return row.cognitive_revision_id === expected.cognitiveRevisionId &&
    row.project_id === expected.projectId &&
    row.origin_project_id === originProjectId &&
    row.title === expected.title &&
    row.cognition_type === expected.cognitionType &&
    row.effective_scope === expected.effectiveScope &&
    row.axial_q === expected.axialQ && row.axial_r === expected.axialR &&
    row.tile_q === expected.tileQ && row.tile_r === expected.tileR;
}

function edgeKey(edge: HiveEdge): string {
  return `${edge.cognitionId}\u0000${edge.relatedCognitionId}\u0000${edge.relation}`;
}

function shortTitle(statement: string): string {
  const compact = statement.normalize('NFC').trim().replaceAll(/\s+/gu, ' ');
  return compact.length <= 120 ? compact : `${compact.slice(0, 117)}…`;
}

function toCell(row: CellRow): HiveCell {
  return {
    cognitionId: row.cognition_id,
    cognitiveRevisionId: row.cognitive_revision_id,
    projectId: row.project_id,
    title: row.title,
    cognitionType: row.cognition_type,
    effectiveScope: row.effective_scope,
    axialQ: row.axial_q,
    axialR: row.axial_r,
    tileQ: row.tile_q,
    tileR: row.tile_r,
    layoutVersion: row.layout_version,
  };
}

/** Rebuildable, deterministic Hive display model. It never writes cg_* truth. */
export class CognitionHiveReadModel implements LifecycleParticipant {
  readonly participantId = 'cognition-hive-read-model';

  constructor(private readonly db: SqliteDatabase, private readonly store: ReadModelStore) {}

  /**
   * One canonical head can be visible in several Projects when USER_GLOBAL.
   * Existing materializations are included so a later scope narrowing removes
   * the formerly global cells rather than leaving them orphaned.
   */
  applyCognition(cognitionId: string, nowMs = Date.now()): readonly ReadModelProjectionChange[] {
    const previousProjects = this.db.all<{ project_id: string }>(
      'SELECT project_id FROM app_cognition_hive_cells WHERE cognition_id = ?',
      cognitionId,
    );
    const current = this.db.get<{ origin_project_id: string; effective_scope: string }>(
      `SELECT revision.scope_project_id AS origin_project_id, revision.effective_scope
       FROM cg_cognitions AS cognition
       JOIN cg_revisions AS revision ON revision.cognitive_revision_id = cognition.current_revision_id
       WHERE cognition.cognition_id = ?`,
      cognitionId,
    );
    const projects = new Set(previousProjects.map((row) => row.project_id));
    if (current !== undefined) {
      projects.add(current.origin_project_id);
      if (current.effective_scope === 'USER_GLOBAL') {
        for (const project of this.db.all<{ project_id: string }>('SELECT project_id FROM uc_projects')) {
          projects.add(project.project_id);
        }
      }
    }
    const changes: ReadModelProjectionChange[] = [];
    for (const projectId of projects) {
      if (!this.rebuildProject(projectId, nowMs)) continue;
      const visible = this.db.get<{ n: number }>(
        `SELECT COUNT(*) AS n FROM app_cognition_hive_cells
         WHERE project_id = ? AND cognition_id = ?`,
        projectId,
        cognitionId,
      )?.n === 1;
      changes.push({ projectId, entityId: cognitionId, kind: visible ? 'upsert' : 'delete' });
    }
    return changes;
  }

  /** First read of a Project materializes existing USER_GLOBAL heads. */
  ensureProject(projectId: string, nowMs = Date.now()): void {
    if (
      this.db.get<{ project_id: string }>(
        'SELECT project_id FROM app_cognition_hive_layout_meta WHERE project_id = ?',
        projectId,
      ) === undefined
    ) {
      this.rebuildProject(projectId, nowMs);
    }
  }

  /** Rebuilds one visible Project graph and reports whether its support state changed. */
  rebuildProject(projectId: string, nowMs = Date.now()): boolean {
    const current = this.db.all<CurrentCognitionRow>(
      `SELECT cognition.cognition_id, revision.cognitive_revision_id,
              revision.scope_project_id AS origin_project_id,
              revision.statement, revision.type AS cognition_type, revision.effective_scope
       FROM cg_cognitions AS cognition
       JOIN cg_revisions AS revision ON revision.cognitive_revision_id = cognition.current_revision_id
       WHERE cognition.lifecycle = 'ACTIVE' AND revision.deleted_at_ms IS NULL
         AND (revision.scope_project_id = ? OR revision.effective_scope = 'USER_GLOBAL')
         AND NOT EXISTS (
           SELECT 1 FROM cg_source_change_suspensions AS suspension
           WHERE suspension.cognition_id = cognition.cognition_id
         )
         AND NOT EXISTS (
           SELECT 1 FROM cg_revision_evidence AS evidence
           JOIN se_source_revisions AS source_revision
             ON source_revision.source_revision_id = evidence.source_revision_id
           JOIN dl_deletion_tombstones AS tombstone
             ON tombstone.target_type = 'source' AND tombstone.source_id = source_revision.source_id
           WHERE evidence.cognitive_revision_id = revision.cognitive_revision_id
         )
       ORDER BY cognition.cognition_id`,
      projectId,
    );
    const ids = current.map((row) => row.cognition_id);
    const relations = ids.length === 0
      ? []
      : this.db.all<RelationRow>(
          `SELECT current.cognition_id, related.cognition_id AS related_cognition_id, relation.relation
           FROM cg_semantic_relations AS relation
           JOIN cg_cognitions AS current ON current.current_revision_id = relation.revision_id
           JOIN cg_cognitions AS related ON related.current_revision_id = relation.related_revision_id
           WHERE current.lifecycle = 'ACTIVE' AND related.lifecycle = 'ACTIVE'
             AND current.cognition_id IN (${ids.map(() => '?').join(', ')})
             AND related.cognition_id IN (${ids.map(() => '?').join(', ')})`,
          ...ids,
          ...ids,
        );
    const previous = this.db.get<{ layout_version: number }>(
      'SELECT layout_version FROM app_cognition_hive_layout_meta WHERE project_id = ?',
      projectId,
    );
    const inputs = current.map(
      (row): HiveLayoutInput => ({
        cognitionId: row.cognition_id,
        cognitiveRevisionId: row.cognitive_revision_id,
        projectId,
        title: shortTitle(row.statement),
        cognitionType: row.cognition_type,
        effectiveScope: row.effective_scope,
      }),
    );
    const origins = new Map(current.map((row) => [row.cognition_id, row.origin_project_id] as const));
    const relationEdges = relations.map((row) => ({
      cognitionId: row.cognition_id,
      relatedCognitionId: row.related_cognition_id,
      relation: row.relation,
    }));
    const currentVersion = previous?.layout_version ?? 1;
    const proposed = layoutHive(inputs, relationEdges, currentVersion);
    const persistedCells = this.db.all<CellRow>(
      `SELECT cognition_id, cognitive_revision_id, project_id, origin_project_id,
              title, cognition_type, effective_scope, axial_q, axial_r, tile_q, tile_r, layout_version
       FROM app_cognition_hive_cells WHERE project_id = ? ORDER BY cognition_id`,
      projectId,
    );
    const persistedEdges = this.db.all<RelationRow>(
      `SELECT cognition_id, related_cognition_id, relation
       FROM app_cognition_hive_edges
       WHERE project_id = ? ORDER BY cognition_id, related_cognition_id, relation`,
      projectId,
    );
    if (
      previous !== undefined &&
      persistedCells.length === proposed.cells.length &&
      persistedCells.every((row, index) => {
        const expected = proposed.cells[index]!;
        const origin = origins.get(expected.cognitionId);
        return origin !== undefined && sameCell(row, expected, origin);
      }) &&
      persistedEdges.map((edge) => edgeKey({
        cognitionId: edge.cognition_id,
        relatedCognitionId: edge.related_cognition_id,
        relation: edge.relation,
      })).join('\n') === proposed.edges.map(edgeKey).join('\n')
    ) {
      return false;
    }
    const layoutVersion = (previous?.layout_version ?? 0) + 1;
    const layout = layoutHive(inputs, relationEdges, layoutVersion);
    this.db.transaction(() => {
      this.db.run('DELETE FROM app_cognition_hive_edges WHERE project_id = ?', projectId);
      this.db.run('DELETE FROM app_cognition_hive_cells WHERE project_id = ?', projectId);
      for (const cell of layout.cells) {
        const originProjectId = origins.get(cell.cognitionId);
        if (originProjectId === undefined) {
          throw new Error('Hive origin is missing from current cognition facts');
        }
        this.db.run(
          `INSERT INTO app_cognition_hive_cells (
             project_id, cognition_id, cognitive_revision_id, origin_project_id,
             title, cognition_type, effective_scope,
             axial_q, axial_r, tile_q, tile_r, layout_version, row_updated_at_ms
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          projectId,
          cell.cognitionId,
          cell.cognitiveRevisionId,
          originProjectId,
          cell.title,
          cell.cognitionType,
          cell.effectiveScope,
          cell.axialQ,
          cell.axialR,
          cell.tileQ,
          cell.tileR,
          cell.layoutVersion,
          nowMs,
        );
      }
      for (const edge of layout.edges) {
        this.db.run(
          `INSERT OR IGNORE INTO app_cognition_hive_edges
             (project_id, cognition_id, related_cognition_id, relation)
           VALUES (?, ?, ?, ?)`,
          projectId,
          edge.cognitionId,
          edge.relatedCognitionId,
          edge.relation,
        );
      }
      this.db.run(
        `INSERT INTO app_cognition_hive_layout_meta (project_id, layout_version, updated_at_ms)
         VALUES (?, ?, ?)
         ON CONFLICT(project_id) DO UPDATE SET layout_version = excluded.layout_version,
           updated_at_ms = excluded.updated_at_ms`,
        projectId,
        layoutVersion,
        nowMs,
      );
    });
    return true;
  }

  tile(input: {
    projectId: string;
    minTileQ: number;
    maxTileQ: number;
    minTileR: number;
    maxTileR: number;
    limit: number;
  }): HiveTile {
    this.ensureProject(input.projectId);
    const meta = this.db.get<{ layout_version: number }>(
      'SELECT layout_version FROM app_cognition_hive_layout_meta WHERE project_id = ?',
      input.projectId,
    );
    const layoutVersion = meta?.layout_version ?? 1;
    const cells = this.db.all<CellRow>(
      `SELECT cognition_id, cognitive_revision_id, project_id, origin_project_id,
              title, cognition_type, effective_scope, axial_q, axial_r, tile_q, tile_r, layout_version
       FROM app_cognition_hive_cells
       WHERE project_id = ? AND tile_q BETWEEN ? AND ? AND tile_r BETWEEN ? AND ?
       ORDER BY cognition_id LIMIT ?`,
      input.projectId,
      input.minTileQ,
      input.maxTileQ,
      input.minTileR,
      input.maxTileR,
      input.limit,
    ).map(toCell);
    const ids = cells.map((cell) => cell.cognitionId);
    const visibleIds = new Set(ids);
    const edges = ids.length === 0
      ? []
      : this.db.all<TiledRelationRow>(
          `SELECT edge.cognition_id, edge.related_cognition_id, edge.relation,
                  cognition.axial_q AS cognition_axial_q, cognition.axial_r AS cognition_axial_r,
                  related.axial_q AS related_axial_q, related.axial_r AS related_axial_r
           FROM app_cognition_hive_edges AS edge
           JOIN app_cognition_hive_cells AS cognition
             ON cognition.project_id = edge.project_id AND cognition.cognition_id = edge.cognition_id
           JOIN app_cognition_hive_cells AS related
             ON related.project_id = edge.project_id AND related.cognition_id = edge.related_cognition_id
           WHERE edge.project_id = ?
             AND (edge.cognition_id IN (${ids.map(() => '?').join(', ')})
                  OR edge.related_cognition_id IN (${ids.map(() => '?').join(', ')}))
           ORDER BY edge.cognition_id, edge.related_cognition_id, edge.relation`,
          input.projectId,
          ...ids,
          ...ids,
        ).map((edge): HiveEdge => {
          const sourceIsVisible = visibleIds.has(edge.cognition_id);
          const from = sourceIsVisible
            ? { q: edge.cognition_axial_q, r: edge.cognition_axial_r }
            : { q: edge.related_axial_q, r: edge.related_axial_r };
          const related = sourceIsVisible
            ? { q: edge.related_axial_q, r: edge.related_axial_r }
            : { q: edge.cognition_axial_q, r: edge.cognition_axial_r };
          return {
            cognitionId: sourceIsVisible ? edge.cognition_id : edge.related_cognition_id,
            relatedCognitionId: sourceIsVisible ? edge.related_cognition_id : edge.cognition_id,
            relation: edge.relation,
            relatedAxialQ: related.q,
            relatedAxialR: related.r,
            path: shortestHivePath(from, related).map(({ q, r }) => ({ axialQ: q, axialR: r })),
          };
        });
    return { layoutVersion, cells, edges };
  }

  list(input: {
    projectId: string;
    limit: number;
    cursor: string | null;
    cognitionType: string | null;
    effectiveScope: string | null;
  }): HiveCell[] {
    this.ensureProject(input.projectId);
    const predicates = ['project_id = ?'];
    const parameters: Array<string | number> = [input.projectId];
    if (input.cognitionType !== null) {
      predicates.push('cognition_type = ?');
      parameters.push(input.cognitionType);
    }
    if (input.effectiveScope !== null) {
      predicates.push('effective_scope = ?');
      parameters.push(input.effectiveScope);
    }
    if (input.cursor !== null) {
      predicates.push('cognition_id > ?');
      parameters.push(input.cursor);
    }
    parameters.push(input.limit);
    return this.db.all<CellRow>(
      `SELECT cognition_id, cognitive_revision_id, project_id, origin_project_id,
              title, cognition_type, effective_scope, axial_q, axial_r, tile_q, tile_r, layout_version
       FROM app_cognition_hive_cells WHERE ${predicates.join(' AND ')}
       ORDER BY cognition_id LIMIT ?`,
      ...parameters,
    ).map(toCell);
  }

  changes(projectId: string, afterWatermark: number): {
    readonly watermark: number;
    readonly changes: readonly HiveChange[];
  } {
    this.ensureProject(projectId);
    const receiptChanges = this.store.receiptChanges('hive', projectId, afterWatermark);
    const ids = [...new Set(receiptChanges.changes.map((change) => change.entityId))];
    const current = new Map(
      (ids.length === 0
        ? []
        : this.db.all<CellRow>(
            `SELECT cognition_id, cognitive_revision_id, project_id, origin_project_id,
                    title, cognition_type, effective_scope, axial_q, axial_r, tile_q, tile_r, layout_version
             FROM app_cognition_hive_cells
             WHERE project_id = ? AND cognition_id IN (${ids.map(() => '?').join(', ')})`,
            projectId,
            ...ids,
          )
      ).map((row) => [row.cognition_id, toCell(row)] as const),
    );
    return {
      watermark: receiptChanges.watermark,
      changes: ids.map((cognitionId) => {
        const cell = current.get(cognitionId) ?? null;
        return { kind: cell === null ? 'delete' : 'upsert', cognitionId, cell };
      }),
    };
  }

  supports(operation: LifecycleOperation): boolean {
    return operation.operationKind === 'DELETE_SOURCE';
  }

  apply(operation: LifecycleOperation): ParticipantResult {
    if (!this.supports(operation)) throw new Error('unsupported read-model lifecycle operation');
    const sourceIds = operation.targetIdentityKind === 'SOURCE_ID'
      ? [operation.sourceId]
      : operation.targetIdentityKind === 'TURN_SCOPED'
        ? this.db.all<{ source_id: string }>(
            `SELECT source.source_id FROM se_sources AS source
             JOIN se_conversation_sources AS conversation ON conversation.source_id = source.source_id
             WHERE conversation.turn_id = ? AND conversation.agent_registration_id = ?
               AND conversation.connector_installation_id = ? AND conversation.native_session_id = ?
               AND conversation.native_turn_id = ? AND source.project_id = ?`,
            operation.conversation.turnId,
            operation.conversation.agentRegistrationId,
            operation.conversation.connectorInstallationId,
            operation.conversation.nativeSessionId,
            operation.conversation.nativeTurnId,
            operation.conversation.projectId,
          ).map((row) => row.source_id)
        : [];
    const removed: ReadModelProjectionChange[] = [];
    for (const sourceId of sourceIds) {
      const cells = this.db.all<{ project_id: string; cognition_id: string }>(
        `SELECT project_id, cognition_id FROM app_cognition_hive_cells
         WHERE cognition_id IN (
           SELECT DISTINCT revision.cognition_id FROM cg_revisions AS revision
           JOIN cg_revision_evidence AS evidence ON evidence.cognitive_revision_id = revision.cognitive_revision_id
           JOIN se_source_revisions AS source_revision ON source_revision.source_revision_id = evidence.source_revision_id
           WHERE source_revision.source_id = ?
         )`,
        sourceId,
      );
      this.db.run(
        `DELETE FROM app_cognition_hive_cells
         WHERE cognition_id IN (
           -- The Cognition participant may later replace this head without the
           -- deleted provenance. Historical links still identify the visible
           -- cell that must disappear immediately.
           SELECT DISTINCT revision.cognition_id FROM cg_revisions AS revision
           JOIN cg_revision_evidence AS evidence ON evidence.cognitive_revision_id = revision.cognitive_revision_id
           JOIN se_source_revisions AS source_revision ON source_revision.source_revision_id = evidence.source_revision_id
           WHERE source_revision.source_id = ?
         )`,
        sourceId,
      );
      removed.push(...cells.map((cell) => ({
        projectId: cell.project_id,
        entityId: cell.cognition_id,
        kind: 'delete' as const,
      })));
    }
    const latestByEntity = new Map(
      removed.map((change) => [change.projectId + '\u0000' + change.entityId, change] as const),
    );
    this.store.recordAppliedProjectionChanges({
      space: 'hive',
      entityKind: 'SOURCE',
      entityId: operation.operationId,
      appliedAtMs: Date.now(),
      changes: [...latestByEntity.values()],
    });
    return { outcome: 'APPLIED' };
  }
}
