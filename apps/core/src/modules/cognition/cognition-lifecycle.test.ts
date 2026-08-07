import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  buildCognitionTestStack,
  captureTurn,
  driveAll,
  type CognitionTestStack,
} from '../../test-support/cognition-harness.js';

/**
 * F1-10 RED: direct cognition actions stay on the Cognition owner path. The
 * fixture only uses synthetic captured text and the normal MODEL/MAINTENANCE
 * lanes to create the starting cognition; the actions under test never call a
 * model or synthesize a replacement source.
 */
describe('Cognition correction, scope and withdrawal (F1-10)', () => {
  let dir: string;
  let stack: CognitionTestStack;

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'sapilume-cognition-lifecycle-'));
    stack = await buildCognitionTestStack(join(dir, 'test.db'));
  });

  afterEach(async () => {
    stack.db.close();
    await stack.server.stop();
    rmSync(dir, { recursive: true, force: true });
  });

  async function createCurrentCognition(): Promise<{
    cognitionId: string;
    sourceId: string;
    revisionId: string;
  }> {
    const source = captureTurn(stack, {
      prompt: 'Synthetic project preference for lifecycle coverage.',
      stop: 'Synthetic reply.',
      nativeTurnId: 'lifecycle-turn',
    });
    const submitted = stack.cognition.submit({
      kind: 'REMEMBER',
      channel: 'BROWSER',
      commandText: 'Remember this synthetic project preference.',
      projectId: stack.projectId,
      callerIdempotencyKey: 'seed-cognition',
      agentRegistrationId: null,
      targetHint: { kind: 'EVIDENCE_REFS', evidenceSpanIds: [source.promptSpanId] },
    });
    await driveAll(stack);
    const view = stack.cognition.commandView(submitted.operationId);
    expect(view).toMatchObject({ finalResult: 'SAVED', finalCognitionId: expect.any(String) });
    const cognitionId = view?.finalCognitionId;
    if (cognitionId === null || cognitionId === undefined) {
      throw new Error('seed cognition did not produce a cognition id');
    }
    const revisionId = stack.db.get<{ current_revision_id: string }>(
      'SELECT current_revision_id FROM cg_cognitions WHERE cognition_id = ?',
      cognitionId,
    )?.current_revision_id;
    if (revisionId === undefined) {
      throw new Error('seed cognition has no current revision');
    }
    return { cognitionId, sourceId: source.sourceId, revisionId };
  }

  it('captures the submitted head and turns a concurrent correction into an honest CAS conflict', async () => {
    const initial = await createCurrentCognition();
    const first = stack.cognition.submit({
      kind: 'CORRECT',
      channel: 'BROWSER',
      commandText: 'Corrected synthetic project preference.',
      projectId: stack.projectId,
      callerIdempotencyKey: 'correct-first',
      agentRegistrationId: null,
      targetHint: { kind: 'COGNITION_ID', cognitionId: initial.cognitionId },
    });
    const second = stack.cognition.submit({
      kind: 'CORRECT',
      channel: 'BROWSER',
      commandText: 'A conflicting correction of the same head.',
      projectId: stack.projectId,
      callerIdempotencyKey: 'correct-second',
      agentRegistrationId: null,
      targetHint: { kind: 'COGNITION_ID', cognitionId: initial.cognitionId },
    });

    await driveAll(stack);

    expect(stack.cognition.commandView(first.operationId)).toMatchObject({
      finalResult: 'SAVED',
      finalCognitionId: initial.cognitionId,
    });
    expect(stack.cognition.commandView(second.operationId)).toMatchObject({
      finalResult: 'CONFLICT_RETRY_REQUIRED',
      finalCognitionId: null,
    });
    const current = stack.db.get<{ current_revision_id: string }>(
      'SELECT current_revision_id FROM cg_cognitions WHERE cognition_id = ?',
      initial.cognitionId,
    )?.current_revision_id;
    if (current === undefined) {
      throw new Error('correction did not retain a current revision');
    }
    expect(current).not.toBe(initial.revisionId);
    expect(
      stack.db.get<{ relation: string }>(
        'SELECT relation FROM cg_revision_parents WHERE cognitive_revision_id = ?',
        current,
      ),
    ).toEqual({ relation: 'SUPERSEDES' });
  });

  it('makes an explicitly authorized USER_GLOBAL scope visible in another project through the bounded index', async () => {
    const initial = await createCurrentCognition();
    const otherProject = stack.userControl.createProject('Beta');
    const submitted = stack.cognition.submit({
      kind: 'CHANGE_SCOPE',
      channel: 'BROWSER',
      commandText: 'Use this across all projects.',
      projectId: stack.projectId,
      callerIdempotencyKey: 'scope-user-global',
      agentRegistrationId: null,
      targetHint: {
        kind: 'COGNITION_ID',
        cognitionId: initial.cognitionId,
        requestedScope: 'USER_GLOBAL',
      },
    });

    await driveAll(stack);

    expect(stack.cognition.commandView(submitted.operationId)).toMatchObject({
      finalResult: 'SAVED',
      finalCognitionId: initial.cognitionId,
    });
    const current = stack.db.get<{ current_revision_id: string }>(
      'SELECT current_revision_id FROM cg_cognitions WHERE cognition_id = ?',
      initial.cognitionId,
    )?.current_revision_id;
    expect(current).toEqual(expect.any(String));
    expect(
      stack.lexicalIndex.contextCandidates({
        terms: ['synthetic'],
        projectId: otherProject.projectId,
        agentRegistrationId: stack.registrationId,
        limit: 20,
      }),
    ).toContainEqual({ revisionId: current, cognitionId: initial.cognitionId });
    // USER_GLOBAL makes the cognition usable in Beta, but SourceEvidence
    // remains Project-safe: the detail rechecks provenance internally and
    // returns only opaque basis refs to the cross-project caller.
    expect(
      stack.cognition.inspectCurrentCognition(initial.cognitionId, otherProject.projectId),
    ).toMatchObject({
      revision: expect.objectContaining({ cognitionId: initial.cognitionId }),
      basis: [expect.objectContaining({ sourceId: initial.sourceId })],
    });

    const correction = stack.cognition.submit({
      kind: 'CORRECT',
      channel: 'BROWSER',
      commandText: 'Correct this global preference from the Beta project.',
      projectId: otherProject.projectId,
      callerIdempotencyKey: 'correct-user-global-from-beta',
      agentRegistrationId: null,
      targetHint: { kind: 'COGNITION_ID', cognitionId: initial.cognitionId },
    });
    await driveAll(stack);
    expect(stack.cognition.commandView(correction.operationId)).toMatchObject({
      finalResult: 'SAVED',
      finalCognitionId: initial.cognitionId,
    });
    expect(
      stack.cognition.inspectCurrentCognition(initial.cognitionId, otherProject.projectId),
    ).toMatchObject({
      revision: expect.objectContaining({
        cognitionId: initial.cognitionId,
        statement: 'Correct this global preference from the Beta project.',
        effectiveScope: 'USER_GLOBAL',
      }),
    });
  });

  it('changes scope to one registered project Agent without widening it to the whole project', async () => {
    const initial = await createCurrentCognition();
    const submitted = stack.cognition.submit({
      kind: 'CHANGE_SCOPE',
      channel: 'BROWSER',
      commandText: 'Use this only with the selected Agent in this project.',
      projectId: stack.projectId,
      callerIdempotencyKey: 'scope-project-agent',
      agentRegistrationId: null,
      targetHint: {
        kind: 'COGNITION_ID',
        cognitionId: initial.cognitionId,
        requestedScope: 'PROJECT_AGENT',
        scopeAgentRegistrationId: stack.registrationId,
      },
    });

    await driveAll(stack);

    expect(stack.cognition.commandView(submitted.operationId)).toMatchObject({
      finalResult: 'SAVED',
      finalCognitionId: initial.cognitionId,
    });
    const current = stack.db.get<{
      revision_id: string;
      effective_scope: string;
      scope_agent_registration_id: string | null;
    }>(
      `SELECT revision.cognitive_revision_id AS revision_id, revision.effective_scope,
              revision.scope_agent_registration_id
       FROM cg_cognitions cognition
       JOIN cg_revisions revision ON revision.cognitive_revision_id = cognition.current_revision_id
       WHERE cognition.cognition_id = ?`,
      initial.cognitionId,
    );
    expect(current).toMatchObject({
      revision_id: expect.any(String),
      effective_scope: 'PROJECT_AGENT',
      scope_agent_registration_id: stack.registrationId,
    });
    expect(
      stack.lexicalIndex.contextCandidates({
        terms: ['synthetic'],
        projectId: stack.projectId,
        agentRegistrationId: stack.registrationId,
        limit: 20,
      }),
    ).toContainEqual({ revisionId: current?.revision_id, cognitionId: initial.cognitionId });
  });

  it('withdraws cognition while preserving the original Source and Evidence', async () => {
    const initial = await createCurrentCognition();
    const submitted = stack.cognition.submit({
      kind: 'FORGET',
      channel: 'BROWSER',
      commandText: 'Withdraw this cognition without deleting its source.',
      projectId: stack.projectId,
      callerIdempotencyKey: 'forget-cognition',
      agentRegistrationId: null,
      targetHint: { kind: 'COGNITION_ID', cognitionId: initial.cognitionId },
    });

    await driveAll(stack);

    expect(stack.cognition.commandView(submitted.operationId)).toMatchObject({
      finalResult: 'SAVED',
      finalCognitionId: initial.cognitionId,
    });
    expect(
      stack.db.get<{ lifecycle: string }>(
        'SELECT lifecycle FROM cg_cognitions WHERE cognition_id = ?',
        initial.cognitionId,
      ),
    ).toEqual({ lifecycle: 'WITHDRAWN' });
    expect(
      stack.db.get<{ source_id: string }>('SELECT source_id FROM se_sources WHERE source_id = ?', initial.sourceId),
    ).toEqual({ source_id: initial.sourceId });
    expect(stack.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM se_evidence')).toMatchObject({ n: 2 });
  });

  it('re-evaluates mixed BASIS and SUPPORT provenance before deleting a source, then retracts when no BASIS remains', async () => {
    const sourceA = captureTurn(stack, {
      prompt: 'Synthetic source A for deletion propagation.',
      stop: 'Synthetic source A reply.',
      nativeTurnId: 'delete-source-a',
    });
    const sourceB = captureTurn(stack, {
      prompt: 'Synthetic source B that remains independently usable.',
      stop: 'Synthetic source B reply.',
      nativeTurnId: 'delete-source-b',
    });

    stack.server.interpretations = [{ statement: 'A cognition independently grounded in source B.' }];
    const supportOnly = stack.cognition.submit({
      kind: 'REMEMBER',
      channel: 'BROWSER',
      commandText: 'Remember the source B cognition.',
      projectId: stack.projectId,
      callerIdempotencyKey: 'delete-support-only',
      agentRegistrationId: null,
      targetHint: { kind: 'EVIDENCE_REFS', evidenceSpanIds: [sourceB.promptSpanId] },
    });
    await driveAll(stack);
    const supportCognitionId = stack.cognition.commandView(supportOnly.operationId)?.finalCognitionId;
    if (supportCognitionId === null || supportCognitionId === undefined) {
      throw new Error('support-only fixture did not create cognition');
    }
    const supportHead = stack.db.get<{ current_revision_id: string }>(
      'SELECT current_revision_id FROM cg_cognitions WHERE cognition_id = ?',
      supportCognitionId,
    )?.current_revision_id;
    if (supportHead === undefined) {
      throw new Error('support-only fixture has no head');
    }
    // This is canonical test setup for a relation-support link: the normal
    // model fixture emits BASIS links only, while deletion must remove both.
    stack.db.run(
      `INSERT INTO cg_revision_evidence
         (cognitive_revision_id, evidence_span_id, source_revision_id, link_role, ordinal)
       VALUES (?, ?, ?, 'SUPPORT', 1)`,
      supportHead,
      sourceA.promptSpanId,
      sourceA.promptRevisionId,
    );

    stack.server.interpretations = [{ statement: 'A cognition grounded in both source A and source B.' }];
    const mixedBasis = stack.cognition.submit({
      kind: 'REMEMBER',
      channel: 'BROWSER',
      commandText: 'Remember the combined sources.',
      projectId: stack.projectId,
      callerIdempotencyKey: 'delete-mixed-basis',
      agentRegistrationId: null,
      targetHint: {
        kind: 'EVIDENCE_REFS',
        evidenceSpanIds: [sourceA.promptSpanId, sourceB.promptSpanId],
      },
    });
    await driveAll(stack);
    const mixedCognitionId = stack.cognition.commandView(mixedBasis.operationId)?.finalCognitionId;
    if (mixedCognitionId === null || mixedCognitionId === undefined) {
      throw new Error('mixed-basis fixture did not create cognition');
    }

    expect(stack.dataLifecycle.requestDeleteSource(sourceA.sourceId)).toMatchObject({ completed: true });
    await driveAll(stack);

    for (const cognitionId of [supportCognitionId, mixedCognitionId]) {
      const head = stack.db.get<{ current_revision_id: string; lifecycle: string }>(
        'SELECT current_revision_id, lifecycle FROM cg_cognitions WHERE cognition_id = ?',
        cognitionId,
      );
      expect(head).toMatchObject({ current_revision_id: expect.any(String), lifecycle: 'ACTIVE' });
      const links = stack.db.all<{ source_revision_id: string; link_role: string }>(
        `SELECT source_revision_id, link_role FROM cg_revision_evidence
         WHERE cognitive_revision_id = ? ORDER BY link_role, ordinal`,
        head?.current_revision_id as string,
      );
      expect(links).toEqual([{ source_revision_id: sourceB.promptRevisionId, link_role: 'BASIS' }]);
    }
    expect(stack.db.get('SELECT source_id FROM se_sources WHERE source_id = ?', sourceA.sourceId)).toBeUndefined();

    expect(stack.dataLifecycle.requestDeleteSource(sourceB.sourceId)).toMatchObject({ completed: true });
    await driveAll(stack);

    for (const cognitionId of [supportCognitionId, mixedCognitionId]) {
      const retraction = stack.db.get<{ current_revision_id: string; lifecycle: string }>(
        'SELECT current_revision_id, lifecycle FROM cg_cognitions WHERE cognition_id = ?',
        cognitionId,
      );
      expect(retraction).toMatchObject({ lifecycle: 'WITHDRAWN' });
      expect(
        stack.db.get<{ statement: string }>(
          'SELECT statement FROM cg_revisions WHERE cognitive_revision_id = ?',
          retraction?.current_revision_id as string,
        ),
      ).toEqual({ statement: 'Cognition retracted because its supporting source was deleted.' });
    }
    expect(stack.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM app_cognition_fts')).toEqual({ n: 0 });
  });

  it('keeps a deleted-source cognition suspended and its bytes unreadable when re-evaluation fails, then retries the same operation', async () => {
    const initial = await createCurrentCognition();
    const source = stack.sourceEvidence.findSourceById(initial.sourceId);
    if (source === null) {
      throw new Error('seed source is unavailable before deletion');
    }

    // The source barrier and the separate suspender receipt commit before
    // Cognition's successor transaction. This simulates a real late
    // re-evaluation failure without weakening either owner boundary.
    stack.db.exec(`
      CREATE TRIGGER test_reject_cognition_successor
      BEFORE INSERT ON cg_revisions
      BEGIN
        SELECT RAISE(FAIL, 'test source-change re-evaluation failure');
      END;
    `);
    const requested = stack.dataLifecycle.requestDeleteSource(
      initial.sourceId,
      source.sourceGeneration,
    );

    expect(requested).toMatchObject({ completed: false, status: 'pending' });
    expect(
      stack.db.get<{ n: number }>(
        `SELECT COUNT(*) AS n FROM cg_source_change_suspensions
         WHERE cognition_id = ?`,
        initial.cognitionId,
      ),
    ).toEqual({ n: 1 });
    expect(stack.sourceEvidence.findSourceById(initial.sourceId)).toBeNull();
    expect(stack.sourceEvidence.inspectSource(initial.sourceId, stack.projectId)).toBeNull();
    expect(stack.cognition.inspectCurrentCognition(initial.cognitionId, stack.projectId)).toBeNull();
    expect(stack.cognition.readCurrent([initial.revisionId])).toEqual([]);

    stack.db.exec('DROP TRIGGER test_reject_cognition_successor;');
    for (let pass = 0; pass < 10; pass += 1) {
      if (stack.dataLifecycle.sourceDeletionOperationView(requested.operationId)?.completed === true) {
        break;
      }
      const claims = stack.dataLifecycle.claimDue(Date.now() + 10_000, 20);
      expect(claims).not.toHaveLength(0);
      for (const claim of claims) {
        await stack.dataLifecycle.executeClaim(claim, new AbortController().signal);
      }
    }

    expect(stack.dataLifecycle.sourceDeletionOperationView(requested.operationId)).toMatchObject({
      operationId: requested.operationId,
      deletionGeneration: requested.generation,
      status: 'completed',
      completed: true,
      failure: null,
    });
    expect(
      stack.db.get<{ n: number }>(
        `SELECT COUNT(*) AS n FROM cg_source_change_suspensions
         WHERE cognition_id = ?`,
        initial.cognitionId,
      ),
    ).toEqual({ n: 0 });
    expect(
      stack.db.get<{ lifecycle: string }>(
        'SELECT lifecycle FROM cg_cognitions WHERE cognition_id = ?',
        initial.cognitionId,
      ),
    ).toEqual({ lifecycle: 'WITHDRAWN' });
    expect(stack.db.get('SELECT source_id FROM se_sources WHERE source_id = ?', initial.sourceId)).toBeUndefined();
  });

  it('replays a restored conversation Tombstone through the SOURCE_ID graph before source erasure', async () => {
    const initial = await createCurrentCognition();
    const targetKey = stack.db.get<{ source_key: string }>(
      'SELECT source_key FROM se_sources WHERE source_id = ?',
      initial.sourceId,
    )?.source_key;
    if (targetKey === undefined) {
      throw new Error('seed source has no conversation target key');
    }
    stack.db.run(
      `INSERT INTO dl_deletion_generations
         (target_type, target_key, generation, updated_at_ms)
       VALUES ('source', ?, 1, 1)`,
      targetKey,
    );
    stack.db.run(
      `INSERT INTO dl_deletion_tombstones
         (tombstone_id, target_type, target_key, generation, source_generation, source_id, created_at_ms)
       VALUES ('restore-tombstone', 'source', ?, 1, 1, ?, 1)`,
      targetKey,
      initial.sourceId,
    );

    stack.dataLifecycle.replayDeletionBarriers();

    // The staging source is present at replay start, but restoration must
    // still use the canonical SOURCE_ID operation so FTS and Cognition run
    // before SourceEvidence removes the physical records.
    expect(
      stack.db.get<{ lifecycle: string }>(
        'SELECT lifecycle FROM cg_cognitions WHERE cognition_id = ?',
        initial.cognitionId,
      ),
    ).toEqual({ lifecycle: 'WITHDRAWN' });
    expect(
      stack.db.get('SELECT source_id FROM se_sources WHERE source_id = ?', initial.sourceId),
    ).toBeUndefined();
    expect(stack.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM app_cognition_fts')).toEqual({ n: 0 });
  });
});
