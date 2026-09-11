import { CognitionStateCorrupt } from '../../modules/cognition/cognition-contract.js';
import type {
  CognitionCollection,
  CognitionDeliveryException,
  CognitionOrganizationCreateReceipt,
  CognitionOrganizationReadPosition,
  CognitionOrganizationReadSlice,
  CognitionOrganizationRepository,
  CognitionTopic,
} from '../../modules/cognition/cognition-organization-contract.js';
import type { ReadModelStore } from '../../support/read-models/read-model-store.js';
import { advanceCognitionContextWatermark } from './cognition-owner-state.js';
import type { SqliteDatabase } from './database.js';

interface TopicRow {
  topic_id: string;
  display_name: string;
  state: CognitionTopic['state'];
  suggested_by_operation_id: string | null;
  authorized_by_user_id: string | null;
  created_at_ms: number;
  updated_at_ms: number;
}

interface TopicPageRow extends TopicRow {
  membership_seq: number;
}

interface CollectionRow {
  collection_id: string;
  display_name: string;
  authorized_by_user_id: string;
  created_at_ms: number;
  updated_at_ms: number;
}

interface CollectionPageRow extends CollectionRow {
  item_seq: number;
}

export class CognitionOrganizationStore implements CognitionOrganizationRepository {
  constructor(
    private readonly db: SqliteDatabase,
    private readonly readModels: ReadModelStore,
  ) {}

  transact<T>(operation: () => T): T {
    return this.db.transaction(operation);
  }

  advanceContextWatermark(): number {
    return advanceCognitionContextWatermark(this.db);
  }

  readCreateReceipt(idempotencyKey: string): CognitionOrganizationCreateReceipt | null {
    const row = this.db.get<{
      idempotency_key: string;
      command_kind: CognitionOrganizationCreateReceipt['commandKind'];
      payload_digest: string;
      result_object_id: string;
    }>(
      `SELECT idempotency_key, command_kind, payload_digest, result_object_id
       FROM cg_organization_create_receipts WHERE idempotency_key = ?`,
      idempotencyKey,
    );
    return row === undefined
      ? null
      : {
          idempotencyKey: row.idempotency_key,
          commandKind: row.command_kind,
          payloadDigest: row.payload_digest,
          resultObjectId: row.result_object_id,
        };
  }

  insertCreateReceipt(receipt: CognitionOrganizationCreateReceipt, createdAtMs: number): void {
    this.requireOne(
      this.db.run(
        `INSERT INTO cg_organization_create_receipts (
         idempotency_key, command_kind, payload_digest, result_object_id, created_at_ms
       ) VALUES (?, ?, ?, ?, ?)`,
        receipt.idempotencyKey,
        receipt.commandKind,
        receipt.payloadDigest,
        receipt.resultObjectId,
        createdAtMs,
      ).changes,
    );
  }

  cognitionExists(cognitionId: string): boolean {
    return (
      this.db.get(
        `SELECT 1 FROM cg_cognitions
       WHERE cognition_id = ? AND lifecycle_state = 'ACTIVE' LIMIT 1`,
        cognitionId,
      ) !== undefined
    );
  }

  agentRegistrationExists(agentRegistrationId: string): boolean {
    return this.db.get('SELECT 1 FROM uc_agent_registrations WHERE agent_registration_id = ? LIMIT 1', agentRegistrationId) !== undefined;
  }

  readOrganization(cognitionId: string, position: CognitionOrganizationReadPosition | null, pageSize: number): CognitionOrganizationReadSlice | null {
    if (!Number.isSafeInteger(pageSize) || pageSize < 1 || pageSize > 100) {
      throw new CognitionStateCorrupt();
    }
    return this.db.transaction(() => {
      if (!this.cognitionExists(cognitionId)) return null;
      const window = position ?? this.organizationHighWatermarks(cognitionId);
      const topics = this.db.all<TopicPageRow>(
        `SELECT membership.membership_seq, topic.topic_id, topic.display_name, topic.state,
                topic.suggested_by_operation_id, topic.authorized_by_user_id,
                topic.created_at_ms, topic.updated_at_ms
         FROM cg_topic_memberships AS membership
         JOIN cg_topics AS topic ON topic.topic_id = membership.topic_id
         WHERE membership.cognition_id = ?
           AND membership.membership_seq > ? AND membership.membership_seq <= ?
         ORDER BY membership.membership_seq LIMIT ?`,
        cognitionId,
        window.topicAfterSeq,
        window.topicHighSeq,
        pageSize + 1,
      );
      const collections = this.db.all<CollectionPageRow>(
        `SELECT item.item_seq, collection.collection_id, collection.display_name,
                collection.authorized_by_user_id, collection.created_at_ms,
                collection.updated_at_ms
         FROM cg_collection_items AS item
         JOIN cg_collections AS collection ON collection.collection_id = item.collection_id
         WHERE item.cognition_id = ? AND item.item_seq > ? AND item.item_seq <= ?
         ORDER BY item.item_seq LIMIT ?`,
        cognitionId,
        window.collectionAfterSeq,
        window.collectionHighSeq,
        pageSize + 1,
      );
      const deliveryExceptions = this.db.all<{
        exception_seq: number;
        agent_registration_id: string;
        decision: 'ALLOW' | 'DENY';
      }>(
        `SELECT exception_seq, agent_registration_id, decision
         FROM cg_delivery_exceptions
         WHERE cognition_id = ? AND exception_seq > ? AND exception_seq <= ?
         ORDER BY exception_seq LIMIT ?`,
        cognitionId,
        window.exceptionAfterSeq,
        window.exceptionHighSeq,
        pageSize + 1,
      );
      const topicPage = topics.slice(0, pageSize);
      const collectionPage = collections.slice(0, pageSize);
      const exceptionPage = deliveryExceptions.slice(0, pageSize);
      const hasMore = topics.length > pageSize || collections.length > pageSize || deliveryExceptions.length > pageSize;
      return {
        cognitionId,
        topics: topicPage.map(topicFromRow),
        collections: collectionPage.map(collectionFromRow),
        deliveryExceptions: exceptionPage.map((row) => ({
          agentRegistrationId: row.agent_registration_id,
          decision: row.decision,
        })),
        nextPosition: hasMore
          ? {
              topicAfterSeq: topicPage.at(-1)?.membership_seq ?? window.topicHighSeq,
              topicHighSeq: window.topicHighSeq,
              collectionAfterSeq: collectionPage.at(-1)?.item_seq ?? window.collectionHighSeq,
              collectionHighSeq: window.collectionHighSeq,
              exceptionAfterSeq: exceptionPage.at(-1)?.exception_seq ?? window.exceptionHighSeq,
              exceptionHighSeq: window.exceptionHighSeq,
            }
          : null,
      };
    });
  }

  private organizationHighWatermarks(cognitionId: string): CognitionOrganizationReadPosition {
    return {
      topicAfterSeq: 0,
      topicHighSeq: this.maxSequence('cg_topic_memberships', 'membership_seq', cognitionId),
      collectionAfterSeq: 0,
      collectionHighSeq: this.maxSequence('cg_collection_items', 'item_seq', cognitionId),
      exceptionAfterSeq: 0,
      exceptionHighSeq: this.maxSequence('cg_delivery_exceptions', 'exception_seq', cognitionId),
    };
  }

  private maxSequence(
    table: 'cg_topic_memberships' | 'cg_collection_items' | 'cg_delivery_exceptions',
    column: 'membership_seq' | 'item_seq' | 'exception_seq',
    cognitionId: string,
  ): number {
    return this.db.get<{ high: number }>(`SELECT COALESCE(MAX(${column}), 0) AS high FROM ${table} WHERE cognition_id = ?`, cognitionId)?.high ?? 0;
  }

  listTopics(afterId: string, limit: number, suggestedOnly: boolean): readonly CognitionTopic[] {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 101) throw new CognitionStateCorrupt();
    return this.db
      .all<TopicRow>(
        `SELECT topic_id, display_name, state, suggested_by_operation_id,
              authorized_by_user_id, created_at_ms, updated_at_ms
       FROM cg_topics WHERE topic_id > ? AND (? = 0 OR state = 'SUGGESTED')
       ORDER BY topic_id COLLATE BINARY LIMIT ?`,
        afterId,
        suggestedOnly ? 1 : 0,
        limit,
      )
      .map(topicFromRow);
  }

  listCollections(afterId: string, limit: number): readonly CognitionCollection[] {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 101) throw new CognitionStateCorrupt();
    return this.db
      .all<CollectionRow>(
        `SELECT collection_id, display_name, authorized_by_user_id, created_at_ms, updated_at_ms
       FROM cg_collections WHERE collection_id > ? ORDER BY collection_id COLLATE BINARY LIMIT ?`,
        afterId,
        limit,
      )
      .map(collectionFromRow);
  }

  findTopic(topicId: string): CognitionTopic | null {
    const row = this.db.get<TopicRow>(
      `SELECT topic_id, display_name, state, suggested_by_operation_id,
              authorized_by_user_id, created_at_ms, updated_at_ms
       FROM cg_topics WHERE topic_id = ?`,
      topicId,
    );
    return row === undefined ? null : topicFromRow(row);
  }

  insertTopic(topic: CognitionTopic, initialCognitionId: string | null): void {
    this.requireOne(
      this.db.run(
        `INSERT INTO cg_topics (
         topic_id, display_name, state, suggested_by_operation_id,
         authorized_by_user_id, created_at_ms, updated_at_ms
       ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
        topic.topicId,
        topic.displayName,
        topic.state,
        topic.suggestedByOperationId,
        topic.authorizedByUserId,
        topic.createdAtMs,
        topic.updatedAtMs,
      ).changes,
    );
    if (initialCognitionId !== null)
      this.requireOne(
        this.db.run(
          `INSERT INTO cg_topic_memberships (topic_id, cognition_id, created_at_ms)
       VALUES (?, ?, ?)`,
          topic.topicId,
          initialCognitionId,
          topic.createdAtMs,
        ).changes,
      );
    this.scheduleMocTopicProjection(topic.topicId, topic.updatedAtMs);
  }

  private scheduleMocTopicProjection(topicId: string, changedAtMs: number): void {
    this.readModels.recordOwnerChange({
      space: 'hive',
      ownerKind: 'MOC_TOPIC',
      ownerObjectId: topicId,
      dueAtMs: changedAtMs,
      createdAtMs: changedAtMs,
      summaryDelta: 0,
    });
  }

  confirmOrCorrectTopic(input: {
    readonly topicId: string;
    readonly displayName: string;
    readonly state: 'CONFIRMED' | 'CORRECTED';
    readonly authorizedByUserId: string;
    readonly updatedAtMs: number;
  }): boolean {
    const changed =
      this.db.run(
        `UPDATE cg_topics
       SET display_name = ?, state = ?, authorized_by_user_id = ?, updated_at_ms = ?
       WHERE topic_id = ?`,
        input.displayName,
        input.state,
        input.authorizedByUserId,
        input.updatedAtMs,
        input.topicId,
      ).changes === 1;
    if (changed) this.scheduleMocTopicProjection(input.topicId, input.updatedAtMs);
    return changed;
  }

  addTopicMembership(topicId: string, cognitionId: string, createdAtMs: number): boolean {
    const changed =
      this.db.run(
        `INSERT OR IGNORE INTO cg_topic_memberships (topic_id, cognition_id, created_at_ms)
       VALUES (?, ?, ?)`,
        topicId,
        cognitionId,
        createdAtMs,
      ).changes === 1;
    if (changed) this.scheduleMocTopicProjection(topicId, createdAtMs);
    return changed;
  }

  removeTopicMembership(topicId: string, cognitionId: string, changedAtMs: number): boolean {
    const changed = this.db.run('DELETE FROM cg_topic_memberships WHERE topic_id = ? AND cognition_id = ?', topicId, cognitionId).changes === 1;
    if (changed) this.scheduleMocTopicProjection(topicId, changedAtMs);
    return changed;
  }

  findCollection(collectionId: string): CognitionCollection | null {
    const row = this.db.get<CollectionRow>(
      `SELECT collection_id, display_name, authorized_by_user_id, created_at_ms, updated_at_ms
       FROM cg_collections WHERE collection_id = ?`,
      collectionId,
    );
    return row === undefined ? null : collectionFromRow(row);
  }

  insertCollection(collection: CognitionCollection, initialCognitionId: string | null): void {
    this.requireOne(
      this.db.run(
        `INSERT INTO cg_collections (
         collection_id, display_name, authorized_by_user_id, created_at_ms, updated_at_ms
       ) VALUES (?, ?, ?, ?, ?)`,
        collection.collectionId,
        collection.displayName,
        collection.authorizedByUserId,
        collection.createdAtMs,
        collection.updatedAtMs,
      ).changes,
    );
    if (initialCognitionId !== null)
      this.requireOne(
        this.db.run(
          `INSERT INTO cg_collection_items (collection_id, cognition_id, created_at_ms)
       VALUES (?, ?, ?)`,
          collection.collectionId,
          initialCognitionId,
          collection.createdAtMs,
        ).changes,
      );
    this.scheduleMocCollectionProjections([collection.collectionId], collection.updatedAtMs);
  }

  private scheduleMocCollectionProjections(collectionIds: readonly string[], changedAtMs: number): void {
    this.readModels.recordOwnerChanges(
      [...new Set(collectionIds)].sort().map((collectionId) => ({
        space: 'hive' as const,
        ownerKind: 'MOC_COLLECTION',
        ownerObjectId: collectionId,
        dueAtMs: changedAtMs,
        createdAtMs: changedAtMs,
        summaryDelta: 0,
      })),
    );
  }

  renameCollection(collectionId: string, displayName: string, updatedAtMs: number): boolean {
    const changed =
      this.db.run('UPDATE cg_collections SET display_name = ?, updated_at_ms = ? WHERE collection_id = ?', displayName, updatedAtMs, collectionId).changes ===
      1;
    if (changed) this.scheduleMocCollectionProjections([collectionId], updatedAtMs);
    return changed;
  }

  collectionEdgeWouldCycle(parentCollectionId: string, childCollectionId: string): boolean {
    if (parentCollectionId === childCollectionId) return true;
    return (
      this.db.get(
        `WITH RECURSIVE descendants(collection_id) AS (
         SELECT child_collection_id FROM cg_collection_edges WHERE parent_collection_id = ?
         UNION
         SELECT edge.child_collection_id
         FROM cg_collection_edges AS edge
         JOIN descendants ON descendants.collection_id = edge.parent_collection_id
       )
       SELECT 1 FROM descendants WHERE collection_id = ? LIMIT 1`,
        childCollectionId,
        parentCollectionId,
      ) !== undefined
    );
  }

  addCollectionEdge(parentCollectionId: string, childCollectionId: string, createdAtMs: number): boolean {
    const changed =
      this.db.run(
        `INSERT OR IGNORE INTO cg_collection_edges (
         parent_collection_id, child_collection_id, created_at_ms
       ) VALUES (?, ?, ?)`,
        parentCollectionId,
        childCollectionId,
        createdAtMs,
      ).changes === 1;
    if (changed) this.scheduleMocCollectionProjections([parentCollectionId, childCollectionId], createdAtMs);
    return changed;
  }

  removeCollectionEdge(parentCollectionId: string, childCollectionId: string, changedAtMs: number): boolean {
    const changed =
      this.db.run(
        `DELETE FROM cg_collection_edges
       WHERE parent_collection_id = ? AND child_collection_id = ?`,
        parentCollectionId,
        childCollectionId,
      ).changes === 1;
    if (changed) this.scheduleMocCollectionProjections([parentCollectionId, childCollectionId], changedAtMs);
    return changed;
  }

  addCollectionItem(collectionId: string, cognitionId: string, createdAtMs: number): boolean {
    const changed =
      this.db.run(
        `INSERT OR IGNORE INTO cg_collection_items (collection_id, cognition_id, created_at_ms)
       VALUES (?, ?, ?)`,
        collectionId,
        cognitionId,
        createdAtMs,
      ).changes === 1;
    if (changed) this.scheduleMocCollectionProjections([collectionId], createdAtMs);
    return changed;
  }

  removeCollectionItem(collectionId: string, cognitionId: string, changedAtMs: number): boolean {
    const changed = this.db.run('DELETE FROM cg_collection_items WHERE collection_id = ? AND cognition_id = ?', collectionId, cognitionId).changes === 1;
    if (changed) this.scheduleMocCollectionProjections([collectionId], changedAtMs);
    return changed;
  }

  deleteCollection(collectionId: string, changedAtMs: number): boolean {
    const changed = this.db.run('DELETE FROM cg_collections WHERE collection_id = ?', collectionId).changes === 1;
    if (changed) this.scheduleMocCollectionProjections([collectionId], changedAtMs);
    return changed;
  }

  deliveryException(cognitionId: string, agentRegistrationId: string): CognitionDeliveryException {
    return (
      this.db.get<{ decision: 'ALLOW' | 'DENY' }>(
        `SELECT decision FROM cg_delivery_exceptions
       WHERE cognition_id = ? AND agent_registration_id = ?`,
        cognitionId,
        agentRegistrationId,
      )?.decision ?? 'INHERIT'
    );
  }

  setDeliveryException(input: {
    readonly cognitionId: string;
    readonly agentRegistrationId: string;
    readonly decision: 'ALLOW' | 'DENY';
    readonly authorizedByUserId: string;
    readonly nowMs: number;
  }): boolean {
    const changed =
      this.db.run(
        `INSERT INTO cg_delivery_exceptions (
         cognition_id, agent_registration_id, decision, authorized_by_user_id,
         created_at_ms, updated_at_ms
       ) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(cognition_id, agent_registration_id) DO UPDATE SET
         decision = excluded.decision,
         authorized_by_user_id = excluded.authorized_by_user_id,
         updated_at_ms = excluded.updated_at_ms`,
        input.cognitionId,
        input.agentRegistrationId,
        input.decision,
        input.authorizedByUserId,
        input.nowMs,
        input.nowMs,
      ).changes === 1;
    if (changed) this.recordGardenChange(input.cognitionId, input.nowMs);
    return changed;
  }

  clearDeliveryException(cognitionId: string, agentRegistrationId: string, nowMs: number): boolean {
    const changed =
      this.db.run(
        `DELETE FROM cg_delivery_exceptions
       WHERE cognition_id = ? AND agent_registration_id = ?`,
        cognitionId,
        agentRegistrationId,
      ).changes === 1;
    if (changed) this.recordGardenChange(cognitionId, nowMs);
    return changed;
  }

  private recordGardenChange(cognitionId: string, createdAtMs: number): void {
    this.readModels.recordOwnerChange({
      space: 'garden',
      ownerKind: 'COGNITION',
      ownerObjectId: cognitionId,
      dueAtMs: createdAtMs,
      createdAtMs,
      summaryDelta: 0,
    });
  }

  private requireOne(changes: number): void {
    if (changes !== 1) throw new CognitionStateCorrupt();
  }
}

function topicFromRow(row: TopicRow): CognitionTopic {
  return {
    topicId: row.topic_id,
    displayName: row.display_name,
    state: row.state,
    suggestedByOperationId: row.suggested_by_operation_id,
    authorizedByUserId: row.authorized_by_user_id,
    createdAtMs: row.created_at_ms,
    updatedAtMs: row.updated_at_ms,
  };
}

function collectionFromRow(row: CollectionRow): CognitionCollection {
  return {
    collectionId: row.collection_id,
    displayName: row.display_name,
    authorizedByUserId: row.authorized_by_user_id,
    createdAtMs: row.created_at_ms,
    updatedAtMs: row.updated_at_ms,
  };
}
