import type { SqliteDatabase } from '../../adapters/sqlite/database.js';
import { layoutHive, type HiveLayoutInput } from './hive-layout.js';
import type { HiveCell, HiveChange, HiveEdge, HiveTile } from './read-model-contract.js';
import type { ReadModelProjectionChange, ReadModelStore } from './read-model-store.js';

interface CellRow {
  cognition_id: string;
  cognitive_revision_id: string;
  title: string;
  cognition_type: string;
  axial_q: number;
  axial_r: number;
  tile_q: number;
  tile_r: number;
  layout_version: number;
}

interface EdgeRow {
  relation_id: string;
  cognition_id: string;
  related_cognition_id: string;
  relation_type: string;
  related_axial_q?: number;
  related_axial_r?: number;
}

interface PersistedEdgeRow {
  relation_id: string;
  cognition_id: string;
  related_cognition_id: string;
  relation_type: string;
}

interface CurrentCognitionRow {
  cognition_id: string;
  cognitive_revision_id: string;
  statement: string;
  cognition_type: string;
}

function shortTitle(statement: string): string {
  const compact = statement.normalize('NFC').trim().replaceAll(/\s+/gu, ' ');
  return compact.length <= 120 ? compact : `${compact.slice(0, 117)}…`;
}

function toCell(row: CellRow): HiveCell {
  return {
    cognitionId: row.cognition_id,
    cognitiveRevisionId: row.cognitive_revision_id,
    title: row.title,
    cognitionType: row.cognition_type,
    axialQ: row.axial_q,
    axialR: row.axial_r,
    tileQ: row.tile_q,
    tileR: row.tile_r,
    layoutVersion: row.layout_version,
  };
}

function cellIsCurrent(alias: string): string {
  return `EXISTS (
    SELECT 1 FROM cg_cognitions AS cognition
    JOIN cg_revisions AS revision
      ON revision.cognitive_revision_id = cognition.current_revision_id
    WHERE cognition.cognition_id = ${alias}.cognition_id
      AND cognition.current_revision_id = ${alias}.cognitive_revision_id
      AND cognition.lifecycle_state = 'ACTIVE'
      AND revision.lifecycle_state = 'ACTIVE'
  )`;
}

/** Rebuildable global Hive display cache; Cognition remains graph truth. */
export class CognitionHiveReadModel {
  constructor(
    private readonly db: SqliteDatabase,
    private readonly store: ReadModelStore,
  ) {}

  applyCognition(cognitionId: string, nowMs = Date.now()): readonly ReadModelProjectionChange[] {
    const persisted = this.db.get<CellRow>(
      `SELECT cognition_id, cognitive_revision_id, title, cognition_type,
              axial_q, axial_r, tile_q, tile_r, layout_version
       FROM app_cognition_hive_cells WHERE cognition_id = ?`,
      cognitionId,
    );
    const current = this.db.get<CurrentCognitionRow>(
      `SELECT cognition.cognition_id, revision.cognitive_revision_id,
              revision.statement, revision.cognition_type
       FROM cg_cognitions AS cognition
       JOIN cg_revisions AS revision
         ON revision.cognitive_revision_id = cognition.current_revision_id
       WHERE cognition.cognition_id = ?
         AND cognition.lifecycle_state = 'ACTIVE'
         AND revision.lifecycle_state = 'ACTIVE'`,
      cognitionId,
    );
    if (current === undefined) {
      if (persisted === undefined) return [];
      this.db.run('DELETE FROM app_cognition_hive_cells WHERE cognition_id = ?', cognitionId);
      this.advanceLayoutVersion(nowMs);
      return [{ entityId: cognitionId, kind: 'delete' }];
    }

    const title = shortTitle(current.statement);
    const desiredEdges = this.currentIncidentEdges(cognitionId);
    const existingEdges = this.persistedIncidentEdges(cognitionId);
    const cellChanged = persisted === undefined
      || persisted.cognitive_revision_id !== current.cognitive_revision_id
      || persisted.title !== title
      || persisted.cognition_type !== current.cognition_type;
    const edgesChanged = JSON.stringify(existingEdges) !== JSON.stringify(desiredEdges);
    if (!cellChanged && !edgesChanged) return [];

    const layoutVersion = this.advanceLayoutVersion(nowMs);
    if (persisted === undefined) {
      const input: HiveLayoutInput = {
        cognitionId,
        cognitiveRevisionId: current.cognitive_revision_id,
        title,
        cognitionType: current.cognition_type,
      };
      const cell = layoutHive([input], [], layoutVersion, {
        isExternallyOccupied: ({ q, r }) => this.db.get(
          'SELECT 1 FROM app_cognition_hive_cells WHERE axial_q = ? AND axial_r = ?',
          q,
          r,
        ) !== undefined,
      }).cells[0]!;
      this.db.run(
        `INSERT INTO app_cognition_hive_cells (
           cognition_id, cognitive_revision_id, title, cognition_type,
           axial_q, axial_r, tile_q, tile_r, layout_version, row_updated_at_ms
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        cell.cognitionId,
        cell.cognitiveRevisionId,
        cell.title,
        cell.cognitionType,
        cell.axialQ,
        cell.axialR,
        cell.tileQ,
        cell.tileR,
        cell.layoutVersion,
        nowMs,
      );
    } else {
      this.db.run(
        `UPDATE app_cognition_hive_cells
         SET cognitive_revision_id = ?, title = ?, cognition_type = ?,
             layout_version = ?, row_updated_at_ms = ?
         WHERE cognition_id = ?`,
        current.cognitive_revision_id,
        title,
        current.cognition_type,
        layoutVersion,
        nowMs,
        cognitionId,
      );
    }
    this.db.run(
      'DELETE FROM app_cognition_hive_edges WHERE cognition_id = ? OR related_cognition_id = ?',
      cognitionId,
      cognitionId,
    );
    for (const edge of this.currentIncidentEdges(cognitionId)) {
      this.db.run(
        `INSERT INTO app_cognition_hive_edges (
           relation_id, cognition_id, related_cognition_id, relation_type
         ) VALUES (?, ?, ?, ?)`,
        edge.relation_id,
        edge.cognition_id,
        edge.related_cognition_id,
        edge.relation_type,
      );
    }
    return [{ entityId: cognitionId, kind: 'upsert' }];
  }

  private advanceLayoutVersion(nowMs: number): number {
    const version = (this.db.get<{ layout_version: number }>(
      'SELECT layout_version FROM app_cognition_hive_layout_meta WHERE metadata_id = 1',
    )?.layout_version ?? 1) + 1;
    this.db.run(
      `UPDATE app_cognition_hive_layout_meta
       SET layout_version = ?, updated_at_ms = ? WHERE metadata_id = 1`,
      version,
      nowMs,
    );
    return version;
  }

  private persistedIncidentEdges(cognitionId: string): readonly PersistedEdgeRow[] {
    return this.db.all<PersistedEdgeRow>(
      `SELECT relation_id, cognition_id, related_cognition_id, relation_type
       FROM app_cognition_hive_edges
       WHERE cognition_id = ? OR related_cognition_id = ?
       ORDER BY relation_id`,
      cognitionId,
      cognitionId,
    );
  }

  private currentIncidentEdges(cognitionId: string): readonly PersistedEdgeRow[] {
    return this.db.all<PersistedEdgeRow>(
      `SELECT relation.relation_id,
              source.cognition_id AS cognition_id,
              target.cognition_id AS related_cognition_id,
              relation.relation_type
       FROM cg_relations AS relation
       JOIN cg_revisions AS source ON source.cognitive_revision_id = relation.from_revision_id
       JOIN cg_revisions AS target ON target.cognitive_revision_id = relation.to_revision_id
       JOIN cg_cognitions AS source_cognition
         ON source_cognition.cognition_id = source.cognition_id
        AND source_cognition.current_revision_id = source.cognitive_revision_id
       JOIN cg_cognitions AS target_cognition
         ON target_cognition.cognition_id = target.cognition_id
        AND target_cognition.current_revision_id = target.cognitive_revision_id
       JOIN app_cognition_hive_cells AS source_cell ON source_cell.cognition_id = source.cognition_id
       JOIN app_cognition_hive_cells AS target_cell ON target_cell.cognition_id = target.cognition_id
       WHERE relation.lifecycle_state = 'ACTIVE'
         AND source_cognition.lifecycle_state = 'ACTIVE'
         AND target_cognition.lifecycle_state = 'ACTIVE'
         AND (source.cognition_id = ? OR target.cognition_id = ?)
       ORDER BY relation.relation_id`,
      cognitionId,
      cognitionId,
    );
  }

  rebuild(nowMs = Date.now()): number {
    const inputs = this.db.all<{
      cognition_id: string;
      cognitive_revision_id: string;
      statement: string;
      cognition_type: string;
    }>(
      `SELECT cognition.cognition_id, revision.cognitive_revision_id,
              revision.statement, revision.cognition_type
       FROM cg_cognitions AS cognition
       JOIN cg_revisions AS revision
         ON revision.cognitive_revision_id = cognition.current_revision_id
       WHERE cognition.lifecycle_state = 'ACTIVE' AND revision.lifecycle_state = 'ACTIVE'
       ORDER BY cognition.cognition_id`,
    ).map((row): HiveLayoutInput => ({
      cognitionId: row.cognition_id,
      cognitiveRevisionId: row.cognitive_revision_id,
      title: shortTitle(row.statement),
      cognitionType: row.cognition_type,
    }));
    const edges = this.db.all<{
      relation_id: string;
      from_cognition_id: string;
      to_cognition_id: string;
      relation_type: string;
    }>(
      `SELECT relation.relation_id,
              source.cognition_id AS from_cognition_id,
              target.cognition_id AS to_cognition_id,
              relation.relation_type
       FROM cg_relations AS relation
       JOIN cg_revisions AS source ON source.cognitive_revision_id = relation.from_revision_id
       JOIN cg_revisions AS target ON target.cognitive_revision_id = relation.to_revision_id
       JOIN cg_cognitions AS source_cognition
         ON source_cognition.cognition_id = source.cognition_id
        AND source_cognition.current_revision_id = source.cognitive_revision_id
       JOIN cg_cognitions AS target_cognition
         ON target_cognition.cognition_id = target.cognition_id
        AND target_cognition.current_revision_id = target.cognitive_revision_id
       WHERE relation.lifecycle_state = 'ACTIVE'
         AND source_cognition.lifecycle_state = 'ACTIVE'
         AND target_cognition.lifecycle_state = 'ACTIVE'
       ORDER BY relation.relation_id`,
    ).map((row): HiveEdge => ({
      relationId: row.relation_id,
      cognitionId: row.from_cognition_id,
      relatedCognitionId: row.to_cognition_id,
      relation: row.relation_type,
    }));
    const currentVersion = this.db.get<{ layout_version: number }>(
      'SELECT layout_version FROM app_cognition_hive_layout_meta WHERE metadata_id = 1',
    )?.layout_version ?? 1;
    const layout = layoutHive(inputs, edges, currentVersion + 1);
    this.db.run('DELETE FROM app_cognition_hive_edges');
    this.db.run('DELETE FROM app_cognition_hive_cells');
    for (const cell of layout.cells) {
      this.db.run(
        `INSERT INTO app_cognition_hive_cells (
           cognition_id, cognitive_revision_id, title, cognition_type,
           axial_q, axial_r, tile_q, tile_r, layout_version, row_updated_at_ms
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        cell.cognitionId,
        cell.cognitiveRevisionId,
        cell.title,
        cell.cognitionType,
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
        `INSERT INTO app_cognition_hive_edges (
           relation_id, cognition_id, related_cognition_id, relation_type
         ) VALUES (?, ?, ?, ?)`,
        edge.relationId,
        edge.cognitionId,
        edge.relatedCognitionId,
        edge.relation,
      );
    }
    this.db.run(
      `UPDATE app_cognition_hive_layout_meta
       SET layout_version = ?, updated_at_ms = ? WHERE metadata_id = 1`,
      currentVersion + 1,
      nowMs,
    );
    return layout.cells.length;
  }

  tile(input: {
    minTileQ: number;
    maxTileQ: number;
    minTileR: number;
    maxTileR: number;
    limit: number;
    edgeLimit?: number;
  }): HiveTile {
    const layoutVersion = this.db.get<{ layout_version: number }>(
      'SELECT layout_version FROM app_cognition_hive_layout_meta WHERE metadata_id = 1',
    )?.layout_version ?? 1;
    const cells = this.db.all<CellRow>(
      `SELECT cognition_id, cognitive_revision_id, title, cognition_type,
              axial_q, axial_r, tile_q, tile_r, layout_version
       FROM app_cognition_hive_cells AS cell
       WHERE tile_q BETWEEN ? AND ? AND tile_r BETWEEN ? AND ?
         AND ${cellIsCurrent('cell')}
       ORDER BY cognition_id LIMIT ?`,
      input.minTileQ,
      input.maxTileQ,
      input.minTileR,
      input.maxTileR,
      input.limit,
    ).map(toCell);
    if (cells.length === 0) return { layoutVersion, cells, edges: [] };
    const ids = cells.map((cell) => cell.cognitionId);
    const placeholders = ids.map(() => '?').join(', ');
    const edges = this.db.all<EdgeRow>(
      `SELECT edge.relation_id, edge.cognition_id, edge.related_cognition_id,
              edge.relation_type, related.axial_q AS related_axial_q,
              related.axial_r AS related_axial_r
       FROM app_cognition_hive_edges AS edge
       JOIN app_cognition_hive_cells AS related
         ON related.cognition_id = CASE
           WHEN edge.cognition_id IN (${placeholders})
             THEN edge.related_cognition_id ELSE edge.cognition_id END
       WHERE edge.cognition_id IN (${placeholders})
          OR edge.related_cognition_id IN (${placeholders})
       ORDER BY edge.relation_id LIMIT ?`,
      ...ids,
      ...ids,
      ...ids,
      input.edgeLimit ?? 2_400,
    ).map((row): HiveEdge => ({
      relationId: row.relation_id,
      cognitionId: row.cognition_id,
      relatedCognitionId: row.related_cognition_id,
      relation: row.relation_type,
      ...(row.related_axial_q === undefined ? {} : { relatedAxialQ: row.related_axial_q }),
      ...(row.related_axial_r === undefined ? {} : { relatedAxialR: row.related_axial_r }),
    }));
    return { layoutVersion, cells, edges };
  }

  list(input: {
    limit: number;
    cursor: string | null;
    cognitionType: string | null;
  }): HiveCell[] {
    const predicates = [cellIsCurrent('cell')];
    const parameters: Array<string | number> = [];
    if (input.cognitionType !== null) {
      predicates.push('cognition_type = ?');
      parameters.push(input.cognitionType);
    }
    if (input.cursor !== null) {
      predicates.push('cognition_id > ?');
      parameters.push(input.cursor);
    }
    parameters.push(input.limit);
    return this.db.all<CellRow>(
      `SELECT cognition_id, cognitive_revision_id, title, cognition_type,
              axial_q, axial_r, tile_q, tile_r, layout_version
       FROM app_cognition_hive_cells AS cell
       WHERE ${predicates.join(' AND ')}
       ORDER BY cognition_id LIMIT ?`,
      ...parameters,
    ).map(toCell);
  }

  changes(afterWatermark: number): { readonly watermark: number; readonly changes: readonly HiveChange[] } {
    const receiptChanges = this.store.receiptChanges('hive', afterWatermark);
    const ids = [...new Set(receiptChanges.changes.map((change) => change.entityId))];
    const current = new Map(ids.flatMap((cognitionId) => {
      const cell = this.cell(cognitionId);
      return cell === null ? [] : [[cognitionId, cell] as const];
    }));
    return {
      watermark: receiptChanges.watermark,
      changes: ids.map((cognitionId) => ({
        kind: current.has(cognitionId) ? 'upsert' : 'delete',
        cognitionId,
        cell: current.get(cognitionId) ?? null,
      })),
    };
  }

  cell(cognitionId: string): HiveCell | null {
    const row = this.db.get<CellRow>(
      `SELECT cognition_id, cognitive_revision_id, title, cognition_type,
              axial_q, axial_r, tile_q, tile_r, layout_version
       FROM app_cognition_hive_cells AS cell
       WHERE cognition_id = ? AND ${cellIsCurrent('cell')}`,
      cognitionId,
    );
    return row === undefined ? null : toCell(row);
  }
}
