import { afterEach, describe, expect, it } from 'vitest';
import { CognitionHiveReadModel } from '../../support/read-models/cognition-hive-read-model.js';
import { CognitionMocCursorInvalid, CognitionMocReadModel } from '../../support/read-models/cognition-moc-read-model.js';
import { createFixtureBoundedDriver } from '../../test-support/fixture-bounded-driver.js';
import {
  broadApplicability,
  CognitionOrganization,
  CognitionOrganizationConflict,
  CognitionOrganizationCursorInvalid,
  CognitionOrganizationInvalid,
  contextWatermark,
  createGlobalCognitionTestHarness,
  insertApplyingOperation,
  insertFinalRevision,
  isStrictApplicabilityNarrowing,
} from '../../test-support/global-cognition-test-support.js';

const harness = createGlobalCognitionTestHarness();
const { setup } = harness;
afterEach(harness.cleanup);

describe('global Cognition organization', () => {
  if (process.platform === 'win32') {
    it('replays an operation topic suggestion without undoing user correction or advancing the watermark', () => {
      const { database, repository, organizationRepository } = setup();
      insertApplyingOperation(repository, 'operation-2');
      insertApplyingOperation(repository, 'operation-3');
      const organization = new CognitionOrganization(organizationRepository, () => 'user-1');
      const suggested = organization.suggestTopic(' Original topic ', 'operation-1');
      expect(suggested).toMatchObject({ state: 'SUGGESTED', authorizedByUserId: null, suggestedByOperationId: 'operation-1' });
      const corrected = organization.confirmTopic(suggested.topicId, 'User corrected topic');
      const watermark = contextWatermark(database);
      expect(organization.suggestTopic('Original topic', 'operation-1')).toEqual(corrected);
      expect(contextWatermark(database)).toBe(watermark);
      expect(organization.catalog('TOPICS', null, 100).topics).toEqual([corrected]);
      expect(organization.suggestTopic('Original topic', 'operation-2').topicId).not.toBe(suggested.topicId);
      expect(() =>
        database.transaction(() => {
          organization.suggestTopic('rolled back suggestion', 'operation-3');
          throw new Error('MODEL_RESULT_PERSISTENCE_FAILED');
        }),
      ).toThrow('MODEL_RESULT_PERSISTENCE_FAILED');
      expect(organization.catalog('TOPICS', null, 100).topics.map((topic) => topic.displayName)).not.toContain('rolled back suggestion');
    });

    it('pages existing organizations and binds suggestion cursors to their list kind', () => {
      const { database, repository, organizationRepository } = setup();
      insertFinalRevision(repository, 'catalog-cognition', 'catalog-r1', 'WorldClaim');
      const organization = new CognitionOrganization(organizationRepository, () => 'user-1');
      const created = database.transaction(() => ({
        confirmed: organization.createTopic('Confirmed', 'catalog-cognition', 'catalog-topic'),
        suggested: ['Suggested A', 'Suggested B', 'Suggested C'].map((name) => organization.suggestTopic(name, null)),
        collections: ['Collection A', 'Collection B', 'Collection C'].map((name, index) =>
          organization.createCollection(name, 'catalog-cognition', `catalog-collection-${index}`),
        ),
      }));
      const first = organization.catalog('SUGGESTED_TOPICS', null, 2);
      expect(first.topics).toHaveLength(2);
      expect(first.collections).toEqual([]);
      expect(first.nextCursor).not.toBeNull();
      const second = organization.catalog('SUGGESTED_TOPICS', first.nextCursor, 2);
      expect(second.topics).toHaveLength(1);
      expect(second.nextCursor).toBeNull();
      expect([...first.topics, ...second.topics].map((topic) => topic.topicId)).toEqual(created.suggested.map((topic) => topic.topicId).sort());
      expect(organization.catalog('TOPICS', null, 100).topics).toHaveLength(4);
      expect(() => organization.catalog('TOPICS', first.nextCursor, 2)).toThrow(CognitionOrganizationCursorInvalid);
      expect(() => organization.catalog('COLLECTIONS', first.nextCursor, 2)).toThrow(CognitionOrganizationCursorInvalid);
      for (const limit of [0, 101, 1.5]) expect(() => organization.catalog('TOPICS', null, limit)).toThrow(CognitionOrganizationCursorInvalid);
      expect(() => organization.catalog('TOPICS', 'invalid!', 2)).toThrow(CognitionOrganizationCursorInvalid);
      const collections = organization.catalog('COLLECTIONS', null, 2);
      const remaining = organization.catalog('COLLECTIONS', collections.nextCursor, 2);
      expect([...collections.collections, ...remaining.collections].map((collection) => collection.collectionId)).toEqual(
        created.collections.map((collection) => collection.collectionId).sort(),
      );
      expect(remaining.nextCursor).toBeNull();
      organization.confirmTopic(created.suggested[0]!.topicId, created.suggested[0]!.displayName);
      expect(organization.catalog('SUGGESTED_TOPICS', null, 100).topics.map((topic) => topic.topicId)).not.toContain(created.suggested[0]!.topicId);
    });
  }

  it('rolls back an organization mutation when its durable MOC receipt cannot commit', () => {
    const { database, repository, organizationRepository } = setup();
    insertFinalRevision(repository, 'atomic-cognition', 'atomic-r1', 'WorldClaim');
    const organization = new CognitionOrganization(organizationRepository, () => 'user-1');
    database.exec(`
      CREATE TRIGGER reject_moc_receipt BEFORE INSERT ON app_projection_work_receipts
      WHEN NEW.owner_kind = 'MOC_TOPIC'
      BEGIN SELECT RAISE(ABORT, 'synthetic MOC receipt failure'); END;
    `);

    expect(() => organization.createTopic('atomic topic', 'atomic-cognition', 'atomic-topic-1')).toThrow('synthetic MOC receipt failure');
    expect(organization.inspect('atomic-cognition')).toMatchObject({ topics: [] });

    database.exec('DROP TRIGGER reject_moc_receipt');
    expect(organization.createTopic('atomic topic', 'atomic-cognition', 'atomic-topic-1')).toMatchObject({
      displayName: 'atomic topic',
    });
    expect(organization.inspect('atomic-cognition')).toMatchObject({
      topics: [expect.objectContaining({ displayName: 'atomic topic' })],
    });
  });

  it('accepts NARROWS only for a strict typed applicability subset', () => {
    expect(isStrictApplicabilityNarrowing({ ...broadApplicability, activities: ['coding'] }, broadApplicability)).toBe(true);
    expect(isStrictApplicabilityNarrowing(broadApplicability, broadApplicability)).toBe(false);
    expect(isStrictApplicabilityNarrowing({ ...broadApplicability, activities: ['deploy'] }, broadApplicability)).toBe(false);
    expect(isStrictApplicabilityNarrowing({ ...broadApplicability, activities: [] }, broadApplicability)).toBe(false);
  });

  it('keeps Topic and Collection organization separate from cognition authority', () => {
    const { database, repository, organizationRepository } = setup();
    insertFinalRevision(repository, 'organized-cognition', 'organized-r1', 'WorldClaim');
    const organization = new CognitionOrganization(organizationRepository, () => 'user-1');
    const headBefore = repository.cognitionHeadIdentity();
    const contextBefore = contextWatermark(database);

    const suggested = organization.suggestTopic('  systems  ', 'operation-1');
    expect(suggested).toMatchObject({ displayName: 'systems', state: 'SUGGESTED' });
    expect(organization.confirmTopic(suggested.topicId, 'systems')).toMatchObject({
      state: 'CONFIRMED',
      authorizedByUserId: 'user-1',
    });
    const corrected = organization.suggestTopic('old name', 'operation-1');
    expect(organization.confirmTopic(corrected.topicId, 'new name')).toMatchObject({
      displayName: 'new name',
      state: 'CORRECTED',
    });
    organization.addTopicMembership(suggested.topicId, 'organized-cognition');
    const userTopic = organization.createTopic('architecture', 'organized-cognition', 'topic-create-1');
    expect(userTopic).toMatchObject({ state: 'CONFIRMED', authorizedByUserId: 'user-1' });
    const watermarkAfterTopic = contextWatermark(database);
    expect(organization.createTopic(' architecture ', 'organized-cognition', 'topic-create-1')).toEqual(userTopic);
    expect(contextWatermark(database)).toBe(watermarkAfterTopic);
    expect(() => organization.createTopic('different', 'organized-cognition', 'topic-create-1')).toThrowError(CognitionOrganizationConflict);

    const parent = organization.createCollection('parent', null, 'collection-create-parent-1');
    expect(organization.createCollection('parent', null, 'collection-create-parent-1')).toEqual(parent);
    expect(() => organization.createCollection('parent', 'organized-cognition', 'collection-create-parent-1')).toThrowError(CognitionOrganizationConflict);
    const child = organization.createCollection('child', null, 'collection-create-child-1');
    const grandchild = organization.createCollection('grandchild', null, 'collection-create-grandchild-1');
    organization.nestCollection(parent.collectionId, child.collectionId);
    organization.nestCollection(child.collectionId, grandchild.collectionId);
    expect(() => organization.nestCollection(grandchild.collectionId, parent.collectionId)).toThrowError(CognitionOrganizationConflict);
    organization.addCollectionItem(parent.collectionId, 'organized-cognition');
    organization.addCollectionItem(child.collectionId, 'organized-cognition');
    expect(organization.inspect('organized-cognition')).toMatchObject({
      cognitionId: 'organized-cognition',
      topics: [expect.objectContaining({ displayName: 'systems' }), expect.objectContaining({ displayName: 'architecture' })],
      collections: [expect.objectContaining({ displayName: 'parent' }), expect.objectContaining({ displayName: 'child' })],
      nextCursor: null,
    });
    expect(
      database.get<{ count: number }>(
        `SELECT COUNT(*) AS count FROM cg_collection_items
       WHERE cognition_id = 'organized-cognition'`,
      )?.count,
    ).toBe(2);

    organization.deleteCollection(parent.collectionId);
    expect(
      database.get(
        `SELECT cognition_id, current_revision_id, lifecycle_state
       FROM cg_cognitions WHERE cognition_id = 'organized-cognition'`,
      ),
    ).toEqual({
      cognition_id: 'organized-cognition',
      current_revision_id: 'organized-r1',
      lifecycle_state: 'ACTIVE',
    });
    expect(
      database.get<{ count: number }>(
        `SELECT COUNT(*) AS count FROM cg_collection_items
       WHERE cognition_id = 'organized-cognition'`,
      )?.count,
    ).toBe(1);
    expect(repository.cognitionHeadIdentity()).toEqual(headBefore);
    expect(contextWatermark(database)).toBeGreaterThan(contextBefore);
  });

  it('paginates organization from one sequence snapshot and binds the cursor to cognition', () => {
    const { repository, organizationRepository } = setup();
    insertFinalRevision(repository, 'organized-cognition', 'organized-r1', 'WorldClaim');
    insertFinalRevision(repository, 'other-cognition', 'other-r1', 'WorldClaim');
    const organization = new CognitionOrganization(organizationRepository, () => 'user-1');
    for (const [index, name] of ['one', 'two', 'three'].entries()) {
      organization.createTopic(name, 'organized-cognition', `topic-page-${index}`);
    }

    const first = organization.inspect('organized-cognition', { cursor: null, limit: 1 });
    expect(first).toMatchObject({ topics: [{ displayName: 'one' }] });
    expect(first?.nextCursor).not.toBeNull();
    expect(() =>
      organization.inspect('other-cognition', {
        cursor: first!.nextCursor!,
        limit: 1,
      }),
    ).toThrowError(CognitionOrganizationCursorInvalid);

    organization.createTopic('after-snapshot', 'organized-cognition', 'topic-page-late');
    const snapshotNames = [...first!.topics.map((topic) => topic.displayName)];
    const snapshotDriver = createFixtureBoundedDriver({ label: 'organization snapshot pagination', fixtureItemCount: 3, batchSize: 1 });
    let cursor = first!.nextCursor;
    try {
      snapshotDriver.recordPage({ itemCount: first!.topics.length, nextCursor: first!.nextCursor });
      while (cursor !== null) {
        const page = organization.inspect('organized-cognition', { cursor, limit: 1 });
        expect(page).not.toBeNull();
        snapshotDriver.recordPage({ itemCount: page!.topics.length, nextCursor: page!.nextCursor });
        snapshotNames.push(...page!.topics.map((topic) => topic.displayName));
        cursor = page!.nextCursor;
      }
    } finally {
      snapshotDriver.dispose();
    }
    expect(snapshotNames).toEqual(['one', 'two', 'three']);

    const freshNames: string[] = [];
    const freshDriver = createFixtureBoundedDriver({ label: 'organization fresh pagination', fixtureItemCount: 4, batchSize: 1 });
    cursor = null;
    try {
      do {
        const page = organization.inspect('organized-cognition', { cursor, limit: 1 });
        expect(page).not.toBeNull();
        freshDriver.recordPage({ itemCount: page!.topics.length, nextCursor: page!.nextCursor });
        freshNames.push(...page!.topics.map((topic) => topic.displayName));
        cursor = page!.nextCursor;
      } while (cursor !== null);
    } finally {
      freshDriver.dispose();
    }
    expect(freshNames).toEqual(['one', 'two', 'three', 'after-snapshot']);
  });

  it('advances the Context watermark only for real organization changes', () => {
    const { database, repository, organizationRepository } = setup();
    insertFinalRevision(repository, 'organized-cognition', 'organized-r1', 'WorldClaim');
    const organization = new CognitionOrganization(organizationRepository, () => 'user-1');

    const topic = organization.createTopic('systems', 'organized-cognition', 'topic-create-2');
    const afterTopic = contextWatermark(database);
    organization.addTopicMembership(topic.topicId, 'organized-cognition');
    expect(contextWatermark(database)).toBe(afterTopic);
    organization.removeTopicMembership(topic.topicId, 'organized-cognition');
    expect(contextWatermark(database)).toBe(afterTopic + 1);
    organization.removeTopicMembership(topic.topicId, 'organized-cognition');
    expect(contextWatermark(database)).toBe(afterTopic + 1);

    const suggested = organization.suggestTopic('suggested', 'operation-1');
    organization.confirmTopic(suggested.topicId, 'suggested');
    const afterConfirmation = contextWatermark(database);
    expect(organization.confirmTopic(suggested.topicId, 'suggested')).toMatchObject({
      state: 'CONFIRMED',
      displayName: 'suggested',
    });
    expect(contextWatermark(database)).toBe(afterConfirmation);

    const parent = organization.createCollection('parent', 'organized-cognition', 'collection-create-parent-2');
    const child = organization.createCollection('child', null, 'collection-create-child-2');
    const afterCollections = contextWatermark(database);
    organization.addCollectionItem(parent.collectionId, 'organized-cognition');
    expect(contextWatermark(database)).toBe(afterCollections);
    organization.removeCollectionItem(parent.collectionId, 'organized-cognition');
    expect(contextWatermark(database)).toBe(afterCollections + 1);
    organization.removeCollectionItem(parent.collectionId, 'organized-cognition');
    expect(contextWatermark(database)).toBe(afterCollections + 1);
    organization.nestCollection(parent.collectionId, child.collectionId);
    const afterNesting = contextWatermark(database);
    organization.nestCollection(parent.collectionId, child.collectionId);
    expect(contextWatermark(database)).toBe(afterNesting);
    organization.unnestCollection(parent.collectionId, child.collectionId);
    expect(contextWatermark(database)).toBe(afterNesting + 1);
    organization.unnestCollection(parent.collectionId, child.collectionId);
    expect(contextWatermark(database)).toBe(afterNesting + 1);

    const renamed = organization.renameCollection(parent.collectionId, 'parent');
    expect(renamed.displayName).toBe('parent');
    expect(contextWatermark(database)).toBe(afterNesting + 1);
    expect(() => organization.removeCollectionItem('missing', 'organized-cognition')).toThrowError(CognitionOrganizationConflict);
    expect(() => organization.removeTopicMembership(topic.topicId, 'missing')).toThrowError(CognitionOrganizationConflict);
    expect(contextWatermark(database)).toBe(afterNesting + 1);
  });

  it('bounds organization names and makes ALLOW a DENY-only transition without changing grants or generations', () => {
    const { database, repository, organizationRepository } = setup();
    insertFinalRevision(repository, 'exception-cognition', 'exception-r1', 'WorldClaim');
    database.run(`INSERT INTO uc_agent_registrations VALUES ('agent-1', 'codex', 'primary', 1, 1)`);
    database.run(
      `INSERT INTO dl_deletion_generations
         (target_type, target_key, generation, updated_at_ms)
       VALUES ('USER', 'user-1', 7, 1)`,
    );
    const organization = new CognitionOrganization(organizationRepository, () => 'user-1');
    const authorityBefore = {
      grants: database.all('SELECT * FROM dl_data_use_grants ORDER BY permission_id'),
      permission: database.get(
        `SELECT current_generation FROM dl_data_use_generations
         WHERE use_kind = 'CONTEXT_DELIVERY'`,
      ),
      deletion: database.get(
        `SELECT generation FROM dl_deletion_generations
         WHERE target_type = 'USER' AND target_key = 'user-1'`,
      ),
      head: repository.cognitionHeadIdentity(),
    };

    expect(() => organization.createCollection('界'.repeat(171), null, 'oversize-collection')).toThrowError(CognitionOrganizationInvalid);
    expect(() => organization.setDeliveryException('exception-cognition', 'agent-1', 'ALLOW')).toThrowError(CognitionOrganizationConflict);
    const contextBeforeInvalidAgent = contextWatermark(database);
    expect(() => organization.setDeliveryException('exception-cognition', 'missing-agent', 'DENY')).toThrowError(CognitionOrganizationConflict);
    expect(contextWatermark(database)).toBe(contextBeforeInvalidAgent);
    organization.setDeliveryException('exception-cognition', 'agent-1', 'DENY');
    expect(organizationRepository.deliveryException('exception-cognition', 'agent-1')).toBe('DENY');
    organization.setDeliveryException('exception-cognition', 'agent-1', 'ALLOW');
    expect(organizationRepository.deliveryException('exception-cognition', 'agent-1')).toBe('ALLOW');
    organization.setDeliveryException('exception-cognition', 'agent-1', 'INHERIT');
    expect(organizationRepository.deliveryException('exception-cognition', 'agent-1')).toBe('INHERIT');

    expect({
      grants: database.all('SELECT * FROM dl_data_use_grants ORDER BY permission_id'),
      permission: database.get(
        `SELECT current_generation FROM dl_data_use_generations
         WHERE use_kind = 'CONTEXT_DELIVERY'`,
      ),
      deletion: database.get(
        `SELECT generation FROM dl_deletion_generations
         WHERE target_type = 'USER' AND target_key = 'user-1'`,
      ),
      head: repository.cognitionHeadIdentity(),
    }).toEqual(authorityBefore);
  });

  it('projects Topic and Collection changes incrementally into a deletable MOC', () => {
    const { database, repository, organizationRepository } = setup();
    insertFinalRevision(repository, 'moc-cognition', 'moc-r1', 'WorldClaim');
    const organization = new CognitionOrganization(organizationRepository, () => 'user-1');
    const topic = organization.createTopic('systems', 'moc-cognition', 'moc-topic');
    const parent = organization.createCollection('parent', 'moc-cognition', 'moc-parent');
    const child = organization.createCollection('child', null, 'moc-child');
    organization.nestCollection(parent.collectionId, child.collectionId);

    expect(
      database.all<{ owner_kind: string }>(
        `SELECT DISTINCT owner_kind FROM app_projection_work_receipts
       WHERE projection_kind = 'HIVE' AND owner_kind LIKE 'MOC_%'
       ORDER BY owner_kind`,
      ),
    ).toEqual([{ owner_kind: 'MOC_COLLECTION' }, { owner_kind: 'MOC_TOPIC' }]);

    const hive = new CognitionHiveReadModel(database);
    // Production applies Hive receipts inside completeProjectionQuantum's
    // canonical projection transaction; these direct owner probes mirror it.
    database.transaction(() => hive.applyCognitions(['moc-cognition']));
    const moc = new CognitionMocReadModel(database);
    moc.applyTopics([topic.topicId]);
    moc.applyCollections([parent.collectionId, child.collectionId]);
    const first = moc.nodes({ limit: 100, cursor: null });
    expect(first).toMatchObject({
      nodes: expect.arrayContaining([
        expect.objectContaining({ nodeKind: 'TOPIC', displayName: 'systems', directCognitionCount: 1 }),
        expect.objectContaining({ nodeKind: 'COLLECTION', displayName: 'parent', directCognitionCount: 1 }),
        expect.objectContaining({ nodeKind: 'COLLECTION', displayName: 'child', directCognitionCount: 0 }),
      ]),
    });
    expect(
      moc.detail({
        nodeKind: 'COLLECTION',
        nodeId: parent.collectionId,
        limit: 100,
        membershipCursor: null,
        collectionRelationCursor: null,
      }),
    ).toMatchObject({
      memberships: { rows: [expect.objectContaining({ cognitionId: 'moc-cognition' })] },
      collectionRelations: {
        rows: [{ direction: 'CHILD', collectionId: child.collectionId, displayName: 'child' }],
      },
    });

    database.run('DELETE FROM app_cognition_moc_edges');
    database.run('DELETE FROM app_cognition_moc_memberships');
    database.run('DELETE FROM app_cognition_moc_nodes');
    moc.applyTopics([topic.topicId]);
    moc.applyCollections([parent.collectionId, child.collectionId]);
    expect(moc.nodes({ limit: 100, cursor: null })).toEqual(first);

    organization.removeCollectionItem(parent.collectionId, 'moc-cognition');
    moc.applyCollections([parent.collectionId]);
    expect(moc.nodes({ limit: 100, cursor: null }).nodes.find((node) => node.nodeId === parent.collectionId)?.directCognitionCount).toBe(0);
    organization.deleteCollection(child.collectionId);
    moc.applyCollections([child.collectionId, parent.collectionId]);
    expect(moc.nodes({ limit: 100, cursor: null }).nodes.some((node) => node.nodeId === child.collectionId)).toBe(false);
  });

  it('keeps MOC membership pages snapshot-bounded, cursor-bound and current-only', () => {
    const { database, repository, organizationRepository } = setup();
    const organization = new CognitionOrganization(organizationRepository, () => 'user-1');
    const cognitionIds = Array.from({ length: 205 }, (_, index) => `paged-cognition-${index}`);
    const collection = database.transaction(() => {
      for (const [index, cognitionId] of cognitionIds.entries()) {
        insertFinalRevision(repository, cognitionId, `paged-r-${index}`, 'WorldClaim');
      }
      const created = organization.createCollection('paged collection', null, 'paged-collection');
      for (const cognitionId of cognitionIds) {
        organization.addCollectionItem(created.collectionId, cognitionId);
      }
      return created;
    });
    const hive = new CognitionHiveReadModel(database);
    database.transaction(() => hive.applyCognitions(cognitionIds));
    const moc = new CognitionMocReadModel(database);
    moc.applyCollections([collection.collectionId]);

    const first = moc.detail({
      nodeKind: 'COLLECTION',
      nodeId: collection.collectionId,
      limit: 100,
      membershipCursor: null,
      collectionRelationCursor: null,
    })!;
    const second = moc.detail({
      nodeKind: 'COLLECTION',
      nodeId: collection.collectionId,
      limit: 100,
      membershipCursor: first.memberships.nextCursor,
      collectionRelationCursor: null,
    })!;
    const forgedMembership = Buffer.from(
      JSON.stringify({
        ...JSON.parse(Buffer.from(first.memberships.nextCursor!, 'base64url').toString('utf8')),
        highSeq: Number.MAX_SAFE_INTEGER,
      }),
      'utf8',
    ).toString('base64url');
    expect(() =>
      moc.detail({
        nodeKind: 'COLLECTION',
        nodeId: collection.collectionId,
        limit: 100,
        membershipCursor: forgedMembership,
        collectionRelationCursor: null,
      }),
    ).toThrow(CognitionMocCursorInvalid);
    const third = moc.detail({
      nodeKind: 'COLLECTION',
      nodeId: collection.collectionId,
      limit: 100,
      membershipCursor: second.memberships.nextCursor,
      collectionRelationCursor: null,
    })!;
    const pagedIds = [...first.memberships.rows, ...second.memberships.rows, ...third.memberships.rows].map((membership) => membership.cognitionId);
    expect([first.memberships.rows.length, second.memberships.rows.length, third.memberships.rows.length]).toEqual([100, 100, 5]);
    expect(new Set(pagedIds).size).toBe(205);
    expect(third.memberships.nextCursor).toBeNull();
    const other = organization.createCollection('other collection', null, 'other-collection');
    moc.applyCollections([other.collectionId]);
    expect(() =>
      moc.detail({
        nodeKind: 'COLLECTION',
        nodeId: other.collectionId,
        limit: 100,
        membershipCursor: first.memberships.nextCursor,
        collectionRelationCursor: null,
      }),
    ).toThrow(CognitionMocCursorInvalid);

    database.run(`UPDATE cg_cognitions SET lifecycle_state='WITHDRAWN' WHERE cognition_id=?`, cognitionIds[0]!);
    database.transaction(() => hive.applyCognitions([cognitionIds[0]!]));
    moc.applyCognitionVisibility([cognitionIds[0]!]);
    const refreshed = moc.detail({
      nodeKind: 'COLLECTION',
      nodeId: collection.collectionId,
      limit: 100,
      membershipCursor: null,
      collectionRelationCursor: null,
    })!;
    expect(refreshed.node.directCognitionCount).toBe(204);
    expect(refreshed.memberships.rows.some((membership) => membership.cognitionId === cognitionIds[0])).toBe(false);
  });

  it('keeps MOC node pagination on one stable sequence snapshot', () => {
    const { database, repository, organizationRepository } = setup();
    insertFinalRevision(repository, 'node-page-cognition', 'node-page-r1', 'WorldClaim');
    const organization = new CognitionOrganization(organizationRepository, () => 'user-1');
    const topics = Array.from({ length: 101 }, (_, index) =>
      organization.createTopic(`topic ${String(index).padStart(3, '0')}`, 'node-page-cognition', `node-page-topic-${index}`),
    );
    const moc = new CognitionMocReadModel(database);
    moc.applyTopics(topics.map((topic) => topic.topicId));

    const first = moc.nodes({ limit: 100, cursor: null });
    const forged = Buffer.from(
      JSON.stringify({
        ...JSON.parse(Buffer.from(first.nextCursor!, 'base64url').toString('utf8')),
        highSeq: Number.MAX_SAFE_INTEGER,
      }),
      'utf8',
    ).toString('base64url');
    expect(() => moc.nodes({ limit: 100, cursor: forged })).toThrow(CognitionMocCursorInvalid);
    expect(first.nodes).toHaveLength(100);
    expect(first.nextCursor).not.toBeNull();
    const late = organization.createTopic('late topic', 'node-page-cognition', 'node-page-late-topic');
    moc.applyTopics([late.topicId]);
    const second = moc.nodes({ limit: 100, cursor: first.nextCursor });
    expect(second.nodes.map((node) => node.displayName)).toEqual(['topic 100']);
    expect(second.nextCursor).toBeNull();

    const freshFirst = moc.nodes({ limit: 100, cursor: null });
    const freshSecond = moc.nodes({ limit: 100, cursor: freshFirst.nextCursor });
    expect(freshSecond.nodes.map((node) => node.displayName)).toEqual(['topic 100', 'late topic']);
  });
});
