import type { SqliteDatabase } from '../../adapters/sqlite/database.js';
import type {
  CognitionMocCollectionRelation,
  CognitionMocMembership,
  CognitionMocNode,
  CognitionMocNodeDetail,
  CognitionMocNodePage,
} from './read-model-contract.js';
import { COGNITION_MOC_CURSOR_MAX_CHARS, COGNITION_MOC_PAGE_LIMIT_MAX } from './read-model-contract.js';

type MocNodeKind = CognitionMocNode['nodeKind'];
type MocRelatedView = 'MEMBERSHIPS' | 'COLLECTION_RELATIONS';

interface NodeCursor {
  readonly version: 1;
  readonly highSeq: number;
  readonly afterSeq: number;
}

interface RelatedCursor extends NodeCursor {
  readonly nodeKind: MocNodeKind;
  readonly nodeId: string;
  readonly view: MocRelatedView;
}

interface MocNodeRow {
  page_seq: number;
  node_kind: MocNodeKind;
  node_id: string;
  display_name: string;
  state: string | null;
  direct_cognition_count: number;
  updated_at_ms: number;
}

const NODE_COLUMNS = `node.page_seq, node.node_kind, node.node_id, node.display_name,
  node.state, node.direct_cognition_count, node.updated_at_ms`;

export class CognitionMocCursorInvalid extends Error {
  readonly code = 'COGNITION_MOC_CURSOR_INVALID';

  constructor() {
    super('The cognition map cursor is invalid');
    this.name = 'CognitionMocCursorInvalid';
  }
}

function encodeCursor(cursor: NodeCursor | RelatedCursor): string {
  return Buffer.from(JSON.stringify(cursor), 'utf8').toString('base64url');
}

function parseCursor(value: string): unknown {
  if (Buffer.byteLength(value, 'utf8') > COGNITION_MOC_CURSOR_MAX_CHARS) {
    throw new CognitionMocCursorInvalid();
  }
  try {
    const bytes = Buffer.from(value, 'base64url');
    if (bytes.toString('base64url') !== value) throw new CognitionMocCursorInvalid();
    return JSON.parse(bytes.toString('utf8'));
  } catch (error) {
    if (error instanceof CognitionMocCursorInvalid) throw error;
    throw new CognitionMocCursorInvalid();
  }
}

function isSequence(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 0;
}

function cursorObject(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new CognitionMocCursorInvalid();
  }
  return value as Record<string, unknown>;
}

function decodeNodeCursor(value: string | null): NodeCursor | null {
  if (value === null) return null;
  const cursor = cursorObject(parseCursor(value));
  if (cursor.version !== 1 || !isSequence(cursor.highSeq) || !isSequence(cursor.afterSeq) || cursor.afterSeq > cursor.highSeq) {
    throw new CognitionMocCursorInvalid();
  }
  return { version: 1, highSeq: cursor.highSeq, afterSeq: cursor.afterSeq };
}

function decodeRelatedCursor(value: string | null, nodeKind: MocNodeKind, nodeId: string, view: MocRelatedView): RelatedCursor | null {
  if (value === null) return null;
  const cursor = cursorObject(parseCursor(value));
  if (
    cursor.version !== 1 ||
    !isSequence(cursor.highSeq) ||
    !isSequence(cursor.afterSeq) ||
    cursor.afterSeq > cursor.highSeq ||
    cursor.nodeKind !== nodeKind ||
    cursor.nodeId !== nodeId ||
    cursor.view !== view
  ) {
    throw new CognitionMocCursorInvalid();
  }
  return { version: 1, highSeq: cursor.highSeq, afterSeq: cursor.afterSeq, nodeKind, nodeId, view };
}

function nodeFromRow(row: MocNodeRow): CognitionMocNode {
  return {
    nodeKind: row.node_kind,
    nodeId: row.node_id,
    displayName: row.display_name,
    state: row.state,
    directCognitionCount: row.direct_cognition_count,
    updatedAtMs: row.updated_at_ms,
  };
}

function requireLimit(limit: number): void {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > COGNITION_MOC_PAGE_LIMIT_MAX) {
    throw new CognitionMocCursorInvalid();
  }
}

/** Rebuildable Topic/Collection map projection; Cognition organization remains truth. */
export class CognitionMocReadModel {
  constructor(private readonly db: SqliteDatabase) {}

  applyTopics(topicIds: readonly string[]): void {
    const ids = [...new Set(topicIds)];
    if (ids.length === 0) return;
    const payload = JSON.stringify(ids);
    this.db.run(
      `DELETE FROM app_cognition_moc_memberships
       WHERE node_kind='TOPIC'
         AND node_id IN (SELECT CAST(value AS TEXT) FROM json_each(?))
         AND NOT EXISTS (
           SELECT 1 FROM cg_topic_memberships AS source
           WHERE source.topic_id=app_cognition_moc_memberships.node_id
             AND source.cognition_id=app_cognition_moc_memberships.cognition_id
         )`,
      payload,
    );
    this.db.run(
      `DELETE FROM app_cognition_moc_nodes
       WHERE node_kind='TOPIC'
         AND node_id IN (SELECT CAST(value AS TEXT) FROM json_each(?))
         AND NOT EXISTS (
           SELECT 1 FROM cg_topics AS source WHERE source.topic_id=app_cognition_moc_nodes.node_id
         )`,
      payload,
    );
    this.db.run(
      `INSERT INTO app_cognition_moc_nodes (node_kind, node_id, display_name, state, updated_at_ms)
       SELECT 'TOPIC', topic.topic_id, topic.display_name, topic.state, topic.updated_at_ms
       FROM json_each(?) AS selected
       JOIN cg_topics AS topic ON topic.topic_id=CAST(selected.value AS TEXT)
       ON CONFLICT(node_kind, node_id) DO UPDATE SET
         display_name=excluded.display_name, state=excluded.state,
         updated_at_ms=excluded.updated_at_ms`,
      payload,
    );
    this.db.run(
      `INSERT INTO app_cognition_moc_memberships (node_kind, node_id, cognition_id)
       SELECT 'TOPIC', source.topic_id, source.cognition_id
       FROM json_each(?) AS selected
       JOIN cg_topic_memberships AS source ON source.topic_id=CAST(selected.value AS TEXT)
       ON CONFLICT(node_kind, node_id, cognition_id) DO NOTHING`,
      payload,
    );
    this.refreshNodeCounts('TOPIC', ids);
  }

  applyCollections(collectionIds: readonly string[]): void {
    const ids = [...new Set(collectionIds)];
    if (ids.length === 0) return;
    const payload = JSON.stringify(ids);
    this.db.run(
      `DELETE FROM app_cognition_moc_edges
       WHERE (parent_collection_id IN (SELECT CAST(value AS TEXT) FROM json_each(?))
          OR child_collection_id IN (SELECT CAST(value AS TEXT) FROM json_each(?)))
         AND NOT EXISTS (
           SELECT 1 FROM cg_collection_edges AS source
           WHERE source.parent_collection_id=app_cognition_moc_edges.parent_collection_id
             AND source.child_collection_id=app_cognition_moc_edges.child_collection_id
         )`,
      payload,
      payload,
    );
    this.db.run(
      `DELETE FROM app_cognition_moc_memberships
       WHERE node_kind='COLLECTION'
         AND node_id IN (SELECT CAST(value AS TEXT) FROM json_each(?))
         AND NOT EXISTS (
           SELECT 1 FROM cg_collection_items AS source
           WHERE source.collection_id=app_cognition_moc_memberships.node_id
             AND source.cognition_id=app_cognition_moc_memberships.cognition_id
         )`,
      payload,
    );
    this.db.run(
      `DELETE FROM app_cognition_moc_nodes
       WHERE node_kind='COLLECTION'
         AND node_id IN (SELECT CAST(value AS TEXT) FROM json_each(?))
         AND NOT EXISTS (
           SELECT 1 FROM cg_collections AS source
           WHERE source.collection_id=app_cognition_moc_nodes.node_id
         )`,
      payload,
    );
    this.db.run(
      `INSERT INTO app_cognition_moc_nodes (node_kind, node_id, display_name, state, updated_at_ms)
       SELECT 'COLLECTION', source.collection_id, source.display_name, NULL, source.updated_at_ms
       FROM json_each(?) AS selected
       JOIN cg_collections AS source ON source.collection_id=CAST(selected.value AS TEXT)
       ON CONFLICT(node_kind, node_id) DO UPDATE SET
         display_name=excluded.display_name, state=NULL, updated_at_ms=excluded.updated_at_ms`,
      payload,
    );
    this.db.run(
      `INSERT INTO app_cognition_moc_memberships (node_kind, node_id, cognition_id)
       SELECT 'COLLECTION', source.collection_id, source.cognition_id
       FROM json_each(?) AS selected
       JOIN cg_collection_items AS source ON source.collection_id=CAST(selected.value AS TEXT)
       ON CONFLICT(node_kind, node_id, cognition_id) DO NOTHING`,
      payload,
    );
    this.db.run(
      `INSERT INTO app_cognition_moc_edges (parent_collection_id, child_collection_id)
       SELECT source.parent_collection_id, source.child_collection_id
       FROM cg_collection_edges AS source
       WHERE source.parent_collection_id IN (SELECT CAST(value AS TEXT) FROM json_each(?))
          OR source.child_collection_id IN (SELECT CAST(value AS TEXT) FROM json_each(?))
       ON CONFLICT(parent_collection_id, child_collection_id) DO NOTHING`,
      payload,
      payload,
    );
    this.refreshNodeCounts('COLLECTION', ids);
  }

  applyCognitionVisibility(cognitionIds: readonly string[]): void {
    const ids = [...new Set(cognitionIds)];
    if (ids.length === 0) return;
    const nodes = this.db.all<{ node_kind: MocNodeKind; node_id: string }>(
      `SELECT DISTINCT node_kind, node_id FROM app_cognition_moc_memberships
       WHERE cognition_id IN (SELECT CAST(value AS TEXT) FROM json_each(?))`,
      JSON.stringify(ids),
    );
    for (const nodeKind of ['TOPIC', 'COLLECTION'] as const) {
      this.refreshNodeCounts(
        nodeKind,
        nodes.filter((node) => node.node_kind === nodeKind).map((node) => node.node_id),
      );
    }
  }

  nodes(input: { readonly limit: number; readonly cursor: string | null }): CognitionMocNodePage {
    requireLimit(input.limit);
    const cursor = decodeNodeCursor(input.cursor);
    const currentHighSeq = this.db.get<{ high: number }>('SELECT COALESCE(MAX(page_seq), 0) AS high FROM app_cognition_moc_nodes')!.high;
    if (cursor !== null && cursor.highSeq > currentHighSeq) throw new CognitionMocCursorInvalid();
    const highSeq = cursor?.highSeq ?? currentHighSeq;
    const afterSeq = cursor?.afterSeq ?? 0;
    const rows = this.db.all<MocNodeRow>(
      `SELECT ${NODE_COLUMNS}
       FROM app_cognition_moc_nodes AS node
       WHERE node.page_seq > ? AND node.page_seq <= ?
       ORDER BY node.page_seq LIMIT ?`,
      afterSeq,
      highSeq,
      input.limit + 1,
    );
    const visible = rows.slice(0, input.limit);
    return {
      nodes: visible.map(nodeFromRow),
      nextCursor: rows.length > input.limit ? encodeCursor({ version: 1, highSeq, afterSeq: visible.at(-1)!.page_seq }) : null,
    };
  }

  detail(input: {
    readonly nodeKind: MocNodeKind;
    readonly nodeId: string;
    readonly limit: number;
    readonly membershipCursor: string | null;
    readonly collectionRelationCursor: string | null;
  }): CognitionMocNodeDetail | null {
    requireLimit(input.limit);
    const node = this.node(input.nodeKind, input.nodeId);
    if (node === null) return null;
    const memberships = this.memberships(input, input.limit);
    const collectionRelations = input.nodeKind === 'COLLECTION' ? this.collectionRelations(input, input.limit) : { rows: [], nextCursor: null };
    return { node, memberships, collectionRelations };
  }

  private node(nodeKind: MocNodeKind, nodeId: string): CognitionMocNode | null {
    const row = this.db.get<MocNodeRow>(
      `SELECT ${NODE_COLUMNS}
       FROM app_cognition_moc_nodes AS node
       WHERE node.node_kind=? AND node.node_id=?`,
      nodeKind,
      nodeId,
    );
    return row === undefined ? null : nodeFromRow(row);
  }

  private refreshNodeCounts(nodeKind: MocNodeKind, nodeIds: readonly string[]): void {
    const ids = [...new Set(nodeIds)];
    if (ids.length === 0) return;
    this.db.run(
      `UPDATE app_cognition_moc_nodes AS node
       SET direct_cognition_count = (
         SELECT COUNT(*) FROM app_cognition_moc_memberships AS membership
         JOIN app_cognition_hive_cells AS cell ON cell.cognition_id=membership.cognition_id
         WHERE membership.node_kind=node.node_kind AND membership.node_id=node.node_id
       )
       WHERE node.node_kind=?
         AND node.node_id IN (SELECT CAST(value AS TEXT) FROM json_each(?))`,
      nodeKind,
      JSON.stringify(ids),
    );
  }

  private memberships(
    input: {
      readonly nodeKind: MocNodeKind;
      readonly nodeId: string;
      readonly membershipCursor: string | null;
    },
    limit: number,
  ): CognitionMocNodeDetail['memberships'] {
    const cursor = decodeRelatedCursor(input.membershipCursor, input.nodeKind, input.nodeId, 'MEMBERSHIPS');
    const currentHighSeq = this.db.get<{ high: number }>(
      `SELECT COALESCE(MAX(membership_seq), 0) AS high
       FROM app_cognition_moc_memberships WHERE node_kind=? AND node_id=?`,
      input.nodeKind,
      input.nodeId,
    )!.high;
    if (cursor !== null && cursor.highSeq > currentHighSeq) throw new CognitionMocCursorInvalid();
    const highSeq = cursor?.highSeq ?? currentHighSeq;
    const rows = this.db.all<CognitionMocMembership & { membershipSeq: number }>(
      `SELECT membership.membership_seq AS membershipSeq,
              cell.cognition_id AS cognitionId, cell.title,
              cell.cognition_type AS cognitionType,
              cell.freshness_status AS freshnessStatus
       FROM app_cognition_moc_memberships AS membership
       JOIN app_cognition_hive_cells AS cell ON cell.cognition_id=membership.cognition_id
       WHERE membership.node_kind=? AND membership.node_id=?
         AND membership.membership_seq > ? AND membership.membership_seq <= ?
       ORDER BY membership.membership_seq LIMIT ?`,
      input.nodeKind,
      input.nodeId,
      cursor?.afterSeq ?? 0,
      highSeq,
      limit + 1,
    );
    const visible = rows.slice(0, limit);
    return {
      rows: visible.map(({ membershipSeq: _, ...membership }) => membership),
      nextCursor:
        rows.length > limit
          ? encodeCursor({
              version: 1,
              nodeKind: input.nodeKind,
              nodeId: input.nodeId,
              view: 'MEMBERSHIPS',
              highSeq,
              afterSeq: visible.at(-1)!.membershipSeq,
            })
          : null,
    };
  }

  private collectionRelations(
    input: {
      readonly nodeKind: MocNodeKind;
      readonly nodeId: string;
      readonly collectionRelationCursor: string | null;
    },
    limit: number,
  ): CognitionMocNodeDetail['collectionRelations'] {
    const cursor = decodeRelatedCursor(input.collectionRelationCursor, input.nodeKind, input.nodeId, 'COLLECTION_RELATIONS');
    const currentHighSeq = this.db.get<{ high: number }>(
      `SELECT MAX(high) AS high FROM (
         SELECT COALESCE(MAX(edge_seq), 0) AS high
         FROM app_cognition_moc_edges INDEXED BY app_cognition_moc_edges_parent
         WHERE parent_collection_id=?
         UNION ALL
         SELECT COALESCE(MAX(edge_seq), 0) AS high
         FROM app_cognition_moc_edges INDEXED BY app_cognition_moc_edges_child
         WHERE child_collection_id=?
       )`,
      input.nodeId,
      input.nodeId,
    )!.high;
    if (cursor !== null && cursor.highSeq > currentHighSeq) throw new CognitionMocCursorInvalid();
    const highSeq = cursor?.highSeq ?? currentHighSeq;
    const rows = this.db.all<CognitionMocCollectionRelation & { edgeSeq: number }>(
      `WITH related AS (
         SELECT edge.edge_seq AS edgeSeq, 'CHILD' AS direction,
                child.node_id AS collectionId, child.display_name AS displayName
         FROM app_cognition_moc_edges AS edge INDEXED BY app_cognition_moc_edges_parent
         JOIN app_cognition_moc_nodes AS child
           ON child.node_kind='COLLECTION' AND child.node_id=edge.child_collection_id
         WHERE edge.parent_collection_id=? AND edge.edge_seq > ? AND edge.edge_seq <= ?
         UNION ALL
         SELECT edge.edge_seq AS edgeSeq, 'PARENT' AS direction,
                parent.node_id AS collectionId, parent.display_name AS displayName
         FROM app_cognition_moc_edges AS edge INDEXED BY app_cognition_moc_edges_child
         JOIN app_cognition_moc_nodes AS parent
           ON parent.node_kind='COLLECTION' AND parent.node_id=edge.parent_collection_id
         WHERE edge.child_collection_id=? AND edge.edge_seq > ? AND edge.edge_seq <= ?
       )
       SELECT edgeSeq, direction, collectionId, displayName
       FROM related ORDER BY edgeSeq LIMIT ?`,
      input.nodeId,
      cursor?.afterSeq ?? 0,
      highSeq,
      input.nodeId,
      cursor?.afterSeq ?? 0,
      highSeq,
      limit + 1,
    );
    const visible = rows.slice(0, limit);
    return {
      rows: visible.map(({ edgeSeq: _, ...relation }) => relation),
      nextCursor:
        rows.length > limit
          ? encodeCursor({
              version: 1,
              nodeKind: input.nodeKind,
              nodeId: input.nodeId,
              view: 'COLLECTION_RELATIONS',
              highSeq,
              afterSeq: visible.at(-1)!.edgeSeq,
            })
          : null,
    };
  }
}
