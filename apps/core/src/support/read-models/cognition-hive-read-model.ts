import type { SqliteDatabase, SqliteValue } from '../../adapters/sqlite/database.js';
import type { CognitionRelationType, CognitionType } from '../../modules/cognition/cognition-domain-contract.js';
import { cognitionFreshness } from '../../modules/cognition/cognition-quality-contract.js';
import { hiveCoordinateForPosition, shortestHivePath } from './hive-layout.js';
import type { HiveCell, HiveEdge, HiveEdgeOmissionReason, HiveTile } from './read-model-contract.js';

interface CurrentCognitionRow {
  cognition_id: string;
  cognitive_revision_id: string;
  statement: string;
  cognition_type: CognitionType;
  position_seq: number | null;
  open_finding_count: number;
  first_active_from_ms: number | null;
  first_temporal_review_at_ms: number | null;
}

interface EdgeViewportRow {
  relation_id: string;
  cognition_id: string;
  related_cognition_id: string;
  relation_type: CognitionRelationType;
  source_q: number;
  source_r: number;
  target_q: number;
  target_r: number;
}

const TILE_SIZE = 8;
const HIVE_CELL_LIMIT = 1_200;
const HIVE_EDGE_LIMIT = 2_400;
const HIVE_EXTERNAL_LIMIT = 600;
const HIVE_EDGE_PATH_LIMIT = 256;
const HIVE_TOTAL_PATH_LIMIT = 8_192;
const HIVE_CELL_COLUMN_COUNT = 13;
const HIVE_VALUES_MAX_BATCH_SIZE = Math.floor(32_766 / HIVE_CELL_COLUMN_COUNT);
const HIVE_CELL_VALUES_ROW = `(${Array.from({ length: HIVE_CELL_COLUMN_COUNT }, () => '?').join(', ')})`;

interface HiveCellProjectionRow {
  readonly cognitionId: string;
  readonly revisionId: string;
  readonly title: string;
  readonly cognitionType: CognitionType;
  readonly q: number;
  readonly r: number;
  readonly tileQ: number;
  readonly tileR: number;
  readonly position: number;
  readonly freshnessStatus: string;
  readonly qualityFindingCount: number;
}

export interface HiveCellWriteStrategy {
  readonly batchSize: number;
  readonly encoding: 'json' | 'values';
}

export const baselineHiveCellWriteStrategy: HiveCellWriteStrategy = Object.freeze<HiveCellWriteStrategy>({
  batchSize: 1_000,
  encoding: 'json',
});

const HIVE_CELL_INSERT_SQL = `INSERT INTO app_cognition_hive_cells (
  layout_version, row_updated_at_ms,
  cognition_id, cognitive_revision_id, title, cognition_type,
  axial_q, axial_r, tile_q, tile_r, position_seq,
  freshness_status, quality_finding_count
)`;
const HIVE_CELL_JSON_SELECT_SQL = `SELECT ?, ?,
  json_extract(value, '$.cognitionId'), json_extract(value, '$.revisionId'),
  json_extract(value, '$.title'), json_extract(value, '$.cognitionType'),
  json_extract(value, '$.q'), json_extract(value, '$.r'),
  json_extract(value, '$.tileQ'), json_extract(value, '$.tileR'),
  json_extract(value, '$.position'),
  json_extract(value, '$.freshnessStatus'), json_extract(value, '$.qualityFindingCount')
FROM json_each(?) WHERE 1`;
const HIVE_CELL_CONFLICT_SQL = `ON CONFLICT(cognition_id) DO UPDATE SET
  cognitive_revision_id=excluded.cognitive_revision_id, title=excluded.title,
  cognition_type=excluded.cognition_type, layout_version=excluded.layout_version,
  row_updated_at_ms=excluded.row_updated_at_ms,
  freshness_status=excluded.freshness_status,
  quality_finding_count=excluded.quality_finding_count`;

interface HiveCellViewportQuery {
  readonly sql: string;
  readonly parameters: readonly number[];
}

export function hiveCellViewportQuery(input: {
  readonly minTileQ: number;
  readonly maxTileQ: number;
  readonly minTileR: number;
  readonly maxTileR: number;
  readonly limit: number;
}): HiveCellViewportQuery {
  const qExact = input.minTileQ === input.maxTileQ;
  const rExact = input.minTileR === input.maxTileR;
  return {
    sql: `SELECT cognition_id AS cognitionId,
                 cognitive_revision_id AS cognitiveRevisionId,
                 title, cognition_type AS cognitionType,
                 axial_q AS axialQ, axial_r AS axialR,
                 tile_q AS tileQ, tile_r AS tileR,
                 layout_version AS layoutVersion,
                 freshness_status AS freshnessStatus,
                 quality_finding_count AS qualityFindingCount
          FROM app_cognition_hive_cells
          WHERE tile_q ${qExact ? '= ?' : 'BETWEEN ? AND ?'}
            AND tile_r ${rExact ? '= ?' : 'BETWEEN ? AND ?'}
          ORDER BY tile_q, tile_r, cognition_id LIMIT ?`,
    parameters: [
      input.minTileQ,
      ...(qExact ? [] : [input.maxTileQ]),
      input.minTileR,
      ...(rExact ? [] : [input.maxTileR]),
      Math.min(input.limit, HIVE_CELL_LIMIT),
    ],
  };
}

export const HIVE_VIEWPORT_EDGES_SQL = `WITH
  selected(cognition_id) AS MATERIALIZED (
    SELECT CAST(value AS TEXT) FROM json_each(?)
  ),
  forward AS (
    SELECT edge.relation_id, edge.cognition_id, edge.related_cognition_id, edge.relation_type
    FROM selected
    CROSS JOIN app_cognition_hive_edges AS edge INDEXED BY app_cognition_hive_edges_from
      ON edge.cognition_id = selected.cognition_id
    ORDER BY edge.relation_id
    LIMIT ?
  ),
  reverse AS (
    SELECT edge.relation_id, edge.cognition_id, edge.related_cognition_id, edge.relation_type
    FROM selected
    CROSS JOIN app_cognition_hive_edges AS edge INDEXED BY app_cognition_hive_edges_to
      ON edge.related_cognition_id = selected.cognition_id
    WHERE NOT EXISTS (
      SELECT 1 FROM selected AS source WHERE source.cognition_id = edge.cognition_id
    )
    ORDER BY edge.relation_id
    LIMIT ?
  ),
  viewport_edges AS (
    SELECT * FROM forward
    UNION ALL
    SELECT * FROM reverse
  )
  SELECT edge.relation_id, edge.cognition_id, edge.related_cognition_id, edge.relation_type,
         source.axial_q AS source_q, source.axial_r AS source_r,
         target.axial_q AS target_q, target.axial_r AS target_r
  FROM viewport_edges AS edge
  JOIN app_cognition_hive_cells AS source ON source.cognition_id = edge.cognition_id
  JOIN app_cognition_hive_cells AS target ON target.cognition_id = edge.related_cognition_id
  ORDER BY edge.relation_id LIMIT ?`;

function shortTitle(statement: string): string {
  const trimmed = statement.normalize('NFC').trim();
  const compact = /\s{2,}|[^\S ]/u.test(trimmed) ? trimmed.replaceAll(/\s+/gu, ' ') : trimmed;
  if (compact.length === 0) throw new Error('HIVE_CELL_TITLE_EMPTY');
  // A string with at most 120 UTF-16 code units cannot exceed 120 Unicode
  // scalars. Avoid allocating a scalar array for the overwhelmingly common
  // short-title path; long strings still truncate by scalar, never code unit.
  if (compact.length <= 120) return compact;
  const scalars = [...compact];
  return scalars.length <= 120 ? compact : `${scalars.slice(0, 117).join('')}…`;
}

/** Rebuildable global Hive display projection; Cognition remains graph truth. */
export class CognitionHiveReadModel {
  private readonly cellWrite: HiveCellWriteStrategy;

  constructor(
    private readonly db: SqliteDatabase,
    cellWrite: HiveCellWriteStrategy = baselineHiveCellWriteStrategy,
  ) {
    if (
      !Number.isSafeInteger(cellWrite.batchSize) ||
      cellWrite.batchSize < 1 ||
      (cellWrite.encoding !== 'json' && cellWrite.encoding !== 'values') ||
      (cellWrite.encoding === 'values' && cellWrite.batchSize > HIVE_VALUES_MAX_BATCH_SIZE)
    ) {
      throw new Error('HIVE_CELL_WRITE_STRATEGY_INVALID');
    }
    this.cellWrite = Object.freeze({ ...cellWrite });
  }

  /** Expand one immutable cognition operation into the canonical heads it changed. */
  applyCognitionOperations(operationIds: readonly string[], nowMs = Date.now()): void {
    const ids = [...new Set(operationIds)];
    if (ids.length === 0) return;
    const rows = this.db.all<{ cognition_id: string }>(
      `SELECT DISTINCT revision.cognition_id
       FROM json_each(?) AS selected
       JOIN cg_revisions AS revision
         ON revision.created_by_operation_id = CAST(selected.value AS TEXT)`,
      JSON.stringify(ids),
    );
    this.applyCognitions(
      rows.map((row) => row.cognition_id),
      nowMs,
    );
  }

  applyCognitions(cognitionIds: readonly string[], nowMs = Date.now()): void {
    const ids = [...new Set(cognitionIds)];
    if (ids.length === 0) return;
    const payload = JSON.stringify(ids);
    const current = this.db.all<CurrentCognitionRow>(
      `WITH selected(cognition_id) AS MATERIALIZED (
         SELECT CAST(value AS TEXT) FROM json_each(?)
       )
       SELECT cognition.cognition_id, revision.cognitive_revision_id,
              revision.statement, revision.cognition_type, cell.position_seq,
              COALESCE(quality.open_finding_count, 0) AS open_finding_count,
              quality.first_active_from_ms, quality.first_temporal_review_at_ms
       FROM selected
       JOIN cg_cognitions AS cognition ON cognition.cognition_id = selected.cognition_id
       JOIN cg_revisions AS revision ON revision.cognitive_revision_id = cognition.current_revision_id
       LEFT JOIN app_cognition_hive_cells AS cell ON cell.cognition_id = cognition.cognition_id
       LEFT JOIN cg_quality_cognition_summary AS quality
         ON quality.cognition_id = cognition.cognition_id
       WHERE cognition.lifecycle_state = 'ACTIVE' AND revision.lifecycle_state = 'ACTIVE'`,
      payload,
    );
    const currentById = new Map<string, CurrentCognitionRow>();
    for (const row of current) currentById.set(row.cognition_id, row);
    const missing: string[] = [];
    const newIds: string[] = [];
    for (const id of ids) {
      const row = currentById.get(id);
      if (row === undefined) missing.push(id);
      else if (row.position_seq === null) newIds.push(id);
    }
    if (missing.length > 0) {
      this.db.run(
        `DELETE FROM app_cognition_hive_cells
         WHERE cognition_id IN (SELECT CAST(value AS TEXT) FROM json_each(?))`,
        JSON.stringify(missing),
      );
    }

    // Receipt watermark order, not the current scheduler batch size, owns the
    // stable append order. Full rebuilds reset the layout epoch in migration/
    // restore; incremental projection never moves an existing cell.
    const layout =
      newIds.length > 0
        ? this.db.get<{ layout_version: number; first_position: number }>(
            `UPDATE app_cognition_hive_layout_meta
         SET next_position_seq = next_position_seq + ?, updated_at_ms = ?
         WHERE metadata_id = 1
         RETURNING layout_version, next_position_seq - ? AS first_position`,
            newIds.length,
            nowMs,
            newIds.length,
          )
        : this.db.get<{ layout_version: number; first_position: number }>(
            `SELECT layout_version, next_position_seq AS first_position
         FROM app_cognition_hive_layout_meta WHERE metadata_id = 1`,
          );
    if (layout === undefined) throw new Error('HIVE_LAYOUT_STATE_CORRUPT');
    for (const [index, id] of newIds.entries()) {
      currentById.get(id)!.position_seq = layout.first_position + index;
    }

    this.writeCells(current, layout.layout_version, nowMs, newIds.length === current.length);
  }

  private writeCells(rows: readonly CurrentCognitionRow[], layoutVersion: number, nowMs: number, allRowsNew: boolean): void {
    for (let offset = 0; offset < rows.length; offset += this.cellWrite.batchSize) {
      const end = Math.min(offset + this.cellWrite.batchSize, rows.length);
      if (this.cellWrite.encoding === 'json') {
        const batch: HiveCellProjectionRow[] = [];
        for (let index = offset; index < end; index += 1) {
          const row = rows[index]!;
          const position = row.position_seq;
          if (position === null) throw new Error('HIVE_LAYOUT_STATE_CORRUPT');
          const coordinate = hiveCoordinateForPosition(position);
          batch.push({
            cognitionId: row.cognition_id,
            revisionId: row.cognitive_revision_id,
            title: shortTitle(row.statement),
            cognitionType: row.cognition_type,
            q: coordinate.q,
            r: coordinate.r,
            tileQ: Math.floor(coordinate.q / TILE_SIZE),
            tileR: Math.floor(coordinate.r / TILE_SIZE),
            position,
            freshnessStatus: cognitionFreshness(
              {
                openFindingCount: row.open_finding_count,
                firstActiveFromMs: row.first_active_from_ms,
                firstTemporalReviewAtMs: row.first_temporal_review_at_ms,
              },
              nowMs,
            ),
            qualityFindingCount: row.open_finding_count,
          });
        }
        this.db.run(`${HIVE_CELL_INSERT_SQL}\n${HIVE_CELL_JSON_SELECT_SQL}\n${HIVE_CELL_CONFLICT_SQL}`, layoutVersion, nowMs, JSON.stringify(batch));
        continue;
      }
      const values = HIVE_CELL_VALUES_ROW + `, ${HIVE_CELL_VALUES_ROW}`.repeat(end - offset - 1);
      const parameters = new Array<SqliteValue>((end - offset) * HIVE_CELL_COLUMN_COUNT);
      let parameterIndex = 0;
      for (let index = offset; index < end; index += 1) {
        const row = rows[index]!;
        const position = row.position_seq;
        if (position === null) throw new Error('HIVE_LAYOUT_STATE_CORRUPT');
        const coordinate = hiveCoordinateForPosition(position);
        parameters[parameterIndex++] = layoutVersion;
        parameters[parameterIndex++] = nowMs;
        parameters[parameterIndex++] = row.cognition_id;
        parameters[parameterIndex++] = row.cognitive_revision_id;
        parameters[parameterIndex++] = shortTitle(row.statement);
        parameters[parameterIndex++] = row.cognition_type;
        parameters[parameterIndex++] = coordinate.q;
        parameters[parameterIndex++] = coordinate.r;
        parameters[parameterIndex++] = Math.floor(coordinate.q / TILE_SIZE);
        parameters[parameterIndex++] = Math.floor(coordinate.r / TILE_SIZE);
        parameters[parameterIndex++] = position;
        parameters[parameterIndex++] = cognitionFreshness(
          {
            openFindingCount: row.open_finding_count,
            firstActiveFromMs: row.first_active_from_ms,
            firstTemporalReviewAtMs: row.first_temporal_review_at_ms,
          },
          nowMs,
        );
        parameters[parameterIndex++] = row.open_finding_count;
      }
      this.db.run(`${HIVE_CELL_INSERT_SQL}\nVALUES ${values}${allRowsNew ? '' : `\n${HIVE_CELL_CONFLICT_SQL}`}`, ...parameters);
    }
  }

  /** Applies accepted revision relations independently from cell changes. */
  applyRelations(relationIds: readonly string[]): void {
    const ids = [...new Set(relationIds)];
    if (ids.length === 0) return;
    const payload = JSON.stringify(ids);
    this.db.run(
      `DELETE FROM app_cognition_hive_edges
       WHERE relation_id IN (SELECT CAST(value AS TEXT) FROM json_each(?))`,
      payload,
    );
    this.db.run(
      `INSERT INTO app_cognition_hive_edges (
         relation_id, cognition_id, related_cognition_id, relation_type
       )
       SELECT relation.relation_id, source.cognition_id,
              target.cognition_id, relation.relation_type
       FROM json_each(?) AS selected
       JOIN cg_relations AS relation
         ON relation.relation_id = CAST(selected.value AS TEXT)
        AND relation.lifecycle_state = 'ACTIVE'
       JOIN cg_revisions AS source
         ON source.cognitive_revision_id = relation.from_revision_id
        AND source.lifecycle_state = 'ACTIVE'
       JOIN cg_revisions AS target
         ON target.cognitive_revision_id = relation.to_revision_id
        AND target.lifecycle_state = 'ACTIVE'
       JOIN cg_cognitions AS source_owner
         ON source_owner.cognition_id = source.cognition_id
        AND source_owner.current_revision_id = source.cognitive_revision_id
        AND source_owner.lifecycle_state = 'ACTIVE'
       JOIN cg_cognitions AS target_owner
         ON target_owner.cognition_id = target.cognition_id
        AND target_owner.current_revision_id = target.cognitive_revision_id
        AND target_owner.lifecycle_state = 'ACTIVE'
       JOIN app_cognition_hive_cells AS source_cell
         ON source_cell.cognition_id = source.cognition_id
       JOIN app_cognition_hive_cells AS target_cell
         ON target_cell.cognition_id = target.cognition_id`,
      payload,
    );
  }

  tile(input: { minTileQ: number; maxTileQ: number; minTileR: number; maxTileR: number; limit: number; edgeLimit?: number }): HiveTile {
    const layoutVersion =
      this.db.get<{ layout_version: number }>('SELECT layout_version FROM app_cognition_hive_layout_meta WHERE metadata_id = 1')?.layout_version ?? 1;
    const viewport = hiveCellViewportQuery(input);
    const cells = this.db.all<HiveCell>(viewport.sql, ...viewport.parameters);
    const requestedEdgeLimit = Math.min(input.edgeLimit ?? HIVE_EDGE_LIMIT, HIVE_EDGE_LIMIT);
    if (cells.length === 0)
      return {
        layoutVersion,
        cells,
        edges: [],
        edgeWindow: {
          requestedLimit: requestedEdgeLimit,
          returnedCount: 0,
          hasMore: false,
          pathsOmitted: false,
          omissionReasons: [],
        },
      };
    const selected = new Set(cells.map((cell) => cell.cognitionId));
    const payload = JSON.stringify([...selected]);
    const probeEdgeLimit = requestedEdgeLimit + 1;
    const rows = this.db.all<EdgeViewportRow>(HIVE_VIEWPORT_EDGES_SQL, payload, probeEdgeLimit, probeEdgeLimit, probeEdgeLimit);
    const externalIds = new Set<string>();
    const edges: HiveEdge[] = [];
    const omissionReasons = new Set<HiveEdgeOmissionReason>();
    let pathPoints = 0;
    let hasMore = rows.length > requestedEdgeLimit;
    let pathsOmitted = false;
    const endpointCounts = new Map<string, number>();
    for (const row of rows) {
      endpointCounts.set(row.cognition_id, (endpointCounts.get(row.cognition_id) ?? 0) + 1);
      endpointCounts.set(row.related_cognition_id, (endpointCounts.get(row.related_cognition_id) ?? 0) + 1);
    }
    const highFanout = hasMore && [...endpointCounts.values()].some((count) => count > requestedEdgeLimit);
    if (hasMore) omissionReasons.add(highFanout ? 'HIGH_FANOUT_SUMMARY' : 'EDGE_LIMIT');
    const includePaths = !highFanout;
    if (!includePaths) pathsOmitted = true;
    const visibleRows = rows.slice(0, requestedEdgeLimit);
    for (const row of visibleRows) {
      const external = selected.has(row.cognition_id) ? row.related_cognition_id : row.cognition_id;
      if (!selected.has(external) && !externalIds.has(external) && externalIds.size >= HIVE_EXTERNAL_LIMIT) {
        hasMore = true;
        omissionReasons.add('EXTERNAL_ENDPOINT_BUDGET');
        continue;
      }
      const candidatePath = includePaths
        ? shortestHivePath({ q: row.source_q, r: row.source_r }, { q: row.target_q, r: row.target_r }, HIVE_EDGE_PATH_LIMIT)
        : undefined;
      const path = candidatePath !== undefined && pathPoints + candidatePath.length <= HIVE_TOTAL_PATH_LIMIT ? candidatePath : undefined;
      if (candidatePath !== undefined && path === undefined) {
        pathsOmitted = true;
        omissionReasons.add('PATH_POINT_BUDGET');
      }
      pathPoints += path?.length ?? 0;
      if (!selected.has(external)) externalIds.add(external);
      edges.push({
        relationId: row.relation_id,
        cognitionId: row.cognition_id,
        relatedCognitionId: row.related_cognition_id,
        relation: row.relation_type,
        axialQ: row.source_q,
        axialR: row.source_r,
        relatedAxialQ: row.target_q,
        relatedAxialR: row.target_r,
        ...(path === undefined
          ? {}
          : {
              path: path.map((point) => ({ axialQ: point.q, axialR: point.r })),
            }),
      });
    }
    return {
      layoutVersion,
      cells,
      edges,
      edgeWindow: {
        requestedLimit: requestedEdgeLimit,
        returnedCount: edges.length,
        hasMore,
        pathsOmitted,
        omissionReasons: [...omissionReasons],
      },
    };
  }

  list(input: { limit: number; cursor: string | null; cognitionType: string | null }): HiveCell[] {
    const predicates: string[] = [];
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
    return this.db.all<HiveCell>(
      `SELECT cognition_id AS cognitionId,
              cognitive_revision_id AS cognitiveRevisionId,
              title, cognition_type AS cognitionType,
              axial_q AS axialQ, axial_r AS axialR,
              tile_q AS tileQ, tile_r AS tileR,
              layout_version AS layoutVersion,
              freshness_status AS freshnessStatus,
              quality_finding_count AS qualityFindingCount
       FROM app_cognition_hive_cells
       ${predicates.length === 0 ? '' : `WHERE ${predicates.join(' AND ')}`}
       ORDER BY cognition_id LIMIT ?`,
      ...parameters,
    );
  }

  cell(cognitionId: string): HiveCell | null {
    return this.cellsByIds([cognitionId])[0] ?? null;
  }

  private cellsByIds(ids: readonly string[]): HiveCell[] {
    if (ids.length === 0) return [];
    return this.db.all<HiveCell>(
      `SELECT cognition_id AS cognitionId,
              cognitive_revision_id AS cognitiveRevisionId,
              title, cognition_type AS cognitionType,
              axial_q AS axialQ, axial_r AS axialR,
              tile_q AS tileQ, tile_r AS tileR,
              layout_version AS layoutVersion,
              freshness_status AS freshnessStatus,
              quality_finding_count AS qualityFindingCount
       FROM app_cognition_hive_cells
       WHERE cognition_id IN (SELECT CAST(value AS TEXT) FROM json_each(?))
       ORDER BY cognition_id`,
      JSON.stringify(ids),
    );
  }
}
