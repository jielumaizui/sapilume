export type TopicState = 'SUGGESTED' | 'CONFIRMED' | 'CORRECTED';
export type CognitionDeliveryException = 'INHERIT' | 'ALLOW' | 'DENY';
export type CognitionOrganizationCreateKind = 'CREATE_TOPIC' | 'CREATE_COLLECTION';
export const COGNITION_ORGANIZATION_PAGE_DEFAULT = 50;
export const COGNITION_ORGANIZATION_PAGE_MAX = 100;
export const COGNITION_ORGANIZATION_CURSOR_MAX_CHARS = 2_048;
export const COGNITION_ORGANIZATION_NAME_MAX_BYTES = 512;
export type CognitionOrganizationCatalogKind = 'TOPICS' | 'SUGGESTED_TOPICS' | 'COLLECTIONS';
export interface CognitionOrganizationCatalogPage {
  readonly topics: readonly CognitionTopic[];
  readonly collections: readonly CognitionCollection[];
  readonly nextCursor: string | null;
}

export interface CognitionOrganizationCreateReceipt {
  readonly idempotencyKey: string;
  readonly commandKind: CognitionOrganizationCreateKind;
  readonly payloadDigest: string;
  readonly resultObjectId: string;
}

export interface CognitionTopic {
  readonly topicId: string;
  readonly displayName: string;
  readonly state: TopicState;
  readonly suggestedByOperationId: string | null;
  readonly authorizedByUserId: string | null;
  readonly createdAtMs: number;
  readonly updatedAtMs: number;
}

export interface CognitionCollection {
  readonly collectionId: string;
  readonly displayName: string;
  readonly authorizedByUserId: string;
  readonly createdAtMs: number;
  readonly updatedAtMs: number;
}

export interface CognitionOrganizationView {
  readonly cognitionId: string;
  readonly topics: readonly CognitionTopic[];
  readonly collections: readonly CognitionCollection[];
  readonly deliveryExceptions: readonly {
    readonly agentRegistrationId: string;
    readonly decision: 'ALLOW' | 'DENY';
  }[];
  readonly nextCursor: string | null;
}

export interface CognitionOrganizationReadPosition {
  readonly topicAfterSeq: number;
  readonly topicHighSeq: number;
  readonly collectionAfterSeq: number;
  readonly collectionHighSeq: number;
  readonly exceptionAfterSeq: number;
  readonly exceptionHighSeq: number;
}

export interface CognitionOrganizationReadSlice {
  readonly cognitionId: string;
  readonly topics: readonly CognitionTopic[];
  readonly collections: readonly CognitionCollection[];
  readonly deliveryExceptions: readonly {
    readonly agentRegistrationId: string;
    readonly decision: 'ALLOW' | 'DENY';
  }[];
  readonly nextPosition: CognitionOrganizationReadPosition | null;
}

export interface CognitionOrganizationRepository {
  transact<T>(operation: () => T): T;
  advanceContextWatermark(): number;
  readCreateReceipt(idempotencyKey: string): CognitionOrganizationCreateReceipt | null;
  insertCreateReceipt(receipt: CognitionOrganizationCreateReceipt, createdAtMs: number): void;
  cognitionExists(cognitionId: string): boolean;
  agentRegistrationExists(agentRegistrationId: string): boolean;
  readOrganization(cognitionId: string, position: CognitionOrganizationReadPosition | null, pageSize: number): CognitionOrganizationReadSlice | null;
  findTopic(topicId: string): CognitionTopic | null;
  listTopics(afterId: string, limit: number, suggestedOnly: boolean): readonly CognitionTopic[];
  listCollections(afterId: string, limit: number): readonly CognitionCollection[];
  insertTopic(topic: CognitionTopic, initialCognitionId: string | null): void;
  confirmOrCorrectTopic(input: {
    readonly topicId: string;
    readonly displayName: string;
    readonly state: 'CONFIRMED' | 'CORRECTED';
    readonly authorizedByUserId: string;
    readonly updatedAtMs: number;
  }): boolean;
  addTopicMembership(topicId: string, cognitionId: string, createdAtMs: number): boolean;
  removeTopicMembership(topicId: string, cognitionId: string, changedAtMs: number): boolean;
  findCollection(collectionId: string): CognitionCollection | null;
  insertCollection(collection: CognitionCollection, initialCognitionId: string | null): void;
  renameCollection(collectionId: string, displayName: string, updatedAtMs: number): boolean;
  collectionEdgeWouldCycle(parentCollectionId: string, childCollectionId: string): boolean;
  addCollectionEdge(parentCollectionId: string, childCollectionId: string, createdAtMs: number): boolean;
  removeCollectionEdge(parentCollectionId: string, childCollectionId: string, changedAtMs: number): boolean;
  addCollectionItem(collectionId: string, cognitionId: string, createdAtMs: number): boolean;
  removeCollectionItem(collectionId: string, cognitionId: string, changedAtMs: number): boolean;
  deleteCollection(collectionId: string, changedAtMs: number): boolean;
  deliveryException(cognitionId: string, agentRegistrationId: string): CognitionDeliveryException;
  setDeliveryException(input: {
    readonly cognitionId: string;
    readonly agentRegistrationId: string;
    readonly decision: Exclude<CognitionDeliveryException, 'INHERIT'>;
    readonly authorizedByUserId: string;
    readonly nowMs: number;
  }): boolean;
  clearDeliveryException(cognitionId: string, agentRegistrationId: string, nowMs: number): boolean;
}

export class CognitionOrganizationInvalid extends Error {
  readonly code = 'COGNITION_ORGANIZATION_INVALID';

  constructor(detail: string) {
    super(`The cognition organization command is invalid: ${detail}`);
    this.name = 'CognitionOrganizationInvalid';
  }
}

export class CognitionOrganizationConflict extends Error {
  readonly code = 'COGNITION_ORGANIZATION_CONFLICT';

  constructor(detail: string) {
    super(`The cognition organization command conflicts with current state: ${detail}`);
    this.name = 'CognitionOrganizationConflict';
  }
}
