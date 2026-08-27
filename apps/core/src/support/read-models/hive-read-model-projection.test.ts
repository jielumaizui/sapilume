import { afterEach, describe, expect, it } from 'vitest';
import { CognitionHiveReadModel, hiveCellViewportQuery, HIVE_VIEWPORT_EDGES_SQL } from './cognition-hive-read-model.js';
import { createGlobalReadModelsTestHarness } from '../../test-support/global-read-models-test-support.js';

const harness = createGlobalReadModelsTestHarness();
const { setup, drainReadModels } = harness;
afterEach(harness.cleanup);

describe('Hive projection read model', () => {
  it('uses both viewport index axes for an exact tile', async () => {
    const { database } = await setup();
    const query = hiveCellViewportQuery({
      minTileQ: 26,
      maxTileQ: 26,
      minTileR: 6,
      maxTileR: 6,
      limit: 1_200,
    });
    const plan = database.all<{ detail: string }>(`EXPLAIN QUERY PLAN ${query.sql}`, ...query.parameters).map((step) => step.detail);
    expect(plan).toContain('SEARCH app_cognition_hive_cells USING INDEX app_cognition_hive_cells_viewport (tile_q=? AND tile_r=?)');
  });

  it('projects one Hive cognition without moving an unrelated persisted cell', async () => {
    const { imported, cognition, hive, maintenance } = await setup();
    await drainReadModels(maintenance);
    const original = hive.cell('cognition-1')!;
    const longUnicodeStatement = `${'a'.repeat(116)}😀😀😀😀😀`;

    cognition.insertTrigger({
      triggerId: 'trigger-0',
      kind: 'EXPLICIT_COMMAND',
      sourceRevisionId: imported.sourceRevisionId,
      observedDeletionGeneration: 0,
      processorVersion: 'test-v1',
      priority: 1,
      createdAtMs: 21,
      requestIdFingerprint: null,
      subjectKey: null,
    });
    cognition.insertOperation({
      operationId: 'operation-0',
      operationKind: 'INTERPRETATION',
      triggerId: 'trigger-0',
      state: 'completed',
      inputDigest: 'input-digest-0',
      permissionSnapshot: null,
      interpretationRounds: 1,
      retryCount: 0,
      nextRunAtMs: null,
      waitingDeadlineMs: null,
      lastErrorCode: null,
      claimToken: null,
      claimedAtMs: null,
      leaseUntilMs: null,
      resultRevisionId: 'revision-0',
      failureCode: null,
      createdAtMs: 21,
      updatedAtMs: 22,
      terminalAtMs: 22,
    });
    cognition.insertCognitionWithFirstRevision({
      cognitionId: 'cognition-0',
      revisionId: 'revision-0',
      statement: longUnicodeStatement,
      type: 'UserDecision',
      applicability: {
        summary: 'Hive stability',
        activities: [],
        objects: [],
        toolsTechnologies: ['Sapilume'],
        environments: [],
        audiences: [],
      },
      allowedInfluence: ['RETRIEVAL'],
      temporalValidity: { kind: 'STANDING' },
      uncertainty: 0,
      assertion: 'USER_CONFIRMED',
      createdByOperationId: 'operation-0',
      basisSpanRefs: [
        {
          evidenceSpanId: imported.evidenceSpanId,
          sourceRevisionId: imported.sourceRevisionId,
          sourceId: imported.sourceId,
          ordinal: 0,
        },
      ],
      createdAtMs: 22,
    });
    await drainReadModels(maintenance);

    expect(hive.cell('cognition-0')).toMatchObject({
      title: `${'a'.repeat(116)}😀…`,
    });
    expect(hive.cell('cognition-1')).toMatchObject({
      axialQ: original.axialQ,
      axialR: original.axialR,
      cognitiveRevisionId: original.cognitiveRevisionId,
      layoutVersion: original.layoutVersion,
    });
  });

  it('keeps cell positions stable while accepted relations project independently', async () => {
    const { database, imported, cognition, hive, maintenance } = await setup();
    await drainReadModels(maintenance);
    const insertCognition = (cognitionId: string, revisionId: string) => {
      cognition.insertCognitionWithFirstRevision({
        cognitionId,
        revisionId,
        statement: cognitionId,
        type: 'WorldClaim',
        applicability: {
          summary: 'Hive relation layout',
          activities: [],
          objects: [],
          toolsTechnologies: ['Sapilume'],
          environments: [],
          audiences: [],
        },
        allowedInfluence: ['RETRIEVAL'],
        temporalValidity: { kind: 'STANDING' },
        uncertainty: 0,
        assertion: 'AUTO_DERIVED',
        createdByOperationId: 'operation-1',
        basisSpanRefs: [
          {
            evidenceSpanId: imported.evidenceSpanId,
            sourceRevisionId: imported.sourceRevisionId,
            sourceId: imported.sourceId,
            ordinal: 0,
          },
        ],
        createdAtMs: 30,
      });
    };
    insertCognition('z-hub', 'revision-hub');
    insertCognition('a-isolated', 'revision-isolated');
    insertCognition('m-leaf', 'revision-leaf');
    database.run(
      `INSERT INTO cg_admission_decisions (
         admission_decision_id, operation_id, proposal_id, decision, reason_code,
         explanation, result_cognition_id, result_revision_id, created_at_ms
       ) VALUES (
         'decision-layout', 'operation-1', NULL, 'ACCEPT', 'TEST_LAYOUT',
         NULL, 'z-hub', 'revision-hub', 30
       )`,
    );
    cognition.insertSemanticRelation({
      relationId: 'relation-layout',
      fromRevisionId: 'revision-hub',
      toRevisionId: 'revision-leaf',
      relation: 'RELATED',
      admissionDecisionId: 'decision-layout',
      createdByOperationId: 'operation-1',
      explanation: null,
      createdAtMs: 30,
    });
    expect(
      database.all(
        `SELECT owner_kind, COUNT(*) AS count
       FROM app_projection_work_receipts
       WHERE projection_kind = 'HIVE' AND status = 'pending'
       GROUP BY owner_kind ORDER BY owner_kind`,
      ),
    ).toEqual([
      { owner_kind: 'COGNITION', count: 3 },
      { owner_kind: 'RELATION', count: 1 },
    ]);
    await drainReadModels(maintenance);

    const hub = hive.cell('z-hub')!;
    expect(
      database.all(
        `SELECT cognition_id FROM app_cognition_hive_cells
       WHERE cognition_id IN ('z-hub', 'a-isolated', 'm-leaf')
       ORDER BY position_seq`,
      ),
    ).toEqual([{ cognition_id: 'z-hub' }, { cognition_id: 'a-isolated' }, { cognition_id: 'm-leaf' }]);
    expect(
      database.get(
        `SELECT relation_id, cognition_id, related_cognition_id
       FROM app_cognition_hive_edges WHERE relation_id = 'relation-layout'`,
      ),
    ).toEqual({
      relation_id: 'relation-layout',
      cognition_id: 'z-hub',
      related_cognition_id: 'm-leaf',
    });

    cognition.insertRevisionSuccessor({
      revisionId: 'revision-hub-2',
      cognitionId: 'z-hub',
      revisionNo: 2,
      statement: 'updated hub',
      type: 'WorldClaim',
      applicability: {
        summary: 'Hive relation layout',
        activities: [],
        objects: [],
        toolsTechnologies: ['Sapilume'],
        environments: [],
        audiences: [],
      },
      allowedInfluence: ['RETRIEVAL'],
      temporalValidity: { kind: 'STANDING' },
      uncertainty: 0,
      assertion: 'AUTO_DERIVED',
      createdByOperationId: 'operation-1',
      parentRevisionId: 'revision-hub',
      parentRelation: 'REVISES',
      revisionLifecycle: 'ACTIVE',
      basisSpanRefs: [
        {
          evidenceSpanId: imported.evidenceSpanId,
          sourceRevisionId: imported.sourceRevisionId,
          ordinal: 0,
        },
      ],
      createdAtMs: 31,
    });
    expect(cognition.compareAndSwapHead('z-hub', 'revision-hub', 'revision-hub-2')).toBe(true);
    await drainReadModels(maintenance);
    expect(hive.cell('z-hub')).toMatchObject({
      axialQ: hub.axialQ,
      axialR: hub.axialR,
      cognitiveRevisionId: 'revision-hub-2',
      title: 'updated hub',
    });
    expect(database.get(`SELECT relation_id FROM app_cognition_hive_edges WHERE relation_id = 'relation-layout'`)).toBeUndefined();
  });

  it('keeps the 600 external-endpoint budget separate from the 2,400 edge budget', async () => {
    const { database, hive } = await setup();
    const cells = Array.from({ length: 701 }, (_, index) => ({
      id: `dense-${index.toString().padStart(4, '0')}`,
      revision: `dense-revision-${index.toString().padStart(4, '0')}`,
      q: 1_000 + index,
      tileQ: Math.floor((1_000 + index) / 8),
      position: 10_000 + index,
    }));
    database.run(
      `INSERT INTO app_cognition_hive_cells (
         cognition_id, cognitive_revision_id, title, cognition_type,
         axial_q, axial_r, tile_q, tile_r, layout_version, row_updated_at_ms, position_seq
       )
       SELECT json_extract(value, '$.id'), json_extract(value, '$.revision'),
              json_extract(value, '$.id'), 'WorldClaim', json_extract(value, '$.q'), 0,
              json_extract(value, '$.tileQ'), 0, 1, 1, json_extract(value, '$.position')
       FROM json_each(?)`,
      JSON.stringify(cells),
    );
    database.run(
      `INSERT INTO app_cognition_hive_edges (
         relation_id, cognition_id, related_cognition_id, relation_type
       )
       SELECT 'dense-relation-' || key,
              json_extract(value, '$.id'),
              json_extract(json_extract(?, '$[' || (CAST(key AS INTEGER) + 1) || ']'), '$.id'),
              'RELATED'
       FROM json_each(?) WHERE CAST(key AS INTEGER) < 700`,
      JSON.stringify(cells),
      JSON.stringify(cells),
    );

    const tile = hive.tile({
      minTileQ: 125,
      maxTileQ: 213,
      minTileR: 0,
      maxTileR: 0,
      limit: 1_200,
      edgeLimit: 2_400,
    });
    expect(tile.edges).toHaveLength(700);
    expect(tile.edgeWindow).toMatchObject({ hasMore: false, returnedCount: 700 });
  });

  it('chooses the same bounded relation window regardless of selected-cell input order', async () => {
    const { database } = await setup();
    const cells = ['a', 'b', 'x1', 'x2', 'x3', 'x4'];
    database.run(
      `INSERT INTO app_cognition_hive_cells (
         cognition_id, cognitive_revision_id, title, cognition_type,
         axial_q, axial_r, tile_q, tile_r, layout_version, row_updated_at_ms, position_seq
       ) SELECT value, 'revision-' || value, value, 'WorldClaim', key, 0, 0, 0, 1, 1, 100 + key
         FROM json_each(?)`,
      JSON.stringify(cells),
    );
    database.run(
      `INSERT INTO app_cognition_hive_edges (
         relation_id, cognition_id, related_cognition_id, relation_type
       ) VALUES
         ('relation-10', 'a', 'x1', 'RELATED'),
         ('relation-30', 'a', 'x2', 'RELATED'),
         ('relation-20', 'b', 'x3', 'RELATED'),
         ('relation-40', 'b', 'x4', 'RELATED')`,
    );
    const relationIds = (selected: readonly string[]) =>
      database.all<{ relation_id: string }>(HIVE_VIEWPORT_EDGES_SQL, JSON.stringify(selected), 2, 2, 2).map((row) => row.relation_id);
    expect(relationIds(['a', 'b'])).toEqual(['relation-10', 'relation-20']);
    expect(relationIds(['b', 'a'])).toEqual(['relation-10', 'relation-20']);
  });

  it('fails a Hive projection instead of publishing an empty normalized title', async () => {
    const { database, hive } = await setup();
    database.run(`UPDATE cg_revisions SET statement = ' \n\t ' WHERE cognitive_revision_id = 'revision-1'`);
    expect(() => hive.applyCognitions(['cognition-1'], 20)).toThrow('HIVE_CELL_TITLE_EMPTY');
  });

  it('rejects a non-progressing or oversized Hive values batch before projection starts', async () => {
    const { database } = await setup();
    expect(() => new CognitionHiveReadModel(database, { batchSize: 0, encoding: 'values' })).toThrow('HIVE_CELL_WRITE_STRATEGY_INVALID');
    expect(() => new CognitionHiveReadModel(database, { batchSize: 2_521, encoding: 'values' })).toThrow('HIVE_CELL_WRITE_STRATEGY_INVALID');
  });
});
