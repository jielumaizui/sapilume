import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  buildCognitionTestStack,
  captureTurn,
  driveAll,
  wakeStream,
  type CognitionTestStack,
} from '../../test-support/cognition-harness.js';
import { COGNITION_SEMANTIC_REBASE_MAX_KEY } from './cognition.js';
import { CognitionLexicalIndexStale } from './cognition-contract.js';

/**
 * F1-07 RED: revision relations, scope variants and semantic conflict closure
 * (implementation plan §11 F1-07). The F1-06 empty `candidateRevisions` now
 * carries scope-compatible, owner-re-judged current heads into the model
 * request; the model judges the relation and the owner verifies it before any
 * write: SAME reinforces (never duplicates), a scoped variant commits with a
 * NARROWS relation (never merges), an obvious WorldClaim CONTRADICTS coexists,
 * and an explicit command confirming an auto-derived cognition writes a
 * confirmation revision on the same cognition. Head updates stay CAS; a lost
 * race rebases semantically at most `cognition.semantic_rebase.max` times and
 * then lands in the explicit conflict state. F1-10 direct successors use
 * SUPERSEDES but must never masquerade as semantic relations.
 */

interface RecordedCandidate {
  readonly revisionId: string;
  readonly statement: string;
}

/** The candidates one recorded model request carried (the wire truth). */
function candidatesOfLastRequest(stack: CognitionTestStack): readonly RecordedCandidate[] {
  const body = stack.server.recorded.at(-1);
  if (body === undefined) {
    return [];
  }
  const messages = body['messages'] as Array<{ role: string; content: string }>;
  const userPayload = JSON.parse(
    messages.find((message) => message.role === 'user')?.content ?? '{}',
  ) as { candidateRevisions?: RecordedCandidate[] };
  return userPayload.candidateRevisions ?? [];
}

describe('Cognition revision relations and semantic conflict (F1-07)', () => {
  let dir: string;
  let stack: CognitionTestStack;

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'sapilume-relations-'));
    stack = await buildCognitionTestStack(join(dir, 'test.db'));
  });

  afterEach(async () => {
    stack.db.close();
    rmSync(dir, { recursive: true, force: true });
    await stack.server.stop();
  });

  function submitExplicit(
    spanId: string,
    key: string,
    input: { channel?: 'BROWSER' | 'MCP'; projectId?: string } = {},
  ): string {
    const channel = input.channel ?? 'BROWSER';
    return stack.cognition.submit({
      kind: 'REMEMBER',
      channel,
      commandText: '记住这个',
      projectId: input.projectId ?? stack.projectId,
      callerIdempotencyKey: key,
      agentRegistrationId: channel === 'MCP' ? stack.registrationId : null,
      targetHint: { kind: 'EVIDENCE_REFS', evidenceSpanIds: [spanId] },
    }).operationId;
  }

  function countRows(table: string): number {
    return stack.db.get<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table}`)?.n ?? -1;
  }

  function headRevisionId(cognitionId: string): string {
    const head = stack.db.get<{ current_revision_id: string }>(
      'SELECT current_revision_id FROM cg_cognitions WHERE cognition_id = ?',
      cognitionId,
    );
    expect(head).toBeDefined();
    return head?.current_revision_id as string;
  }

  function basisSpanIds(revisionId: string): readonly string[] {
    return stack.db
      .all<{ evidence_span_id: string }>(
        `SELECT evidence_span_id FROM cg_revision_evidence
         WHERE cognitive_revision_id = ? AND link_role = 'BASIS' ORDER BY ordinal`,
        revisionId,
      )
      .map((row) => row.evidence_span_id);
  }

  it('recalls only scope-compatible current heads into the model request candidates', async () => {
    const firstTurn = captureTurn(stack, {
      prompt: 'the orchard has three trees',
      stop: 'noted',
      nativeTurnId: 'turn-1',
    });
    stack.server.interpretations = [{ statement: 'The orchard has three trees.' }];
    const first = submitExplicit(firstTurn.promptSpanId, 'key-recall-1');
    await driveAll(stack);
    expect(stack.cognition.commandView(first)?.finalResult).toBe('SAVED');
    const firstCognitionId = stack.cognition.commandView(first)?.finalCognitionId as string;
    const firstHeadId = headRevisionId(firstCognitionId);

    // A different Project carries the same statement: never recalled here.
    const projectB = stack.userControl.createProject('Beta').projectId;
    stack.dataLifecycle.grantScopedUse({
      useKind: 'COGNITION_MODEL_PROCESSING',
      userId: stack.userId,
      projectId: projectB,
      processingLocation: 'LOCAL',
      providerId: 'profile-1',
      profileGeneration: 1,
    });
    const betaTurn = captureTurn(stack, {
      prompt: 'the orchard has three trees',
      stop: 'noted',
      nativeTurnId: 'turn-b1',
      projectId: projectB,
    });
    const betaCommand = submitExplicit(betaTurn.promptSpanId, 'key-recall-b', {
      projectId: projectB,
    });
    await driveAll(stack);
    expect(stack.cognition.commandView(betaCommand)?.finalResult).toBe('SAVED');
    const betaHeadId = headRevisionId(
      stack.cognition.commandView(betaCommand)?.finalCognitionId as string,
    );

    const secondTurn = captureTurn(stack, {
      prompt: 'the orchard has three trees',
      stop: 'right',
      nativeTurnId: 'turn-2',
    });
    stack.server.interpretations = [{ statement: 'A completely separate remark.' }];
    const second = submitExplicit(secondTurn.promptSpanId, 'key-recall-2');
    await driveAll(stack);
    expect(stack.cognition.commandView(second)?.finalResult).toBe('SAVED');

    // The request carried the own-Project head, never the other Project's.
    const candidates = candidatesOfLastRequest(stack);
    expect(candidates.map((candidate) => candidate.revisionId)).toEqual([firstHeadId]);
    expect(candidates.map((candidate) => candidate.revisionId)).not.toContain(betaHeadId);
    expect(candidates[0]?.statement).toBe('The orchard has three trees.');
    expect(candidates.length).toBeLessThanOrEqual(8);
    // No relation claim from the model: nothing merged, nothing related.
    expect(countRows('cg_cognitions')).toBe(3);
    expect(countRows('cg_semantic_relations')).toBe(0);
  });

  it('a model-judged SAME reinforces the candidate instead of duplicating it', async () => {
    const firstTurn = captureTurn(stack, {
      prompt: 'the orchard has three trees',
      stop: 'noted',
      nativeTurnId: 'turn-1',
    });
    stack.server.interpretations = [{ statement: 'The orchard has three trees.' }];
    const first = submitExplicit(firstTurn.promptSpanId, 'key-same-1');
    await driveAll(stack);
    const cognitionId = stack.cognition.commandView(first)?.finalCognitionId as string;
    const firstHeadId = headRevisionId(cognitionId);

    // Same span text (so the lexical recall lists the candidate) but a
    // different canonical statement digest: only the model's SAME judgment
    // can converge them.
    const secondTurn = captureTurn(stack, {
      prompt: 'the orchard has three trees',
      stop: 'understood',
      nativeTurnId: 'turn-2',
    });
    stack.server.interpretations = [
      {
        statement: 'The orchard holds a trio of trees.',
        relation: { revisionId: firstHeadId, kind: 'SAME' },
      },
    ];
    const second = submitExplicit(secondTurn.promptSpanId, 'key-same-2');
    await driveAll(stack);
    const secondView = stack.cognition.commandView(second);
    expect(secondView?.finalResult).toBe('SAVED');
    expect(secondView?.finalDetailCode).toBe('REINFORCED_EXISTING_COGNITION');
    expect(secondView?.finalCognitionId).toBe(cognitionId);

    expect(countRows('cg_cognitions')).toBe(1);
    expect(countRows('cg_revisions')).toBe(2);
    const successorId = headRevisionId(cognitionId);
    expect(successorId).not.toBe(firstHeadId);
    // The existing canonical statement survives the reinforcement.
    expect(
      stack.db.get<{ statement: string }>(
        'SELECT statement FROM cg_revisions WHERE cognitive_revision_id = ?',
        successorId,
      )?.statement,
    ).toBe('The orchard has three trees.');
    expect(
      stack.db.get<{ relation: string }>(
        'SELECT relation FROM cg_revision_parents WHERE cognitive_revision_id = ?',
        successorId,
      )?.relation,
    ).toBe('REINFORCEMENT');
    expect([...basisSpanIds(successorId)].sort()).toEqual(
      [firstTurn.promptSpanId, secondTurn.promptSpanId].sort(),
    );
    expect(countRows('cg_semantic_relations')).toBe(0);
  });

  it('never merges or relates equal statements whose temporal facts differ', async () => {
    const turn = captureTurn(stack, {
      prompt: 'the orchard opens in spring',
      stop: 'noted',
      nativeTurnId: 'turn-temporal-1',
    });
    stack.server.interpretations = [
      {
        statement: 'The orchard opens in spring.',
        temporalValidity: { kind: 'EFFECTIVE_FROM', effectiveFromMs: 1_700_000_000_000 },
      },
    ];
    const first = submitExplicit(turn.promptSpanId, 'key-temporal-1');
    await driveAll(stack);
    const firstView = stack.cognition.commandView(first);
    expect(firstView?.finalResult).toBe('SAVED');
    const firstCognitionId = firstView?.finalCognitionId as string;
    const firstHeadId = headRevisionId(firstCognitionId);

    // Same source span and canonical statement. If temporal validity were not
    // part of proposal and relation identity, this would incorrectly become a
    // NO_CHANGE or a SAME reinforcement.
    stack.server.interpretations = [
      {
        statement: 'The orchard opens in spring.',
        temporalValidity: { kind: 'EFFECTIVE_FROM', effectiveFromMs: 1_700_000_000_001 },
        relation: { revisionId: firstHeadId, kind: 'SAME' },
      },
    ];
    const second = submitExplicit(turn.promptSpanId, 'key-temporal-2');
    await driveAll(stack);
    const secondView = stack.cognition.commandView(second);

    expect(secondView?.finalResult).toBe('SAVED');
    expect(secondView?.finalDetailCode).not.toBe('REINFORCED_EXISTING_COGNITION');
    expect(secondView?.finalCognitionId).not.toBe(firstCognitionId);
    expect(countRows('cg_cognitions')).toBe(2);
    expect(countRows('cg_revisions')).toBe(2);
    expect(countRows('cg_revision_parents')).toBe(0);
    expect(countRows('cg_semantic_relations')).toBe(0);
    expect(
      stack.db.all<{ effective_from_ms: number }>(
        `SELECT effective_from_ms FROM cg_revisions
         WHERE temporal_validity = 'EFFECTIVE_FROM' ORDER BY effective_from_ms`,
      ),
    ).toEqual([{ effective_from_ms: 1_700_000_000_000 }, { effective_from_ms: 1_700_000_000_001 }]);
  });

  it('a different Project is never recalled, related or merged', async () => {
    const firstTurn = captureTurn(stack, {
      prompt: 'the orchard has three trees',
      stop: 'noted',
      nativeTurnId: 'turn-1',
    });
    stack.server.interpretations = [{ statement: 'The orchard has three trees.' }];
    const first = submitExplicit(firstTurn.promptSpanId, 'key-iso-1');
    await driveAll(stack);
    expect(stack.cognition.commandView(first)?.finalResult).toBe('SAVED');

    const projectB = stack.userControl.createProject('Beta').projectId;
    stack.dataLifecycle.grantScopedUse({
      useKind: 'COGNITION_MODEL_PROCESSING',
      userId: stack.userId,
      projectId: projectB,
      processingLocation: 'LOCAL',
      providerId: 'profile-1',
      profileGeneration: 1,
    });
    const betaTurn = captureTurn(stack, {
      prompt: 'the orchard has three trees',
      stop: 'noted',
      nativeTurnId: 'turn-b1',
      projectId: projectB,
    });
    const beta = submitExplicit(betaTurn.promptSpanId, 'key-iso-b', { projectId: projectB });
    await driveAll(stack);
    expect(stack.cognition.commandView(beta)?.finalResult).toBe('SAVED');

    // The other Project's head was not even visible to the model.
    expect(candidatesOfLastRequest(stack)).toEqual([]);
    expect(countRows('cg_cognitions')).toBe(2);
    expect(countRows('cg_revision_parents')).toBe(0);
    expect(countRows('cg_semantic_relations')).toBe(0);
  });

  it('a relation claim across types is dropped and never merges', async () => {
    const firstTurn = captureTurn(stack, {
      prompt: 'the release freezes on Friday',
      stop: 'noted',
      nativeTurnId: 'turn-1',
    });
    stack.server.interpretations = [
      { statement: 'The release freezes on Friday.', type: 'UserPreference' },
    ];
    const first = submitExplicit(firstTurn.promptSpanId, 'key-xtype-1');
    await driveAll(stack);
    const firstHeadId = headRevisionId(
      stack.cognition.commandView(first)?.finalCognitionId as string,
    );

    const secondTurn = captureTurn(stack, {
      prompt: 'the release freezes on Friday',
      stop: 'right',
      nativeTurnId: 'turn-2',
    });
    // The model may see the UserPreference candidate (recall is type-agnostic)
    // and claims SAME, but the owner verifies: a type mismatch never merges.
    stack.server.interpretations = [
      {
        statement: 'The release freezes on Friday.',
        type: 'WorldClaim',
        relation: { revisionId: firstHeadId, kind: 'SAME' },
      },
    ];
    const second = submitExplicit(secondTurn.promptSpanId, 'key-xtype-2');
    await driveAll(stack);
    const secondView = stack.cognition.commandView(second);
    expect(secondView?.finalResult).toBe('SAVED');
    expect(secondView?.finalDetailCode).not.toBe('REINFORCED_EXISTING_COGNITION');
    expect(countRows('cg_cognitions')).toBe(2);
    expect(countRows('cg_revision_parents')).toBe(0);
    expect(countRows('cg_semantic_relations')).toBe(0);
  });

  it('a scoped variant commits with a NARROWS relation instead of merging', async () => {
    const firstTurn = captureTurn(stack, {
      prompt: 'the orchard gate is blue',
      stop: 'noted',
      nativeTurnId: 'turn-1',
    });
    stack.server.interpretations = [{ statement: 'The orchard gate is blue.' }];
    const first = submitExplicit(firstTurn.promptSpanId, 'key-narrow-1');
    await driveAll(stack);
    const wideCognitionId = stack.cognition.commandView(first)?.finalCognitionId as string;
    const wideHeadId = headRevisionId(wideCognitionId);

    // An Agent-scoped command proposes the same statement for this Agent only:
    // a scoped variant, not a duplicate.
    const secondTurn = captureTurn(stack, {
      prompt: 'the orchard gate is blue',
      stop: 'right',
      nativeTurnId: 'turn-2',
    });
    stack.server.interpretations = [
      {
        statement: 'The orchard gate is blue.',
        scope: 'PROJECT_AGENT',
        relation: { revisionId: wideHeadId, kind: 'NARROWS' },
      },
    ];
    const second = submitExplicit(secondTurn.promptSpanId, 'key-narrow-2', { channel: 'MCP' });
    await driveAll(stack);
    const secondView = stack.cognition.commandView(second);
    expect(secondView?.finalResult).toBe('SAVED');
    const narrowCognitionId = secondView?.finalCognitionId as string;
    expect(narrowCognitionId).not.toBe(wideCognitionId);

    expect(countRows('cg_cognitions')).toBe(2);
    expect(countRows('cg_revision_parents')).toBe(0);
    const narrowHeadId = headRevisionId(narrowCognitionId);
    const relation = stack.db.get<{
      revision_id: string;
      related_revision_id: string;
      relation: string;
    }>(
      'SELECT revision_id, related_revision_id, relation FROM cg_semantic_relations',
    );
    expect(relation).toMatchObject({
      revision_id: narrowHeadId,
      related_revision_id: wideHeadId,
      relation: 'NARROWS',
    });
    // Both stay active and readable; the wide head did not move.
    expect(headRevisionId(wideCognitionId)).toBe(wideHeadId);
    const readable = stack.cognition.readCurrent([wideHeadId, narrowHeadId]);
    expect(readable.map((entry) => entry.revisionId).sort()).toEqual(
      [wideHeadId, narrowHeadId].sort(),
    );
    expect(
      readable.find((entry) => entry.revisionId === narrowHeadId)?.effectiveScope,
    ).toBe('PROJECT_AGENT');
  });

  it('an obvious WorldClaim contradiction coexists with a CONTRADICTS relation', async () => {
    const firstTurn = captureTurn(stack, {
      prompt: 'the release freezes on Friday',
      stop: 'noted',
      nativeTurnId: 'turn-1',
    });
    stack.server.interpretations = [
      { statement: 'The release freezes on Friday.', type: 'WorldClaim' },
    ];
    const first = submitExplicit(firstTurn.promptSpanId, 'key-contra-1');
    await driveAll(stack);
    const firstCognitionId = stack.cognition.commandView(first)?.finalCognitionId as string;
    const firstHeadId = headRevisionId(firstCognitionId);

    const secondTurn = captureTurn(stack, {
      prompt: 'the release freezes on Friday',
      stop: 'actually it moved',
      nativeTurnId: 'turn-2',
    });
    stack.server.interpretations = [
      {
        statement: 'The release does not freeze on Friday.',
        type: 'WorldClaim',
        relation: { revisionId: firstHeadId, kind: 'CONTRADICTS' },
      },
    ];
    const second = submitExplicit(secondTurn.promptSpanId, 'key-contra-2');
    await driveAll(stack);
    const secondView = stack.cognition.commandView(second);
    expect(secondView?.finalResult).toBe('SAVED');
    const secondCognitionId = secondView?.finalCognitionId as string;
    expect(secondCognitionId).not.toBe(firstCognitionId);

    // Both stay active, both stay source-asserted and unverified.
    expect(countRows('cg_cognitions')).toBe(2);
    const relation = stack.db.get<{ relation: string; revision_id: string }>(
      'SELECT revision_id, relation FROM cg_semantic_relations',
    );
    expect(relation).toMatchObject({
      revision_id: headRevisionId(secondCognitionId),
      relation: 'CONTRADICTS',
    });
    const assertions = stack.db.all<{ assertion: string }>(
      'SELECT assertion FROM cg_revisions ORDER BY created_at_ms, cognitive_revision_id',
    );
    expect(assertions.map((row) => row.assertion)).toEqual([
      'SOURCE_ASSERTED_UNVERIFIED',
      'SOURCE_ASSERTED_UNVERIFIED',
    ]);
    expect(countRows('app_cognition_fts')).toBe(2);
    expect(stack.cognition.readCurrent([firstHeadId, headRevisionId(secondCognitionId)])).toHaveLength(2);
  });

  it('an explicit confirmation of an auto-derived cognition writes a confirmation revision on the same cognition', async () => {
    captureTurn(stack, {
      prompt: 'the user prefers concise answers',
      stop: 'noted',
      nativeTurnId: 'turn-1',
    });
    stack.server.interpretations = [
      { statement: 'The user prefers concise answers.', type: 'UserPreference' },
    ];
    wakeStream(stack);
    await driveAll(stack);
    expect(countRows('cg_cognitions')).toBe(1);
    const autoCognition = stack.db.get<{ cognition_id: string; current_revision_id: string }>(
      'SELECT cognition_id, current_revision_id FROM cg_cognitions',
    );
    const autoHeadId = autoCognition?.current_revision_id as string;
    expect(
      stack.db.get<{ assertion: string }>(
        'SELECT assertion FROM cg_revisions WHERE cognitive_revision_id = ?',
        autoHeadId,
      )?.assertion,
    ).toBe('AUTO_DERIVED');

    // The user explicitly commands the same cognition: the model judges SAME
    // against the recalled auto-derived candidate.
    const confirmTurn = captureTurn(stack, {
      prompt: 'the user prefers concise answers',
      stop: 'right',
      nativeTurnId: 'turn-2',
    });
    stack.server.interpretations = [
      {
        statement: 'The user prefers concise phrasing.',
        type: 'UserPreference',
        relation: { revisionId: autoHeadId, kind: 'SAME' },
      },
    ];
    const confirm = submitExplicit(confirmTurn.promptSpanId, 'key-confirm-1');
    await driveAll(stack);
    const confirmView = stack.cognition.commandView(confirm);
    expect(confirmView?.finalResult).toBe('SAVED');
    expect(confirmView?.finalCognitionId).toBe(autoCognition?.cognition_id);

    // Same cognition, one new revision, assertion upgraded by the user.
    expect(countRows('cg_cognitions')).toBe(1);
    expect(countRows('cg_revisions')).toBe(2);
    const confirmedHeadId = headRevisionId(autoCognition?.cognition_id as string);
    expect(confirmedHeadId).not.toBe(autoHeadId);
    expect(
      stack.db.get<{ assertion: string }>(
        'SELECT assertion FROM cg_revisions WHERE cognitive_revision_id = ?',
        confirmedHeadId,
      )?.assertion,
    ).toBe('USER_CONFIRMED');
  });

  it('a candidate behind a deletion barrier is never recalled, reinforced or read back', async () => {
    const firstTurn = captureTurn(stack, {
      prompt: 'the orchard gate is blue',
      stop: 'noted',
      nativeTurnId: 'turn-1',
    });
    stack.server.interpretations = [{ statement: 'The orchard gate is blue.' }];
    const first = submitExplicit(firstTurn.promptSpanId, 'key-barrier-1');
    await driveAll(stack);
    const cognitionId = stack.cognition.commandView(first)?.finalCognitionId as string;
    const firstHeadId = headRevisionId(cognitionId);
    expect(stack.cognition.readCurrent([firstHeadId])).toHaveLength(1);

    const deletion = stack.dataLifecycle.requestDeleteSource(firstTurn.sourceId);
    expect(deletion.completed).toBe(true);

    // Immediately after the barrier the read port excludes the old head and
    // FTS fails closed while the retraction successor awaits projection.
    expect(stack.cognition.readCurrent([firstHeadId])).toEqual([]);
    expect(() =>
      stack.lexicalIndex.relationCandidates({
        statement: 'the orchard gate is blue',
        type: 'UserPreference',
        scopeProjectId: stack.projectId,
        scopeAgentRegistrationId: null,
        scopeMatch: 'EXACT',
        limit: 8,
      }),
    ).toThrow(CognitionLexicalIndexStale);
    await driveAll(stack);
    expect(
      stack.lexicalIndex.relationCandidates({
        statement: 'the orchard gate is blue',
        type: 'UserPreference',
        scopeProjectId: stack.projectId,
        scopeAgentRegistrationId: null,
        scopeMatch: 'EXACT',
        limit: 8,
      }),
    ).toEqual([]);
    expect(
      stack.db.get<{ lifecycle: string }>(
        'SELECT lifecycle FROM cg_cognitions WHERE cognition_id = ?',
        cognitionId,
      ),
    ).toEqual({ lifecycle: 'WITHDRAWN' });

    // A new command over the same words must not reinforce the barriered head:
    // it is not even recalled into the request, so it commits as its own
    // cognition (the deleted one is already retracted by F1-10).
    const secondTurn = captureTurn(stack, {
      prompt: 'the orchard gate is blue',
      stop: 'right',
      nativeTurnId: 'turn-2',
    });
    stack.server.interpretations = [{ statement: 'The orchard gate is blue.' }];
    const second = submitExplicit(secondTurn.promptSpanId, 'key-barrier-2');
    await driveAll(stack);
    const secondView = stack.cognition.commandView(second);
    expect(secondView?.finalResult).toBe('SAVED');
    expect(secondView?.finalCognitionId).not.toBe(cognitionId);
    expect(candidatesOfLastRequest(stack)).toEqual([]);
    expect(countRows('cg_semantic_relations')).toBe(0);
    expect(
      stack.db.get<{ n: number }>(
        "SELECT COUNT(*) AS n FROM cg_revision_parents WHERE relation = 'SUPERSEDES'",
      )?.n,
    ).toBe(1);
  });

  it('a head CAS race inside one window rebases semantically instead of conflicting out', async () => {
    const firstTurn = captureTurn(stack, {
      prompt: 'the release freezes on Friday',
      stop: 'noted',
      nativeTurnId: 'turn-1',
    });
    stack.server.interpretations = [
      { statement: 'The release freezes on Friday.', type: 'WorldClaim' },
    ];
    const first = submitExplicit(firstTurn.promptSpanId, 'key-race-1');
    await driveAll(stack);
    const cognitionId = stack.cognition.commandView(first)?.finalCognitionId as string;

    // One window, three admitted interpretations of the same statement: every
    // decision is planned against the same head read, then applied in order —
    // the second and third applies lose the head CAS and must rebase onto the
    // moved head (the default budget is exactly two).
    const secondTurn = captureTurn(stack, {
      prompt: 'the release freezes on Friday',
      stop: 'confirmed',
      nativeTurnId: 'turn-2',
    });
    stack.server.interpretations = [
      {
        statement: 'The release freezes on Friday.',
        type: 'WorldClaim',
        targetSpanIds: [secondTurn.promptSpanId],
      },
      {
        statement: 'The release freezes on Friday.',
        type: 'WorldClaim',
        targetSpanIds: [secondTurn.stopSpanId as string],
      },
      {
        statement: 'The release freezes on Friday.',
        type: 'WorldClaim',
        targetSpanIds: [secondTurn.promptSpanId, secondTurn.stopSpanId as string],
      },
    ];
    wakeStream(stack);
    await driveAll(stack);

    expect(countRows('cg_cognitions')).toBe(1);
    const revisions = stack.db.all<{ cognitive_revision_id: string; revision_no: number }>(
      'SELECT cognitive_revision_id, revision_no FROM cg_revisions ORDER BY revision_no',
    );
    expect(revisions.map((revision) => revision.revision_no)).toEqual([1, 2, 3, 4]);
    expect(headRevisionId(cognitionId)).toBe(revisions[3]?.cognitive_revision_id);
    // The reinforcement chain is intact: each successor parents the moved head.
    const parents = stack.db.all<{ parent_revision_id: string; relation: string }>(
      `SELECT relation_link.parent_revision_id, relation_link.relation
       FROM cg_revision_parents AS relation_link
       JOIN cg_revisions AS revision
         ON revision.cognitive_revision_id = relation_link.cognitive_revision_id
       ORDER BY revision.revision_no`,
    );
    expect(parents).toEqual([
      { parent_revision_id: revisions[0]?.cognitive_revision_id, relation: 'REINFORCEMENT' },
      { parent_revision_id: revisions[1]?.cognitive_revision_id, relation: 'REINFORCEMENT' },
      { parent_revision_id: revisions[2]?.cognitive_revision_id, relation: 'REINFORCEMENT' },
    ]);
    // The final head stands on the union of all evidence.
    expect([...basisSpanIds(revisions[3]?.cognitive_revision_id as string)].sort()).toEqual(
      [firstTurn.promptSpanId, secondTurn.promptSpanId, secondTurn.stopSpanId].sort(),
    );
    expect(
      stack.db.get<{ n: number }>(
        "SELECT COUNT(*) AS n FROM cg_operations WHERE state = 'conflict'",
      )?.n,
    ).toBe(0);
  });

  it('semantic rebase exhaustion lands in the explicit conflict state with nothing committed', async () => {
    const firstTurn = captureTurn(stack, {
      prompt: 'the release freezes on Friday',
      stop: 'noted',
      nativeTurnId: 'turn-1',
    });
    stack.server.interpretations = [
      { statement: 'The release freezes on Friday.', type: 'WorldClaim' },
    ];
    const first = submitExplicit(firstTurn.promptSpanId, 'key-exhaust-1');
    await driveAll(stack);
    expect(stack.cognition.commandView(first)?.finalResult).toBe('SAVED');

    // Four admitted interpretations of one statement need three rebases; the
    // default budget of two is exhausted and the whole window rolls back.
    const secondTurn = captureTurn(stack, {
      prompt: 'the release freezes on Friday',
      stop: 'confirmed',
      nativeTurnId: 'turn-2',
    });
    const thirdTurn = captureTurn(stack, {
      prompt: 'the release still freezes on Friday',
      stop: 'still confirmed',
      nativeTurnId: 'turn-3',
    });
    const statement = 'The release freezes on Friday.';
    stack.server.interpretations = [
      { statement, type: 'WorldClaim', targetSpanIds: [secondTurn.promptSpanId] },
      { statement, type: 'WorldClaim', targetSpanIds: [secondTurn.stopSpanId as string] },
      { statement, type: 'WorldClaim', targetSpanIds: [thirdTurn.promptSpanId] },
      { statement, type: 'WorldClaim', targetSpanIds: [thirdTurn.stopSpanId as string] },
    ];
    wakeStream(stack);
    await driveAll(stack);

    const conflicted = stack.db.get<{ state: string }>(
      "SELECT state FROM cg_operations WHERE state = 'conflict'",
    );
    expect(conflicted?.state).toBe('conflict');
    // Nothing committed: the cognition keeps its first revision, the cursor
    // did not advance and no COVERED segment was recorded for the window.
    expect(countRows('cg_revisions')).toBe(1);
    expect(
      stack.db.get<{ n: number }>(
        "SELECT COUNT(*) AS n FROM cg_coverage_segments WHERE kind = 'COVERED' AND channel = 'AUTOMATIC'",
      )?.n,
    ).toBe(0);
    expect(
      stack.db.get<{ contiguous_covered_through_seq: number }>(
        "SELECT contiguous_covered_through_seq FROM cg_distillation_states WHERE subject_kind = 'CONVERSATION_STREAM'",
      )?.contiguous_covered_through_seq,
    ).toBe(0);
  });

  it('cognition.semantic_rebase.max is a real consumed bound', async () => {
    stack.cognitionConfiguration.configure(COGNITION_SEMANTIC_REBASE_MAX_KEY, 0, 0);
    const firstTurn = captureTurn(stack, {
      prompt: 'the release freezes on Friday',
      stop: 'noted',
      nativeTurnId: 'turn-1',
    });
    stack.server.interpretations = [
      { statement: 'The release freezes on Friday.', type: 'WorldClaim' },
    ];
    const first = submitExplicit(firstTurn.promptSpanId, 'key-budget-1');
    await driveAll(stack);
    expect(stack.cognition.commandView(first)?.finalResult).toBe('SAVED');

    // The same two-way race that the default budget resolves now conflicts on
    // the first lost CAS: zero rebases are allowed.
    const secondTurn = captureTurn(stack, {
      prompt: 'the release freezes on Friday',
      stop: 'confirmed',
      nativeTurnId: 'turn-2',
    });
    stack.server.interpretations = [
      {
        statement: 'The release freezes on Friday.',
        type: 'WorldClaim',
        targetSpanIds: [secondTurn.promptSpanId],
      },
      {
        statement: 'The release freezes on Friday.',
        type: 'WorldClaim',
        targetSpanIds: [secondTurn.stopSpanId as string],
      },
    ];
    wakeStream(stack);
    await driveAll(stack);

    expect(
      stack.db.get<{ n: number }>(
        "SELECT COUNT(*) AS n FROM cg_operations WHERE state = 'conflict'",
      )?.n,
    ).toBe(1);
    expect(countRows('cg_revisions')).toBe(1);
  });

  it('a claimed-but-incomplete lexical batch defers before the model call and lands after it heals', async () => {
    const firstTurn = captureTurn(stack, {
      prompt: 'the orchard has three trees',
      stop: 'noted',
      nativeTurnId: 'turn-1',
    });
    stack.server.interpretations = [{ statement: 'The orchard has three trees.' }];
    const first = submitExplicit(firstTurn.promptSpanId, 'key-stale-req-1');
    // Drive only the MODEL lane so the canonical commit writes one projection
    // receipt, then claim that receipt without applying it. This reproduces
    // the real MAINTENANCE/MODEL interleaving where pending reaches zero while
    // the FTS mutation is still incomplete.
    for (
      let pass = 0;
      pass < 20 && stack.cognition.commandView(first)?.finalResult === null;
      pass += 1
    ) {
      const claims = stack.cognition.claimDue(Date.now() + 5, 4);
      for (const claim of claims) {
        await stack.cognition.executeClaim(claim, new AbortController().signal);
      }
    }
    expect(stack.cognition.commandView(first)?.finalResult).toBe('SAVED');
    const inFlightProjection = stack.lexicalIndex.claimDue(Date.now() + 5, 4)[0];
    expect(inFlightProjection).toBeDefined();
    expect(stack.lexicalIndex.projectionStatus()).toMatchObject({
      pendingReceipts: 0,
      processingReceipts: 1,
      isCurrent: false,
    });
    const callsBefore = stack.server.recorded.length;

    // The candidate recall fails closed before any model call: a bounded
    // in-place retry, no burned interpretation round, no wasted request.
    const secondTurn = captureTurn(stack, {
      prompt: 'the orchard has three trees',
      stop: 'ok',
      nativeTurnId: 'turn-2',
    });
    const second = submitExplicit(secondTurn.promptSpanId, 'key-stale-req-2');
    let sawStaleDefer = false;
    for (let pass = 0; pass < 40; pass += 1) {
      const claims = stack.cognition.claimDue(Date.now() + 5, 4);
      for (const claim of claims) {
        await stack.cognition.executeClaim(claim, new AbortController().signal);
      }
      const row = stack.db.get<{ state: string; last_error_code: string | null }>(
        'SELECT state, last_error_code FROM cg_operations WHERE operation_id = ?',
        second,
      );
      if (row?.last_error_code === 'COGNITION_LEXICAL_INDEX_STALE') {
        sawStaleDefer = true;
        break;
      }
      if (stack.cognition.commandView(second)?.finalResult !== null) {
        break;
      }
    }
    expect(sawStaleDefer).toBe(true);
    expect(
      stack.db.get<{ interpretation_rounds: number }>(
        'SELECT interpretation_rounds FROM cg_operations WHERE operation_id = ?',
        second,
      )?.interpretation_rounds,
    ).toBe(0);
    expect(stack.server.recorded.length).toBe(callsBefore);

    // The projection heals; only then may the deferred MODEL work consume the
    // complete candidate set and land as a reinforcement.
    await stack.lexicalIndex.executeClaim(
      inFlightProjection as NonNullable<typeof inFlightProjection>,
      new AbortController().signal,
    );
    await driveAll(stack);
    expect(stack.cognition.commandView(second)?.finalResult).toBe('SAVED');
    expect(countRows('cg_cognitions')).toBe(1);
  });

  it('readCurrent returns only current active unbarriered heads and the owner watermark advances with commits', async () => {
    const watermarkBefore = stack.cognition.currentWatermark();
    expect(stack.cognition.readCurrent([])).toEqual([]);
    expect(stack.cognition.readCurrent(['revision-unknown'])).toEqual([]);

    const firstTurn = captureTurn(stack, {
      prompt: 'the orchard has three trees',
      stop: 'noted',
      nativeTurnId: 'turn-1',
    });
    stack.server.interpretations = [{ statement: 'The orchard has three trees.' }];
    const first = submitExplicit(firstTurn.promptSpanId, 'key-read-1');
    await driveAll(stack);
    const cognitionId = stack.cognition.commandView(first)?.finalCognitionId as string;
    const firstHeadId = headRevisionId(cognitionId);

    const current = stack.cognition.readCurrent([firstHeadId, 'revision-unknown']);
    expect(current).toHaveLength(1);
    expect(current[0]).toMatchObject({
      revisionId: firstHeadId,
      cognitionId,
      statement: 'The orchard has three trees.',
      type: 'UserPreference',
      effectiveScope: 'PROJECT',
      scopeProjectId: stack.projectId,
      scopeAgentRegistrationId: null,
      uncertainty: 'LOW',
      assertion: 'USER_CONFIRMED',
    });
    const watermarkAfterCommit = stack.cognition.currentWatermark();
    expect(Number(watermarkAfterCommit)).toBeGreaterThan(Number(watermarkBefore));

    // A reinforcement moves the head: the old revision stops reading as current.
    const secondTurn = captureTurn(stack, {
      prompt: 'the orchard has three trees',
      stop: 'right',
      nativeTurnId: 'turn-2',
    });
    const second = submitExplicit(secondTurn.promptSpanId, 'key-read-2');
    await driveAll(stack);
    expect(stack.cognition.commandView(second)?.finalDetailCode).toBe('REINFORCED_EXISTING_COGNITION');
    const successorId = headRevisionId(cognitionId);
    expect(stack.cognition.readCurrent([firstHeadId])).toEqual([]);
    expect(stack.cognition.readCurrent([successorId])).toHaveLength(1);
    expect(Number(stack.cognition.currentWatermark())).toBeGreaterThan(
      Number(watermarkAfterCommit),
    );
  });

  it('a MEDIUM uncertainty interpretation never becomes active on its own', async () => {
    // Fixed admission (design §13.1, plan §11 F1-07): only uncertainty=LOW can
    // become active; MEDIUM/HIGH stay a durable, never-committed trace.
    const firstTurn = captureTurn(stack, {
      prompt: 'maybe the orchard has three trees',
      stop: 'noted',
      nativeTurnId: 'turn-1',
    });
    stack.server.interpretations = [
      { statement: 'Maybe the orchard has three trees.', uncertainty: 'MEDIUM' },
    ];
    const first = submitExplicit(firstTurn.promptSpanId, 'key-uncertain-1');
    await driveAll(stack);
    const view = stack.cognition.commandView(first);
    expect(view?.finalResult).toBe('FAILED');
    expect(view?.finalDetailCode).toBe('COGNITION_NO_ADMISSIBLE_INTERPRETATION');
    expect(countRows('cg_cognitions')).toBe(0);
    expect(countRows('cg_revisions')).toBe(0);
    expect(
      stack.db.get<{ uncertainty: string }>(
        'SELECT uncertainty FROM cg_interpretations',
      )?.uncertainty,
    ).toBe('MEDIUM');
  });

  it('a direct CORRECT writes SUPERSEDES without creating a semantic relation', async () => {
    const firstTurn = captureTurn(stack, {
      prompt: 'the orchard has three trees',
      stop: 'noted',
      nativeTurnId: 'turn-1',
    });
    stack.server.interpretations = [{ statement: 'The orchard has three trees.' }];
    const first = submitExplicit(firstTurn.promptSpanId, 'key-unavailable-1');
    await driveAll(stack);
    expect(stack.cognition.commandView(first)?.finalResult).toBe('SAVED');

    const cognitionId = stack.cognition.commandView(first)?.finalCognitionId;
    if (cognitionId === null || cognitionId === undefined) {
      throw new Error('seed cognition is missing');
    }
    const headBefore = headRevisionId(cognitionId);
    const modelCallsBeforeCorrection = stack.server.recorded.length;
    const corrected = stack.cognition.submit({
      kind: 'CORRECT',
      channel: 'BROWSER',
      commandText: 'The orchard has exactly three mature trees.',
      projectId: stack.projectId,
      callerIdempotencyKey: 'key-direct-correct',
      agentRegistrationId: null,
      targetHint: { kind: 'COGNITION_ID', cognitionId },
    });
    await driveAll(stack);

    expect(stack.cognition.commandView(corrected.operationId)).toMatchObject({
      finalResult: 'SAVED',
      finalCognitionId: cognitionId,
    });
    expect(countRows('cg_semantic_relations')).toBe(0);
    expect(
      stack.db.get<{ n: number }>(
        "SELECT COUNT(*) AS n FROM cg_revision_parents WHERE relation = 'SUPERSEDES'",
      )?.n,
    ).toBe(1);
    expect(headRevisionId(cognitionId)).not.toBe(headBefore);
    expect(countRows('cg_operations')).toBe(2);
    expect(countRows('cg_revisions')).toBe(2);
    expect(stack.server.recorded).toHaveLength(modelCallsBeforeCorrection);
  });

  it('no AgentLocalMemory dedupe surface exists in the schema', () => {
    // Dedupe lives only in the Cognition owner through the one Support lexical
    // candidate port; there is no second, agent-local dedupe truth.
    const names = stack.db
      .all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table'")
      .map((row) => row.name.toLowerCase());
    expect(names.some((name) => name.includes('agent') && name.includes('memory'))).toBe(false);
  });
});
