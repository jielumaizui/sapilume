import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { utf8ByteLength } from './cognition-domain-contract.js';
import {
  COGNITION_ORGANIZATION_CURSOR_MAX_CHARS,
  COGNITION_ORGANIZATION_NAME_MAX_BYTES,
  COGNITION_ORGANIZATION_PAGE_DEFAULT,
  COGNITION_ORGANIZATION_PAGE_MAX,
  CognitionOrganizationConflict,
  CognitionOrganizationInvalid,
  type CognitionCollection,
  type CognitionDeliveryException,
  type CognitionOrganizationReadPosition,
  type CognitionOrganizationRepository,
  type CognitionOrganizationView,
  type CognitionTopic,
  type CognitionOrganizationCatalogKind,
  type CognitionOrganizationCatalogPage,
} from './cognition-organization-contract.js';

const catalogCursorSchema = z
  .object({
    version: z.literal(1),
    kind: z.enum(['TOPICS', 'SUGGESTED_TOPICS', 'COLLECTIONS']),
    afterId: z.string().min(1).max(256),
  })
  .strict();
const organizationCursorSchema = z
  .object({
    version: z.literal(1),
    cognitionId: z.string().min(1).max(256),
    topicAfterSeq: z.number().int().safe().nonnegative(),
    topicHighSeq: z.number().int().safe().nonnegative(),
    collectionAfterSeq: z.number().int().safe().nonnegative(),
    collectionHighSeq: z.number().int().safe().nonnegative(),
    exceptionAfterSeq: z.number().int().safe().nonnegative(),
    exceptionHighSeq: z.number().int().safe().nonnegative(),
  })
  .strict();

export class CognitionOrganizationCursorInvalid extends Error {
  readonly code = 'COGNITION_ORGANIZATION_CURSOR_INVALID';

  constructor() {
    super('The Cognition organization cursor is invalid');
    this.name = 'CognitionOrganizationCursorInvalid';
  }
}

export class CognitionOrganization {
  constructor(
    private readonly repository: CognitionOrganizationRepository,
    private readonly currentUserId: () => string,
  ) {}

  inspect(
    cognitionId: string,
    input: {
      readonly cursor: string | null;
      readonly limit: number;
    } = { cursor: null, limit: COGNITION_ORGANIZATION_PAGE_DEFAULT },
  ): CognitionOrganizationView | null {
    if (!Number.isSafeInteger(input.limit) || input.limit < 1 || input.limit > COGNITION_ORGANIZATION_PAGE_MAX) {
      throw new CognitionOrganizationCursorInvalid();
    }
    const position = input.cursor === null ? null : decodeOrganizationCursor(input.cursor, cognitionId);
    const slice = this.repository.readOrganization(cognitionId, position, input.limit);
    if (slice === null) return null;
    const { nextPosition, ...view } = slice;
    return {
      ...view,
      nextCursor: nextPosition === null ? null : encodeOrganizationCursor(cognitionId, nextPosition),
    };
  }

  catalog(kind: CognitionOrganizationCatalogKind, cursor: string | null, limit: number): CognitionOrganizationCatalogPage {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > COGNITION_ORGANIZATION_PAGE_MAX) throw new CognitionOrganizationCursorInvalid();
    let afterId = '';
    if (cursor !== null) {
      try {
        if (cursor.length > COGNITION_ORGANIZATION_CURSOR_MAX_CHARS || !/^[A-Za-z0-9_-]+$/u.test(cursor)) throw new CognitionOrganizationCursorInvalid();
        const bytes = Buffer.from(cursor, 'base64url');
        if (bytes.toString('base64url') !== cursor) throw new CognitionOrganizationCursorInvalid();
        const decoded = catalogCursorSchema.parse(JSON.parse(bytes.toString('utf8')));
        if (decoded.kind !== kind) throw new CognitionOrganizationCursorInvalid();
        afterId = decoded.afterId;
      } catch {
        throw new CognitionOrganizationCursorInvalid();
      }
    }
    const topics = kind === 'COLLECTIONS' ? [] : this.repository.listTopics(afterId, limit + 1, kind === 'SUGGESTED_TOPICS');
    const collections = kind === 'COLLECTIONS' ? this.repository.listCollections(afterId, limit + 1) : [];
    const nextId = topics.length > limit ? topics[limit - 1]!.topicId : collections.length > limit ? collections[limit - 1]!.collectionId : null;
    return {
      topics: topics.slice(0, limit),
      collections: collections.slice(0, limit),
      nextCursor: nextId === null ? null : Buffer.from(JSON.stringify({ version: 1, kind, afterId: nextId }), 'utf8').toString('base64url'),
    };
  }

  createTopic(displayName: string, cognitionId: string, idempotencyKey: string): CognitionTopic {
    const nowMs = Date.now();
    const userId = this.currentUserId();
    const normalizedName = organizationName(displayName);
    const key = organizationIdempotencyKey(idempotencyKey);
    const payloadDigest = createPayloadDigest('CREATE_TOPIC', normalizedName, cognitionId);
    const topic: CognitionTopic = {
      topicId: randomUUID(),
      displayName: normalizedName,
      state: 'CONFIRMED',
      suggestedByOperationId: null,
      authorizedByUserId: userId,
      createdAtMs: nowMs,
      updatedAtMs: nowMs,
    };
    return this.repository.transact(() => {
      this.requireCognition(cognitionId);
      const replay = this.repository.readCreateReceipt(key);
      if (replay !== null) {
        this.requireMatchingReplay(replay.commandKind, replay.payloadDigest, 'CREATE_TOPIC', payloadDigest);
        return this.requireTopic(replay.resultObjectId);
      }
      this.repository.insertTopic(topic, cognitionId);
      this.repository.insertCreateReceipt(
        {
          idempotencyKey: key,
          commandKind: 'CREATE_TOPIC',
          payloadDigest,
          resultObjectId: topic.topicId,
        },
        nowMs,
      );
      this.repository.advanceContextWatermark();
      return topic;
    });
  }

  suggestTopic(displayName: string, suggestedByOperationId: string | null): CognitionTopic {
    const nowMs = Date.now();
    const normalizedName = organizationName(displayName);
    const topic: CognitionTopic = {
      topicId:
        suggestedByOperationId === null
          ? randomUUID()
          : createHash('sha256')
              .update(JSON.stringify(['TOPIC_SUGGESTION', suggestedByOperationId, normalizedName]), 'utf8')
              .digest('hex'),
      displayName: normalizedName,
      state: 'SUGGESTED',
      suggestedByOperationId,
      authorizedByUserId: null,
      createdAtMs: nowMs,
      updatedAtMs: nowMs,
    };
    return this.repository.transact(() => {
      const existing = this.repository.findTopic(topic.topicId);
      if (existing !== null) return existing;
      this.repository.insertTopic(topic, null);
      this.repository.advanceContextWatermark();
      return topic;
    });
  }

  confirmTopic(topicId: string, displayName: string): CognitionTopic {
    return this.repository.transact(() => {
      const current = this.requireTopic(topicId);
      const normalized = organizationName(displayName);
      if (current.state !== 'SUGGESTED' && current.displayName === normalized) return current;
      const state = current.state === 'SUGGESTED' && current.displayName === normalized ? 'CONFIRMED' : 'CORRECTED';
      const nowMs = Date.now();
      const userId = this.currentUserId();
      if (
        !this.repository.confirmOrCorrectTopic({
          topicId,
          displayName: normalized,
          state,
          authorizedByUserId: userId,
          updatedAtMs: nowMs,
        })
      )
        throw new CognitionOrganizationConflict('topic changed concurrently');
      this.repository.advanceContextWatermark();
      return { ...current, displayName: normalized, state, authorizedByUserId: userId, updatedAtMs: nowMs };
    });
  }

  addTopicMembership(topicId: string, cognitionId: string): void {
    this.repository.transact(() => {
      this.requireTopic(topicId);
      this.requireCognition(cognitionId);
      const nowMs = Date.now();
      const changed = this.repository.addTopicMembership(topicId, cognitionId, nowMs);
      this.advanceContextOnChange(changed);
    });
  }

  removeTopicMembership(topicId: string, cognitionId: string): void {
    this.repository.transact(() => {
      this.requireTopic(topicId);
      this.requireCognition(cognitionId);
      const nowMs = Date.now();
      const changed = this.repository.removeTopicMembership(topicId, cognitionId, nowMs);
      this.advanceContextOnChange(changed);
    });
  }

  createCollection(displayName: string, cognitionId: string | null, idempotencyKey: string): CognitionCollection {
    const nowMs = Date.now();
    const normalizedName = organizationName(displayName);
    const key = organizationIdempotencyKey(idempotencyKey);
    const payloadDigest = createPayloadDigest('CREATE_COLLECTION', normalizedName, cognitionId);
    const collection: CognitionCollection = {
      collectionId: randomUUID(),
      displayName: normalizedName,
      authorizedByUserId: this.currentUserId(),
      createdAtMs: nowMs,
      updatedAtMs: nowMs,
    };
    return this.repository.transact(() => {
      if (cognitionId !== null) this.requireCognition(cognitionId);
      const replay = this.repository.readCreateReceipt(key);
      if (replay !== null) {
        this.requireMatchingReplay(replay.commandKind, replay.payloadDigest, 'CREATE_COLLECTION', payloadDigest);
        return this.requireCollection(replay.resultObjectId);
      }
      this.repository.insertCollection(collection, cognitionId);
      this.repository.insertCreateReceipt(
        {
          idempotencyKey: key,
          commandKind: 'CREATE_COLLECTION',
          payloadDigest,
          resultObjectId: collection.collectionId,
        },
        nowMs,
      );
      this.repository.advanceContextWatermark();
      return collection;
    });
  }

  renameCollection(collectionId: string, displayName: string): CognitionCollection {
    return this.repository.transact(() => {
      const current = this.requireCollection(collectionId);
      const normalized = organizationName(displayName);
      if (current.displayName === normalized) return current;
      const updatedAtMs = Date.now();
      if (!this.repository.renameCollection(collectionId, normalized, updatedAtMs)) {
        throw new CognitionOrganizationConflict('collection changed concurrently');
      }
      this.repository.advanceContextWatermark();
      return { ...current, displayName: normalized, updatedAtMs };
    });
  }

  nestCollection(parentCollectionId: string, childCollectionId: string): void {
    this.repository.transact(() => {
      this.requireCollection(parentCollectionId);
      this.requireCollection(childCollectionId);
      if (this.repository.collectionEdgeWouldCycle(parentCollectionId, childCollectionId)) {
        throw new CognitionOrganizationConflict('collection nesting would create a cycle');
      }
      const nowMs = Date.now();
      const changed = this.repository.addCollectionEdge(parentCollectionId, childCollectionId, nowMs);
      this.advanceContextOnChange(changed);
    });
  }

  unnestCollection(parentCollectionId: string, childCollectionId: string): void {
    this.repository.transact(() => {
      this.requireCollection(parentCollectionId);
      this.requireCollection(childCollectionId);
      const nowMs = Date.now();
      const changed = this.repository.removeCollectionEdge(parentCollectionId, childCollectionId, nowMs);
      this.advanceContextOnChange(changed);
    });
  }

  addCollectionItem(collectionId: string, cognitionId: string): void {
    this.repository.transact(() => {
      this.requireCollection(collectionId);
      this.requireCognition(cognitionId);
      const nowMs = Date.now();
      const changed = this.repository.addCollectionItem(collectionId, cognitionId, nowMs);
      this.advanceContextOnChange(changed);
    });
  }

  removeCollectionItem(collectionId: string, cognitionId: string): void {
    this.repository.transact(() => {
      this.requireCollection(collectionId);
      this.requireCognition(cognitionId);
      const nowMs = Date.now();
      const changed = this.repository.removeCollectionItem(collectionId, cognitionId, nowMs);
      this.advanceContextOnChange(changed);
    });
  }

  deleteCollection(collectionId: string): void {
    this.repository.transact(() => {
      const nowMs = Date.now();
      if (!this.repository.deleteCollection(collectionId, nowMs)) {
        throw new CognitionOrganizationConflict('collection does not exist');
      }
      this.repository.advanceContextWatermark();
    });
  }

  setDeliveryException(cognitionId: string, agentRegistrationId: string, decision: CognitionDeliveryException): void {
    this.repository.transact(() => {
      this.requireCognition(cognitionId);
      this.requireAgentRegistration(agentRegistrationId);
      const current = this.repository.deliveryException(cognitionId, agentRegistrationId);
      if (decision === 'INHERIT') {
        if (current === 'INHERIT') return;
        this.advanceContextOnChange(this.repository.clearDeliveryException(cognitionId, agentRegistrationId, Date.now()));
        return;
      }
      if (decision === 'ALLOW' && current === 'INHERIT') {
        throw new CognitionOrganizationConflict('ALLOW can only clear an existing DENY');
      }
      if (current === decision) return;
      this.advanceContextOnChange(
        this.repository.setDeliveryException({
          cognitionId,
          agentRegistrationId,
          decision,
          authorizedByUserId: this.currentUserId(),
          nowMs: Date.now(),
        }),
      );
    });
  }

  private requireTopic(topicId: string): CognitionTopic {
    const topic = this.repository.findTopic(topicId);
    if (topic === null) throw new CognitionOrganizationConflict('topic does not exist');
    return topic;
  }

  private requireCollection(collectionId: string): CognitionCollection {
    const collection = this.repository.findCollection(collectionId);
    if (collection === null) throw new CognitionOrganizationConflict('collection does not exist');
    return collection;
  }

  private requireCognition(cognitionId: string): void {
    if (!this.repository.cognitionExists(cognitionId)) {
      throw new CognitionOrganizationConflict('cognition does not exist');
    }
  }

  private requireAgentRegistration(agentRegistrationId: string): void {
    if (!this.repository.agentRegistrationExists(agentRegistrationId)) {
      throw new CognitionOrganizationConflict('Agent registration does not exist');
    }
  }

  private advanceContextOnChange(changed: boolean): void {
    if (changed) this.repository.advanceContextWatermark();
  }

  private requireMatchingReplay(actualKind: string, actualDigest: string, expectedKind: string, expectedDigest: string): void {
    if (actualKind !== expectedKind || actualDigest !== expectedDigest) {
      throw new CognitionOrganizationConflict('idempotency key was already used for another command');
    }
  }
}

function organizationName(value: string): string {
  const name = value.trim();
  if (name.length === 0 || utf8ByteLength(name) > COGNITION_ORGANIZATION_NAME_MAX_BYTES) {
    throw new CognitionOrganizationInvalid('names must be 1—512 UTF-8 bytes after trimming');
  }
  return name;
}

function organizationIdempotencyKey(value: string): string {
  const bytes = utf8ByteLength(value);
  if (bytes < 1 || bytes > 512) {
    throw new CognitionOrganizationInvalid('idempotency keys must be 1—512 UTF-8 bytes');
  }
  return value;
}

function createPayloadDigest(commandKind: string, displayName: string, cognitionId: string | null): string {
  return createHash('sha256')
    .update(JSON.stringify([commandKind, displayName, cognitionId]), 'utf8')
    .digest('hex');
}

function encodeOrganizationCursor(cognitionId: string, position: CognitionOrganizationReadPosition): string {
  return Buffer.from(JSON.stringify({ version: 1, cognitionId, ...position }), 'utf8').toString('base64url');
}

function decodeOrganizationCursor(cursor: string, cognitionId: string): CognitionOrganizationReadPosition {
  if (cursor.length > COGNITION_ORGANIZATION_CURSOR_MAX_CHARS || !/^[A-Za-z0-9_-]+$/u.test(cursor)) {
    throw new CognitionOrganizationCursorInvalid();
  }
  try {
    const parsed = organizationCursorSchema.parse(JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')));
    if (
      parsed.cognitionId !== cognitionId ||
      parsed.topicAfterSeq > parsed.topicHighSeq ||
      parsed.collectionAfterSeq > parsed.collectionHighSeq ||
      parsed.exceptionAfterSeq > parsed.exceptionHighSeq
    ) {
      throw new CognitionOrganizationCursorInvalid();
    }
    return parsed;
  } catch (error) {
    if (error instanceof CognitionOrganizationCursorInvalid) throw error;
    throw new CognitionOrganizationCursorInvalid();
  }
}
