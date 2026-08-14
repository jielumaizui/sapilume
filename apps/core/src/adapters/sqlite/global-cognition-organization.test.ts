import { afterEach, describe, expect, it } from 'vitest';
import {
  createGlobalCognitionTestHarness,
  broadApplicability,
  CognitionOrganization,
  CognitionOrganizationConflict,
  CognitionOrganizationCursorInvalid,
  CognitionOrganizationInvalid,
  contextWatermark,
  insertFinalRevision,
  isStrictApplicabilityNarrowing,
} from './global-cognition-test-support.js';

const harness = createGlobalCognitionTestHarness();
const { setup } = harness;
afterEach(harness.cleanup);

describe('global Cognition organization', () => {
  it('accepts NARROWS only for a strict typed applicability subset', () => {
    expect(isStrictApplicabilityNarrowing(
      { ...broadApplicability, activities: ['coding'] },
      broadApplicability,
    )).toBe(true);
    expect(isStrictApplicabilityNarrowing(broadApplicability, broadApplicability)).toBe(false);
    expect(isStrictApplicabilityNarrowing(
      { ...broadApplicability, activities: ['deploy'] },
      broadApplicability,
    )).toBe(false);
    expect(isStrictApplicabilityNarrowing(
      { ...broadApplicability, activities: [] },
      broadApplicability,
    )).toBe(false);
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
    expect(organization.createTopic(' architecture ', 'organized-cognition', 'topic-create-1'))
      .toEqual(userTopic);
    expect(contextWatermark(database)).toBe(watermarkAfterTopic);
    expect(() => organization.createTopic('different', 'organized-cognition', 'topic-create-1'))
      .toThrowError(CognitionOrganizationConflict);

    const parent = organization.createCollection('parent', null, 'collection-create-parent-1');
    expect(organization.createCollection('parent', null, 'collection-create-parent-1')).toEqual(parent);
    expect(() => organization.createCollection(
      'parent',
      'organized-cognition',
      'collection-create-parent-1',
    )).toThrowError(CognitionOrganizationConflict);
    const child = organization.createCollection('child', null, 'collection-create-child-1');
    const grandchild = organization.createCollection('grandchild', null, 'collection-create-grandchild-1');
    organization.nestCollection(parent.collectionId, child.collectionId);
    organization.nestCollection(child.collectionId, grandchild.collectionId);
    expect(() => organization.nestCollection(grandchild.collectionId, parent.collectionId))
      .toThrowError(CognitionOrganizationConflict);
    organization.addCollectionItem(parent.collectionId, 'organized-cognition');
    organization.addCollectionItem(child.collectionId, 'organized-cognition');
    expect(organization.inspect('organized-cognition')).toMatchObject({
      cognitionId: 'organized-cognition',
      topics: [
        expect.objectContaining({ displayName: 'systems' }),
        expect.objectContaining({ displayName: 'architecture' }),
      ],
      collections: [
        expect.objectContaining({ displayName: 'parent' }),
        expect.objectContaining({ displayName: 'child' }),
      ],
      nextCursor: null,
    });
    expect(database.get<{ count: number }>(
      `SELECT COUNT(*) AS count FROM cg_collection_items
       WHERE cognition_id = 'organized-cognition'`,
    )?.count).toBe(2);

    organization.deleteCollection(parent.collectionId);
    expect(database.get(
      `SELECT cognition_id, current_revision_id, lifecycle_state
       FROM cg_cognitions WHERE cognition_id = 'organized-cognition'`,
    )).toEqual({
      cognition_id: 'organized-cognition',
      current_revision_id: 'organized-r1',
      lifecycle_state: 'ACTIVE',
    });
    expect(database.get<{ count: number }>(
      `SELECT COUNT(*) AS count FROM cg_collection_items
       WHERE cognition_id = 'organized-cognition'`,
    )?.count).toBe(1);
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
    expect(() => organization.inspect('other-cognition', {
      cursor: first!.nextCursor!,
      limit: 1,
    })).toThrowError(CognitionOrganizationCursorInvalid);

    organization.createTopic('after-snapshot', 'organized-cognition', 'topic-page-late');
    const snapshotNames = [...first!.topics.map((topic) => topic.displayName)];
    let cursor = first!.nextCursor;
    while (cursor !== null) {
      const page = organization.inspect('organized-cognition', { cursor, limit: 1 });
      expect(page).not.toBeNull();
      snapshotNames.push(...page!.topics.map((topic) => topic.displayName));
      cursor = page!.nextCursor;
    }
    expect(snapshotNames).toEqual(['one', 'two', 'three']);

    const freshNames: string[] = [];
    cursor = null;
    do {
      const page = organization.inspect('organized-cognition', { cursor, limit: 1 });
      expect(page).not.toBeNull();
      freshNames.push(...page!.topics.map((topic) => topic.displayName));
      cursor = page!.nextCursor;
    } while (cursor !== null);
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

    const parent = organization.createCollection(
      'parent',
      'organized-cognition',
      'collection-create-parent-2',
    );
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
    expect(() => organization.removeCollectionItem('missing', 'organized-cognition'))
      .toThrowError(CognitionOrganizationConflict);
    expect(() => organization.removeTopicMembership(topic.topicId, 'missing'))
      .toThrowError(CognitionOrganizationConflict);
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

    expect(() => organization.createCollection('界'.repeat(171), null, 'oversize-collection'))
      .toThrowError(CognitionOrganizationInvalid);
    expect(() => organization.setDeliveryException('exception-cognition', 'agent-1', 'ALLOW'))
      .toThrowError(CognitionOrganizationConflict);
    const contextBeforeInvalidAgent = contextWatermark(database);
    expect(() => organization.setDeliveryException('exception-cognition', 'missing-agent', 'DENY'))
      .toThrowError(CognitionOrganizationConflict);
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
  });});
