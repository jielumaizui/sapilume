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

/**
 * Hive coordinates are a rebuildable display cache.  This predicate ties every
 * returned cell back to the current owner revision and the deletion barrier,
 * so a failed lifecycle participant cannot expose stale titles or relations.
 */
function cellIsCurrentlyVisible(cellAlias: string): string {
  return `EXISTS (
    SELECT 1
    FROM cg_cognitions AS cognition
    JOIN cg_revisions AS revision
      ON revision.cognitive_revision_id = cognition.current_revision_id
    WHERE cognition.cognition_id = ${cellAlias}.cognition_id
      AND cognition.current_revision_id = ${cellAlias}.cognitive_revision_id
      AND cognition.lifecycle = 'ACTIVE'
      AND revision.deleted_at_ms IS NULL
      AND (revision.scope_project_id = ${cellAlias}.project_id OR revision.effective_scope = 'USER_GLOBAL')
  ) AND NOT EXISTS (
    SELECT 1 FROM cg_source_change_suspensions AS suspension
    WHERE suspension.cognition_id = ${cellAlias}.cognition_id
  ) AND NOT EXISTS (
    SELECT 1
    FROM cg_revision_evidence AS evidence
    JOIN se_source_revisions AS source_revision
      ON source_revision.source_revision_id = evidence.source_revision_id
    JOIN dl_deletion_tombstones AS tombstone
      ON tombstone.target_type = 'source' AND tombstone.source_id = source_revision.source_id
    WHERE evidence.cognitive_revision_id = ${cellAlias}.cognitive_revision_id
  )`;
}

function currentRevisionIsVisible(
  cognitionAlias: string,
  revisionAlias: string,
  projectIdExpression: string,
): string {
  return `${cognitionAlias}.lifecycle = 'ACTIVE'
    AND ${revisionAlias}.deleted_at_ms IS NULL
    AND (${revisionAlias}.scope_project_id = ${projectIdExpression}
      OR ${revisionAlias}.effective_scope = 'USER_GLOBAL')
    AND NOT EXISTS (
      SELECT 1 FROM cg_source_change_suspensions AS suspension
      WHERE suspension.cognition_id = ${cognitionAlias}.cognition_id
    )
    AND NOT EXISTS (
      SELECT 1
      FROM cg_revision_evidence AS evidence
      JOIN se_source_revisions AS source_revision
        ON source_revision.source_revision_id = evidence.source_revision_id
      JOIN dl_deletion_tombstones AS tombstone
        ON tombstone.target_type = 'source' AND tombstone.source_id = source_revision.source_id
      WHERE evidence.cognitive_revision_id = ${revisionAlias}.cognitive_revision_id
    )`;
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
      if (
        this.db.get<{ project_id: string }>(
          'SELECT project_id FROM app_cognition_hive_layout_meta WHERE project_id = ?',
          projectId,
        ) === undefined
      ) {
        if (this.rebuildProject(projectId, nowMs)) {
          const visible = this.db.get<{ n: number }>(
            `SELECT COUNT(*) AS n FROM app_cognition_hive_cells
             WHERE project_id = ? AND cognition_id = ?`,
            projectId,
            cognitionId,
          )?.n === 1;
          changes.push({ projectId, entityId: cognitionId, kind: visible ? 'upsert' : 'delete' });
        }
        continue;
      }
      const result = this.rematerializeAffectedComponent(projectId, cognitionId, nowMs);
      if (!result.changed) continue;
      for (const affectedId of result.affectedIds) {
        changes.push({
          projectId,
          entityId: affectedId,
          kind: result.visibleIds.has(affectedId) ? 'upsert' : 'delete',
        });
      }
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
    const current = this.currentRowsForProject(projectId);
    const relations = this.currentRelationsForProject(projectId);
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
      (() => {
        const proposed = layoutHive(inputs, relationEdges, currentVersion);
        return (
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
        );
      })()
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

  /**
   * Reflow only the previous/current connected component of a changed
   * cognition.  The recursive CTE keeps component discovery inside SQLite,
   * rather than expanding every Project ID into an unbounded IN clause.
   */
  private rematerializeAffectedComponent(
    projectId: string,
    cognitionId: string,
    nowMs: number,
  ): { readonly changed: boolean; readonly affectedIds: readonly string[]; readonly visibleIds: ReadonlySet<string> } {
    const affectedIds = this.db.all<{ cognition_id: string }>(
      `${this.componentCte()}
       SELECT cognition_id FROM affected_component ORDER BY cognition_id`,
      projectId,
      cognitionId,
    ).map((row) => row.cognition_id);
    const affectedIdSet = new Set(affectedIds);
    const current = this.db.all<CurrentCognitionRow>(
      `${this.componentCte()}
       SELECT cognition.cognition_id, revision.cognitive_revision_id,
              revision.scope_project_id AS origin_project_id,
              revision.statement, revision.type AS cognition_type, revision.effective_scope
       FROM cg_cognitions AS cognition
       JOIN cg_revisions AS revision ON revision.cognitive_revision_id = cognition.current_revision_id
       JOIN affected_component AS affected ON affected.cognition_id = cognition.cognition_id
       CROSS JOIN scope
       WHERE ${currentRevisionIsVisible('cognition', 'revision', 'scope.project_id')}
       ORDER BY cognition.cognition_id`,
      projectId,
      cognitionId,
    );
    const relations = this.db.all<RelationRow>(
      `${this.componentCte()}
       SELECT current.cognition_id, related.cognition_id AS related_cognition_id, relation.relation
       FROM cg_semantic_relations AS relation
       JOIN cg_cognitions AS current ON current.current_revision_id = relation.revision_id
       JOIN cg_revisions AS current_revision
         ON current_revision.cognitive_revision_id = current.current_revision_id
       JOIN affected_component AS current_affected ON current_affected.cognition_id = current.cognition_id
       JOIN cg_cognitions AS related ON related.current_revision_id = relation.related_revision_id
       JOIN cg_revisions AS related_revision
         ON related_revision.cognitive_revision_id = related.current_revision_id
       JOIN affected_component AS related_affected ON related_affected.cognition_id = related.cognition_id
       CROSS JOIN scope
       WHERE ${currentRevisionIsVisible('current', 'current_revision', 'scope.project_id')}
         AND ${currentRevisionIsVisible('related', 'related_revision', 'scope.project_id')}
       ORDER BY current.cognition_id, related.cognition_id, relation.relation`,
      projectId,
      cognitionId,
    );
    const persistedCells = this.db.all<CellRow>(
      `${this.componentCte()}
       SELECT cell.cognition_id, cell.cognitive_revision_id, cell.project_id, cell.origin_project_id,
              cell.title, cell.cognition_type, cell.effective_scope,
              cell.axial_q, cell.axial_r, cell.tile_q, cell.tile_r, cell.layout_version
       FROM app_cognition_hive_cells AS cell
       JOIN affected_component AS affected ON affected.cognition_id = cell.cognition_id
       CROSS JOIN scope
       WHERE cell.project_id = scope.project_id
       ORDER BY cell.cognition_id`,
      projectId,
      cognitionId,
    );
    const persistedEdges = this.db.all<RelationRow>(
      `${this.componentCte()}
       SELECT edge.cognition_id, edge.related_cognition_id, edge.relation
       FROM app_cognition_hive_edges AS edge
       JOIN affected_component AS affected ON affected.cognition_id = edge.cognition_id
       CROSS JOIN scope
       WHERE edge.project_id = scope.project_id
       ORDER BY edge.cognition_id, edge.related_cognition_id, edge.relation`,
      projectId,
      cognitionId,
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
    const layoutVersion = previous?.layout_version ?? 1;
    const externalOccupancy = (coordinate: { q: number; r: number }): boolean => {
      const occupant = this.db.get<{ cognition_id: string }>(
        `SELECT cognition_id FROM app_cognition_hive_cells
         WHERE project_id = ? AND axial_q = ? AND axial_r = ? LIMIT 1`,
        projectId,
        coordinate.q,
        coordinate.r,
      );
      return occupant !== undefined && !affectedIdSet.has(occupant.cognition_id);
    };
    const proposed = layoutHive(inputs, relationEdges, layoutVersion, { isExternallyOccupied: externalOccupancy });
    const sameCells = persistedCells.length === proposed.cells.length && persistedCells.every((row, index) => {
      const expected = proposed.cells[index]!;
      const origin = origins.get(expected.cognitionId);
      return origin !== undefined && sameCell(row, expected, origin);
    });
    const sameEdges = persistedEdges.map((edge) => edgeKey({
      cognitionId: edge.cognition_id,
      relatedCognitionId: edge.related_cognition_id,
      relation: edge.relation,
    })).join('\n') === proposed.edges.map(edgeKey).join('\n');
    const visibleIds = new Set(current.map((row) => row.cognition_id));
    if (sameCells && sameEdges) return { changed: false, affectedIds, visibleIds };

    const nextLayoutVersion = layoutVersion + 1;
    const layout = layoutHive(inputs, relationEdges, nextLayoutVersion, { isExternallyOccupied: externalOccupancy });
    this.db.transaction(() => {
      for (const affectedId of affectedIds) {
        this.db.run(
          'DELETE FROM app_cognition_hive_cells WHERE project_id = ? AND cognition_id = ?',
          projectId,
          affectedId,
        );
      }
      this.insertLayout(projectId, layout.cells, layout.edges, origins, nextLayoutVersion, nowMs);
    });
    return { changed: true, affectedIds, visibleIds };
  }

  private componentCte(): string {
    const visibleCurrent = currentRevisionIsVisible('current', 'current_revision', 'scope.project_id');
    const visibleRelated = currentRevisionIsVisible('related', 'related_revision', 'scope.project_id');
    return `WITH RECURSIVE
      scope(project_id, seed_id) AS (VALUES (?, ?)),
      previous_component(cognition_id) AS (
        SELECT cell.cognition_id
        FROM app_cognition_hive_cells AS cell CROSS JOIN scope
        WHERE cell.project_id = scope.project_id AND cell.cognition_id = scope.seed_id
        UNION
        SELECT edge.related_cognition_id
        FROM app_cognition_hive_edges AS edge
        JOIN previous_component AS component ON component.cognition_id = edge.cognition_id
        CROSS JOIN scope
        WHERE edge.project_id = scope.project_id
        UNION
        SELECT edge.cognition_id
        FROM app_cognition_hive_edges AS edge
        JOIN previous_component AS component ON component.cognition_id = edge.related_cognition_id
        CROSS JOIN scope
        WHERE edge.project_id = scope.project_id
      ),
      current_component(cognition_id) AS (
        SELECT seed_id FROM scope
        UNION
        SELECT related.cognition_id
        FROM current_component AS component
        JOIN cg_cognitions AS current ON current.cognition_id = component.cognition_id
        JOIN cg_revisions AS current_revision
          ON current_revision.cognitive_revision_id = current.current_revision_id
        JOIN cg_semantic_relations AS relation ON relation.revision_id = current.current_revision_id
        JOIN cg_cognitions AS related ON related.current_revision_id = relation.related_revision_id
        JOIN cg_revisions AS related_revision
          ON related_revision.cognitive_revision_id = related.current_revision_id
        CROSS JOIN scope
        WHERE ${visibleCurrent} AND ${visibleRelated}
        UNION
        SELECT related.cognition_id
        FROM current_component AS component
        JOIN cg_cognitions AS current ON current.cognition_id = component.cognition_id
        JOIN cg_revisions AS current_revision
          ON current_revision.cognitive_revision_id = current.current_revision_id
        JOIN cg_semantic_relations AS relation ON relation.related_revision_id = current.current_revision_id
        JOIN cg_cognitions AS related ON related.current_revision_id = relation.revision_id
        JOIN cg_revisions AS related_revision
          ON related_revision.cognitive_revision_id = related.current_revision_id
        CROSS JOIN scope
        WHERE ${visibleCurrent} AND ${visibleRelated}
      ),
      affected_component(cognition_id) AS (
        SELECT cognition_id FROM previous_component
        UNION
        SELECT cognition_id FROM current_component
      )`;
  }

  private currentRowsForProject(projectId: string): CurrentCognitionRow[] {
    return this.db.all<CurrentCognitionRow>(
      `WITH scope(project_id) AS (VALUES (?))
       SELECT cognition.cognition_id, revision.cognitive_revision_id,
              revision.scope_project_id AS origin_project_id,
              revision.statement, revision.type AS cognition_type, revision.effective_scope
       FROM cg_cognitions AS cognition
       JOIN cg_revisions AS revision ON revision.cognitive_revision_id = cognition.current_revision_id
       CROSS JOIN scope
       WHERE ${currentRevisionIsVisible('cognition', 'revision', 'scope.project_id')}
       ORDER BY cognition.cognition_id`,
      projectId,
    );
  }

  private currentRelationsForProject(projectId: string): RelationRow[] {
    return this.db.all<RelationRow>(
      `WITH scope(project_id) AS (VALUES (?))
       SELECT current.cognition_id, related.cognition_id AS related_cognition_id, relation.relation
       FROM cg_semantic_relations AS relation
       JOIN cg_cognitions AS current ON current.current_revision_id = relation.revision_id
       JOIN cg_revisions AS current_revision
         ON current_revision.cognitive_revision_id = current.current_revision_id
       JOIN cg_cognitions AS related ON related.current_revision_id = relation.related_revision_id
       JOIN cg_revisions AS related_revision
         ON related_revision.cognitive_revision_id = related.current_revision_id
       CROSS JOIN scope
       WHERE ${currentRevisionIsVisible('current', 'current_revision', 'scope.project_id')}
         AND ${currentRevisionIsVisible('related', 'related_revision', 'scope.project_id')}
       ORDER BY current.cognition_id, related.cognition_id, relation.relation`,
      projectId,
    );
  }

  private insertLayout(
    projectId: string,
    cells: readonly HiveCell[],
    edges: readonly HiveEdge[],
    origins: ReadonlyMap<string, string>,
    layoutVersion: number,
    nowMs: number,
  ): void {
    for (const cell of cells) {
      const originProjectId = origins.get(cell.cognitionId);
      if (originProjectId === undefined) throw new Error('Hive origin is missing from current cognition facts');
      this.db.run(
        `INSERT INTO app_cognition_hive_cells (
           project_id, cognition_id, cognitive_revision_id, origin_project_id,
           title, cognition_type, effective_scope,
           axial_q, axial_r, tile_q, tile_r, layout_version, row_updated_at_ms
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        projectId, cell.cognitionId, cell.cognitiveRevisionId, originProjectId,
        cell.title, cell.cognitionType, cell.effectiveScope,
        cell.axialQ, cell.axialR, cell.tileQ, cell.tileR, cell.layoutVersion, nowMs,
      );
    }
    for (const edge of edges) {
      this.db.run(
        `INSERT OR IGNORE INTO app_cognition_hive_edges
           (project_id, cognition_id, related_cognition_id, relation)
         VALUES (?, ?, ?, ?)`,
        projectId, edge.cognitionId, edge.relatedCognitionId, edge.relation,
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
       FROM app_cognition_hive_cells AS cell
       WHERE cell.project_id = ? AND cell.tile_q BETWEEN ? AND ? AND cell.tile_r BETWEEN ? AND ?
         AND ${cellIsCurrentlyVisible('cell')}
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
    const predicates = ['cell.project_id = ?', cellIsCurrentlyVisible('cell')];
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
       FROM app_cognition_hive_cells AS cell WHERE ${predicates.join(' AND ')}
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
             FROM app_cognition_hive_cells AS cell
             WHERE cell.project_id = ? AND cell.cognition_id IN (${ids.map(() => '?').join(', ')})
               AND ${cellIsCurrentlyVisible('cell')}`,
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
