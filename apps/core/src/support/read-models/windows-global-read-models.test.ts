import { afterEach, describe, expect, it } from 'vitest';
import { createGlobalReadModelsTestHarness } from '../../test-support/global-read-models-test-support.js';

const harness = createGlobalReadModelsTestHarness();
const { setupWindows, drainReadModels } = harness;

afterEach(() => harness.cleanup());

describe('Windows global read-model strategy', () => {
  it('changes only the Sources claim batch while the canonical store owns the claim', async () => {
    const { database, imported, store, maintenance } = await setupWindows();
    await drainReadModels(maintenance, 20);
    store.recordOwnerChanges(
      Array.from({ length: 193 }, (_, index) => ({
        space: 'sources' as const,
        ownerKind: 'SOURCE' as const,
        ownerObjectId: imported.sourceId,
        dueAtMs: 30 + index,
        createdAtMs: 30 + index,
        summaryDelta: 0,
      })),
    );

    expect(maintenance.claimDue(1_000, 1)).toHaveLength(1);
    expect(
      database.get<{ count: number }>(
        `SELECT COUNT(*) AS count FROM app_projection_work_receipts
         WHERE projection_kind = 'SOURCES' AND status = 'processing'`,
      )?.count,
    ).toBe(192);
    expect(
      database.get<{ count: number }>(
        `SELECT COUNT(*) AS count FROM app_projection_work_receipts
         WHERE projection_kind = 'SOURCES' AND status = 'pending'`,
      )?.count,
    ).toBe(1);
  });

  it('publishes Hive inserts and conflict updates through the canonical Hive owner', async () => {
    const { database, hive, maintenance } = await setupWindows();
    await drainReadModels(maintenance, 20);
    expect(hive.cell('cognition-1')).toMatchObject({ title: 'One user has one global cognition space.' });

    database.run(`UPDATE cg_revisions SET statement = 'Updated on Windows.' WHERE cognitive_revision_id = 'revision-1'`);
    database.transaction(() => hive.applyCognitions(['cognition-1'], 41));
    expect(hive.cell('cognition-1')).toMatchObject({ title: 'Updated on Windows.', cognitiveRevisionId: 'revision-1' });
  });

  it('drains the normal Windows composition through the canonical owner to exact-current state', async () => {
    const { store, maintenance, sources } = await setupWindows();
    await drainReadModels(maintenance, 20);

    for (const space of ['sources', 'workshop', 'hive', 'garden'] as const) {
      expect(store.status(space, 20)).toMatchObject({ readiness: 'CURRENT', backlogCount: 0 });
    }
    expect(
      sources.count({
        sourceKind: null,
        coverageState: null,
        folderId: null,
        originAgentId: null,
        receivedAfterMs: null,
        receivedBeforeMs: null,
      }),
    ).toBe(1);
  });
});
