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

/**
 * F1-06 RED: the dedupe close (implementation plan §11 F1-06): exact
 * duplicate → NO_CHANGE; a semantic paraphrase only reinforces (immutable
 * successor + cg_revision_parents + merged evidence + head CAS), never a
 * copy — through the same candidate port and proposal identity on the
 * explicit and the automatic path; a stale lexical watermark retries or
 * fails closed and never pretends a statement digest is semantic dedupe.
 */
describe('Cognition semantic dedupe (F1-06)', () => {
  let dir: string;
  let stack: CognitionTestStack;

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'sapilume-dedupe-'));
    stack = await buildCognitionTestStack(join(dir, 'test.db'));
  });

  afterEach(async () => {
    stack.db.close();
    rmSync(dir, { recursive: true, force: true });
    await stack.server.stop();
  });

  function submitAndDrive(spanId: string, key: string) {
    const receipt = stack.cognition.submit({
      kind: 'REMEMBER',
      channel: 'BROWSER',
      commandText: '记住这个',
      projectId: stack.projectId,
      callerIdempotencyKey: key,
      agentRegistrationId: null,
      targetHint: { kind: 'EVIDENCE_REFS', evidenceSpanIds: [spanId] },
    });
    return receipt.operationId;
  }

  function operationState(operationId: string): string {
    return stack.db.get<{ state: string }>(
      'SELECT state FROM cg_operations WHERE operation_id = ?',
      operationId,
    )?.state ?? 'missing';
  }

  it('an exact duplicate still converges to NO_CHANGE without a second cognition', async () => {
    stack.server.interpretations = [{ statement: 'The orchard gate is blue.' }];
    const turn = captureTurn(stack, {
      prompt: 'note the orchard gate',
      stop: 'noted',
      nativeTurnId: 'turn-1',
    });
    const first = submitAndDrive(turn.promptSpanId, 'key-exact-1');
    await driveAll(stack);
    expect(stack.cognition.commandView(first)?.finalResult).toBe('SAVED');

    const second = submitAndDrive(turn.promptSpanId, 'key-exact-2');
    await driveAll(stack);
    expect(stack.cognition.commandView(second)?.finalResult).toBe('NO_CHANGE');
    expect(stack.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM cg_cognitions')?.n).toBe(1);
    expect(stack.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM cg_revisions')?.n).toBe(1);
  });

  it('a paraphrase through the explicit path reinforces instead of duplicating', async () => {
    const firstTurn = captureTurn(stack, {
      prompt: 'the orchard has three trees',
      stop: 'noted',
      nativeTurnId: 'turn-1',
    });
    stack.server.interpretations = [{ statement: 'The orchard has three trees.' }];
    const first = submitAndDrive(firstTurn.promptSpanId, 'key-para-1');
    await driveAll(stack);
    const firstView = stack.cognition.commandView(first);
    expect(firstView?.finalResult).toBe('SAVED');
    const cognitionId = firstView?.finalCognitionId;

    // New evidence, same semantics: the model canonicalizes the paraphrase to
    // the same statement; the live FTS candidate converges them.
    const secondTurn = captureTurn(stack, {
      prompt: 'there are 3 trees in the orchard',
      stop: 'understood',
      nativeTurnId: 'turn-2',
    });
    const second = submitAndDrive(secondTurn.promptSpanId, 'key-para-2');
    await driveAll(stack);
    const secondView = stack.cognition.commandView(second);
    expect(secondView?.finalResult).toBe('SAVED');
    expect(secondView?.finalDetailCode).toBe('REINFORCED_EXISTING_COGNITION');
    expect(secondView?.finalCognitionId).toBe(cognitionId);

    // One cognition, two immutable revisions, one parent link, merged basis.
    expect(stack.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM cg_cognitions')?.n).toBe(1);
    const revisions = stack.db.all<{ cognitive_revision_id: string; revision_no: number }>(
      'SELECT cognitive_revision_id, revision_no FROM cg_revisions ORDER BY revision_no',
    );
    expect(revisions.map((revision) => revision.revision_no)).toEqual([1, 2]);
    const firstRevisionId = revisions[0]?.cognitive_revision_id as string;
    const successorRevisionId = revisions[1]?.cognitive_revision_id as string;
    const parent = stack.db.get<{ parent_revision_id: string; relation: string }>(
      'SELECT parent_revision_id, relation FROM cg_revision_parents WHERE cognitive_revision_id = ?',
      successorRevisionId,
    );
    expect(parent).toMatchObject({
      parent_revision_id: firstRevisionId,
      relation: 'REINFORCEMENT',
    });
    const head = stack.db.get<{ current_revision_id: string }>(
      'SELECT current_revision_id FROM cg_cognitions WHERE cognition_id = ?',
      cognitionId as string,
    );
    expect(head?.current_revision_id).toBe(successorRevisionId);
    // The successor stands on the union of both evidence spans.
    const basis = stack.db.all<{ evidence_span_id: string }>(
      "SELECT evidence_span_id FROM cg_revision_evidence WHERE cognitive_revision_id = ? AND link_role = 'BASIS' ORDER BY ordinal",
      successorRevisionId,
    );
    expect(basis.map((row) => row.evidence_span_id).sort()).toEqual(
      [firstTurn.promptSpanId, secondTurn.promptSpanId].sort(),
    );
    // The lexical projection follows the head: only the successor is indexed.
    const ftsRows = stack.db.all<{ revision_id: string }>(
      'SELECT revision_id FROM app_cognition_fts',
    );
    expect(ftsRows.map((row) => row.revision_id)).toEqual([revisions[1]?.cognitive_revision_id]);
  });

  it('an automatic window reinforces the existing cognition instead of copying it', async () => {
    const firstTurn = captureTurn(stack, {
      prompt: 'the orchard has three trees',
      stop: 'noted',
      nativeTurnId: 'turn-1',
    });
    stack.server.interpretations = [{ statement: 'The orchard has three trees.' }];
    const explicit = submitAndDrive(firstTurn.promptSpanId, 'key-auto-para');
    await driveAll(stack);
    const cognitionId = stack.cognition.commandView(explicit)?.finalCognitionId;
    expect(cognitionId).not.toBeNull();

    // The automatic window over a later turn expresses the same cognition.
    captureTurn(stack, {
      prompt: 'so three trees total, right',
      stop: 'confirmed, three trees',
      nativeTurnId: 'turn-2',
    });
    wakeStream(stack);
    await driveAll(stack);
    expect(stack.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM cg_cognitions')?.n).toBe(1);
    expect(
      stack.db.get<{ n: number }>(
        "SELECT COUNT(*) AS n FROM cg_revision_parents WHERE relation = 'REINFORCEMENT'",
      )?.n,
    ).toBe(1);
    // The automatic coverage segment committed in the same transaction.
    const covered = stack.db.all<{ window_status: string }>(
      "SELECT window_status FROM cg_coverage_segments WHERE channel = 'AUTOMATIC' AND kind = 'COVERED'",
    );
    expect(covered.length).toBeGreaterThanOrEqual(1);
  });

  it('a statement under a different type or scope is never merged', async () => {
    const firstTurn = captureTurn(stack, {
      prompt: 'the release freezes on Friday',
      stop: 'noted',
      nativeTurnId: 'turn-1',
    });
    stack.server.interpretations = [{ statement: 'The release freezes on Friday.' }];
    const first = submitAndDrive(firstTurn.promptSpanId, 'key-type-1');
    await driveAll(stack);
    expect(stack.cognition.commandView(first)?.finalResult).toBe('SAVED');

    // Same words, different type: the type prefilter keeps them apart.
    const secondTurn = captureTurn(stack, {
      prompt: 'the release freezes on Friday',
      stop: 'right',
      nativeTurnId: 'turn-2',
    });
    stack.server.interpretations = [
      { statement: 'The release freezes on Friday.', type: 'WorldClaim' },
    ];
    const second = submitAndDrive(secondTurn.promptSpanId, 'key-type-2');
    await driveAll(stack);
    expect(stack.cognition.commandView(second)?.finalResult).toBe('SAVED');
    expect(stack.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM cg_cognitions')?.n).toBe(2);
  });

  it('a stale lexical watermark defers the commit and it lands after the projection heals', async () => {
    const firstTurn = captureTurn(stack, {
      prompt: 'the orchard has three trees',
      stop: 'noted',
      nativeTurnId: 'turn-1',
    });
    stack.server.interpretations = [{ statement: 'The orchard has three trees.' }];
    const first = submitAndDrive(firstTurn.promptSpanId, 'key-stale-1');
    // Drive only the MODEL lane: the projection receipt stays pending.
    for (let pass = 0; pass < 20 && stack.cognition.commandView(first)?.finalResult === null; pass += 1) {
      const claims = stack.cognition.claimDue(Date.now() + 5, 4);
      for (const claim of claims) {
        await stack.cognition.executeClaim(claim, new AbortController().signal);
      }
    }
    expect(stack.cognition.commandView(first)?.finalResult).toBe('SAVED');
    expect(stack.lexicalIndex.projectionStatus().pendingReceipts).toBe(1);

    // The second command cannot dedupe against a stale index: it takes the
    // bounded in-place retry (still applying, never a new model call round).
    const secondTurn = captureTurn(stack, {
      prompt: 'there are 3 trees in the orchard',
      stop: 'ok',
      nativeTurnId: 'turn-2',
    });
    const second = submitAndDrive(secondTurn.promptSpanId, 'key-stale-2');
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
    // F1-07: the candidate recall now fails closed before the model call, so
    // no interpretation round is burned on the stale defer at all.
    expect(
      stack.db.get<{ interpretation_rounds: number }>(
        'SELECT interpretation_rounds FROM cg_operations WHERE operation_id = ?',
        second,
      )?.interpretation_rounds,
    ).toBe(0);

    // The projection heals; the deferred commit lands as a reinforcement.
    await driveAll(stack);
    expect(stack.cognition.commandView(second)?.finalResult).toBe('SAVED');
    expect(stack.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM cg_cognitions')?.n).toBe(1);
  });

  it('a broken projection fails the operation closed with a terminal honest error', async () => {
    const firstTurn = captureTurn(stack, {
      prompt: 'the orchard has three trees',
      stop: 'noted',
      nativeTurnId: 'turn-1',
    });
    stack.server.interpretations = [{ statement: 'The orchard has three trees.' }];
    const first = submitAndDrive(firstTurn.promptSpanId, 'key-broken-1');
    await driveAll(stack);
    expect(stack.cognition.commandView(first)?.finalResult).toBe('SAVED');

    // Break the projection terminally (failed receipt): candidates fail closed.
    stack.db.run(
      "UPDATE app_cognition_fts_work_receipts SET status = 'failed', last_error_code = 'PROJECTION_BROKEN', applied_at_ms = NULL WHERE status = 'done'",
    );
    const secondTurn = captureTurn(stack, {
      prompt: 'the orchard actually has three trees',
      stop: 'ok',
      nativeTurnId: 'turn-2',
    });
    const second = submitAndDrive(secondTurn.promptSpanId, 'key-broken-2');
    await driveAll(stack);
    const view = stack.cognition.commandView(second);
    expect(view?.finalResult).toBe('FAILED');
    expect(view?.finalDetailCode).toBe('COGNITION_LEXICAL_INDEX_STALE');
    expect(operationState(second)).toBe('failed');
    // Nothing committed against the broken index.
    expect(stack.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM cg_cognitions')?.n).toBe(1);
    expect(stack.terminalFailures.some((failure) => failure.operationId === second)).toBe(true);
  });
});
