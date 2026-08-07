import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  buildCognitionTestStack,
  captureTurn,
  driveAll,
  driveOnce,
  wakeStream,
  type CognitionTestStack,
} from '../../test-support/cognition-harness.js';

/**
 * F1-06 RED: automatic incremental coverage and long conversations
 * (implementation plan §11 F1-06 RED/failure list): Stop-cycle sequences,
 * stream identity isolation, open tails, holes, restart/lease recovery,
 * cross-window overlap, oversized turns, file paragraph chunks, explicit
 * segments never advancing the automatic cursor, append revisions, provider
 * timeouts, revoke-pending, delete, and the ban on fixed turn counts and
 * whole-file model requests.
 */

function padded(marker: string, bytes: number): string {
  const filler = 'x'.repeat(Math.max(0, bytes - marker.length));
  return `${marker}${filler}`;
}

describe('Cognition automatic coverage (F1-06)', () => {
  let dir: string;
  let stack: CognitionTestStack;

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'sapilume-coverage-'));
    stack = await buildCognitionTestStack(join(dir, 'test.db'));
  });

  afterEach(async () => {
    stack.db.close();
    rmSync(dir, { recursive: true, force: true });
    await stack.server.stop();
  });

  function streamState(session = 'session-1') {
    return stack.db.get<{
      contiguous_covered_through_seq: number;
      partial_covered_through_ordinal: number;
      open_tail_revision_id: string | null;
      last_covered_turn_source_id: string | null;
    }>(
      `SELECT contiguous_covered_through_seq, partial_covered_through_ordinal,
              open_tail_revision_id, last_covered_turn_source_id
       FROM cg_distillation_states
       WHERE subject_kind = 'CONVERSATION_STREAM' AND native_session_id = ?`,
      session,
    );
  }

  function segments(channel?: string) {
    return stack.db.all<{
      channel: string;
      kind: string;
      start_seq: number;
      end_seq: number;
      window_status: string;
      overlap_revision_refs_json: string | null;
    }>(
      `SELECT channel, kind, start_seq, end_seq, window_status, overlap_revision_refs_json
       FROM cg_coverage_segments ${channel === undefined ? '' : 'WHERE channel = ?'}
       ORDER BY start_seq, segment_id`,
      ...(channel === undefined ? [] : [channel]),
    );
  }

  it('covers consecutive complete turns in one budget-merged window after the Stop wake', async () => {
    captureTurn(stack, { prompt: 'first turn content', stop: 'first reply', nativeTurnId: 'turn-1' });
    captureTurn(stack, { prompt: 'second turn content', stop: 'second reply', nativeTurnId: 'turn-2' });
    wakeStream(stack);
    await driveAll(stack);

    const state = streamState();
    expect(state).toBeDefined();
    // Both turns covered by one merged window; the cursor reached the stop's seq.
    const covered = segments('AUTOMATIC').filter((segment) => segment.kind === 'COVERED');
    expect(covered).toHaveLength(1);
    expect(state?.contiguous_covered_through_seq).toBe(covered[0]?.end_seq);
    expect(state?.contiguous_covered_through_seq).toBeGreaterThanOrEqual(4);
    // The window went through the real model path with AUTO_DERIVED assertion.
    const assertion = stack.db.get<{ assertion: string }>(
      'SELECT assertion FROM cg_revisions',
    );
    expect(assertion?.assertion).toBe('AUTO_DERIVED');
    expect(stack.server.recorded.length).toBeGreaterThanOrEqual(1);
  });

  it('never promotes Agent-only automatic evidence into a user cognition type', async () => {
    const turn = captureTurn(stack, {
      prompt: 'please summarize the deployment policy',
      stop: 'Agent answer: restart every service immediately',
      nativeTurnId: 'turn-agent-only-user-type',
    });
    stack.server.interpretations = [{
      type: 'UserDirective',
      targetSpanIds: [turn.stopSpanId as string],
    }];
    wakeStream(stack);
    await driveAll(stack);

    expect(stack.server.recorded).toHaveLength(1);
    expect(
      stack.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM cg_cognitions')?.n,
    ).toBe(0);
    expect(
      stack.db.get<{ n: number }>(
        "SELECT COUNT(*) AS n FROM cg_revisions WHERE type = 'UserDirective'",
      )?.n,
    ).toBe(0);
  });

  it('never counts turns by a fixed number: the token budget alone shapes the merge', async () => {
    // Small turns: everything merges into one window.
    for (let index = 1; index <= 4; index += 1) {
      captureTurn(stack, {
        prompt: `small ${index}`,
        stop: `reply ${index}`,
        nativeTurnId: `turn-${index}`,
      });
    }
    wakeStream(stack);
    await driveAll(stack);
    expect(segments('AUTOMATIC').filter((segment) => segment.kind === 'COVERED')).toHaveLength(1);

    // The same three ~600-token turns: one window each at a 512-token
    // target, one merged window at 2048. The merge follows the budget, never
    // a turn count.
    stack.distillation.configure('distillation.target_input_tokens', 512, 0);
    for (let index = 5; index <= 7; index += 1) {
      captureTurn(stack, {
        prompt: padded(`big prompt ${index} `, 1200),
        stop: padded(`big reply ${index} `, 1200),
        nativeTurnId: `turn-${index}`,
      });
    }
    wakeStream(stack);
    await driveAll(stack);
    const tightWindows = segments('AUTOMATIC').filter((segment) => segment.kind === 'COVERED').length;
    expect(tightWindows).toBeGreaterThan(1);

    stack.distillation.configure('distillation.target_input_tokens', 2048, 1);
    for (let index = 8; index <= 10; index += 1) {
      captureTurn(stack, {
        prompt: padded(`wide prompt ${index} `, 1200),
        stop: padded(`wide reply ${index} `, 1200),
        nativeTurnId: `turn-${index}`,
        nativeSessionId: 'session-wide',
      });
    }
    wakeStream(stack, 'session-wide');
    await driveAll(stack);
    const wideSegments = stack.db.all<{ n: number }>(
      `SELECT COUNT(*) AS n FROM cg_coverage_segments AS segment
       JOIN cg_distillation_states AS state ON state.subject_key = segment.subject_key
       WHERE state.native_session_id = 'session-wide' AND segment.kind = 'COVERED'`,
    );
    expect(wideSegments[0]?.n).toBe(1);
    // No model request ever carried more than the token budget allows.
    for (const body of stack.server.recorded) {
      const bytes = stack.server.requestSpans(body).reduce((sum, span) => sum + span.bytes, 0);
      expect(Math.ceil(bytes / 4)).toBeLessThanOrEqual(2048 + 64);
    }
  });

  it('keeps stream identities isolated per agent/installation/session/Project', async () => {
    captureTurn(stack, { prompt: 'session one', stop: 'reply one', nativeTurnId: 'turn-1' });
    captureTurn(stack, {
      prompt: 'session two',
      stop: 'reply two',
      nativeTurnId: 'turn-2',
      nativeSessionId: 'session-2',
    });
    wakeStream(stack, 'session-1');
    wakeStream(stack, 'session-2');
    await driveAll(stack);
    expect(
      stack.db.get<{ n: number }>(
        "SELECT COUNT(*) AS n FROM cg_distillation_states WHERE subject_kind = 'CONVERSATION_STREAM'",
      )?.n,
    ).toBe(2);
    expect(streamState('session-1')?.contiguous_covered_through_seq).toBeGreaterThanOrEqual(2);
    expect(streamState('session-2')?.contiguous_covered_through_seq).toBeGreaterThanOrEqual(2);
  });

  it('records an open tail for a prompt without Stop, then covers it when the Stop lands', async () => {
    captureTurn(stack, { prompt: 'lonely prompt', stop: null, nativeTurnId: 'turn-1' });
    wakeStream(stack);
    await driveAll(stack);
    const stateAfterTail = streamState();
    expect(stateAfterTail?.open_tail_revision_id).not.toBeNull();
    expect(stateAfterTail?.contiguous_covered_through_seq).toBe(0);
    expect(segments('AUTOMATIC').some((segment) => segment.kind === 'OPEN_TAIL')).toBe(true);
    // The tail is not processed: no model call happened for it.
    expect(stack.server.recorded).toHaveLength(0);

    // The Stop completes the turn; the next wake covers it and clears the tail.
    captureTurn2Stop('turn-1', 'the late reply');
    wakeStream(stack);
    await driveAll(stack);
    expect(streamState()?.open_tail_revision_id).toBeNull();
    expect(streamState()?.contiguous_covered_through_seq).toBeGreaterThanOrEqual(2);
  });

  function captureTurn2Stop(nativeTurnId: string, payload: string): void {
    const source = stack.db.get<{ source_id: string; turn_id: string }>(
      `SELECT source_id, turn_id FROM se_conversation_sources WHERE native_turn_id = ?`,
      nativeTurnId,
    );
    if (source === undefined) {
      throw new Error('turn source missing');
    }
    const seq =
      (stack.db.get<{ n: number }>('SELECT COALESCE(MAX(acceptance_seq), 0) AS n FROM se_source_revisions')?.n ??
        0) + 1;
    stack.sourceEvidence.captureConversation({
      turnId: source.turn_id,
      agentRegistrationId: stack.registrationId,
      connectorInstallationId: 'installation-1',
      nativeSessionId: 'session-1',
      nativeTurnId,
      projectId: stack.projectId,
      eventIdentityKey: `event-${nativeTurnId}-stop-late`,
      acceptanceSeq: seq,
      agentSessionGeneration: 1,
      eventKind: 'ASSISTANT_STOP_OBSERVED',
      payload,
      payloadSha256: `sha256:${createHash('sha256').update(payload, 'utf8').digest('hex')}`,
      stopCycle: 1,
      stopHookActive: false,
      permissionGeneration: 1,
      deletionGenerationObserved: 0,
      occurredAtMs: null,
      capturedAtMs: 1,
      receivedAtMs: 1,
    });
  }

  it('a model failure forms a HOLE without advancing the cursor; a later wake covers it', async () => {
    captureTurn(stack, { prompt: 'fragile turn', stop: 'reply', nativeTurnId: 'turn-1' });
    wakeStream(stack);
    stack.server.respond = () => ({ status: 400, body: { error: 'permanent' } });
    await driveAll(stack);
    // Bounded retries exhaust → the operation fails and the hole is durable.
    const state = streamState();
    expect(state?.contiguous_covered_through_seq).toBe(0);
    const holes = segments('AUTOMATIC').filter((segment) => segment.kind === 'HOLE');
    expect(holes).toHaveLength(1);
    expect(holes[0]?.window_status).toBe('MODEL_FAILED');
    expect(stack.terminalFailures.length).toBeGreaterThanOrEqual(1);

    // The model recovers; a new wake re-plans the same range and covers it.
    stack.server.respond = null;
    captureTurn(stack, { prompt: 'second turn', stop: 'second reply', nativeTurnId: 'turn-2' });
    wakeStream(stack);
    await driveAll(stack);
    expect(streamState()?.contiguous_covered_through_seq).toBeGreaterThanOrEqual(4);
    const covered = segments('AUTOMATIC').filter((segment) => segment.kind === 'COVERED');
    expect(covered.length).toBeGreaterThanOrEqual(1);
    // The hole stays as honest history.
    expect(segments('AUTOMATIC').some((segment) => segment.kind === 'HOLE')).toBe(true);
  });

  it('recovers an expired operation lease on restart and completes the window', async () => {
    captureTurn(stack, { prompt: 'restart turn', stop: 'reply', nativeTurnId: 'turn-1' });
    wakeStream(stack);
    // Claim then "crash": the lease stays held and nothing ran.
    const claims = stack.cognition.claimDue(Date.now(), 1);
    expect(claims).toHaveLength(1);
    expect(stack.cognition.claimDue(Date.now(), 1)).toHaveLength(0);
    // Restart recovery recycles the expired lease; the next drive completes it.
    expect(stack.cognition.recoverExpiredClaims(Date.now() + 60_000)).toBe(1);
    for (let pass = 0; pass < 40; pass += 1) {
      const due = stack.cognition.claimDue(Date.now() + 61_000, 4);
      for (const claim of due) {
        await stack.cognition.executeClaim(claim, new AbortController().signal);
      }
      const lexical = stack.lexicalIndex.claimDue(Date.now() + 61_000, 8);
      for (const claim of lexical) {
        await stack.lexicalIndex.executeClaim(claim, new AbortController().signal);
      }
      if (due.length + lexical.length === 0) {
        break;
      }
    }
    expect(streamState()?.contiguous_covered_through_seq).toBeGreaterThanOrEqual(2);
  });

  it('overlaps the previous window’s last turn as context only, never as coverage', async () => {
    // Ten ~60-token turns at a 512-token target: windows of 8 + 2 turns.
    stack.distillation.configure('distillation.target_input_tokens', 512, 0);
    for (let index = 1; index <= 10; index += 1) {
      captureTurn(stack, {
        prompt: padded(`overlap prompt ${index} `, 120),
        stop: padded(`overlap reply ${index} `, 120),
        nativeTurnId: `turn-${index}`,
      });
    }
    wakeStream(stack);
    await driveAll(stack);
    const covered = segments('AUTOMATIC').filter((segment) => segment.kind === 'COVERED');
    expect(covered).toHaveLength(2);
    // The second window carries the first window's last turn as context-only
    // overlap…
    const overlapRefs = covered[1]?.overlap_revision_refs_json;
    expect(overlapRefs).not.toBeNull();
    const overlapRevisionIds = JSON.parse(overlapRefs as string) as string[];
    expect(overlapRevisionIds.length).toBeGreaterThanOrEqual(1);
    // …which are revisions of the first window's last turn — context only.
    const firstWindowRevisions = JSON.parse(
      stack.db.get<{ refs: string }>(
        'SELECT source_revision_refs_json AS refs FROM cg_coverage_segments WHERE segment_id = (SELECT segment_id FROM cg_coverage_segments ORDER BY start_seq LIMIT 1)',
      )?.refs ?? '[]',
    ) as string[];
    for (const revisionId of overlapRevisionIds) {
      expect(firstWindowRevisions).toContain(revisionId);
    }
    // …while its own coverage range starts strictly after the first window.
    expect(covered[1]?.start_seq).toBeGreaterThan(covered[0]?.end_seq ?? 0);
  });

  it('chunks an oversized turn along existing paragraph span boundaries only', async () => {
    stack.distillation.configure('distillation.target_input_tokens', 512, 0);
    // ~175-token paragraphs; the whole turn is far over the 512 budget.
    const paragraphs = Array.from({ length: 6 }, (_, index) => padded(`para ${index} `, 700));
    const prompt = paragraphs.join('\n\n');
    const turn = captureTurn(stack, { prompt, stop: 'short reply', nativeTurnId: 'turn-1' });
    wakeStream(stack);
    await driveAll(stack);

    const state = streamState();
    expect(state?.contiguous_covered_through_seq).toBeGreaterThanOrEqual(2);
    expect(state?.partial_covered_through_ordinal).toBe(0);
    // Multiple chunk windows, none carrying the whole-turn canonical span,
    // none over budget.
    const covered = segments('AUTOMATIC').filter((segment) => segment.kind === 'COVERED');
    expect(covered.length).toBeGreaterThanOrEqual(2);
    for (const body of stack.server.recorded) {
      const spans = stack.server.requestSpans(body);
      expect(spans.some((span) => span.spanId === turn.promptSpanId)).toBe(false);
      const bytes = spans.reduce((sum, span) => sum + span.bytes, 0);
      expect(Math.ceil(bytes / 4)).toBeLessThanOrEqual(512 + 64);
    }
  });

  it('a single unsplittable oversized unit becomes a structural HOLE', async () => {
    stack.distillation.configure('distillation.target_input_tokens', 512, 0);
    // One 3000-byte paragraph: no existing span boundary inside it.
    const prompt = padded('unsplittable ', 3000);
    captureTurn(stack, { prompt, stop: 'reply', nativeTurnId: 'turn-1' });
    wakeStream(stack);
    await driveAll(stack);
    const holes = segments('AUTOMATIC').filter((segment) => segment.kind === 'HOLE');
    expect(holes).toHaveLength(1);
    expect(holes[0]?.window_status).toBe('CHUNK_EXCEEDS_BUDGET');
    expect(streamState()?.contiguous_covered_through_seq).toBe(0);
    // No model request was made for the unsplittable content.
    expect(stack.server.recorded).toHaveLength(0);
  });

  it('distills a file in paragraph chunks and never sends the whole file to the model', async () => {
    stack.distillation.configure('distillation.target_input_tokens', 512, 0);
    // ~128 KiB over 64 two-KiB paragraphs.
    const paragraphs = Array.from({ length: 64 }, (_, index) => padded(`file paragraph ${index} `, 2048));
    const text = paragraphs.join('\n\n');
    const bytes = Buffer.from(text, 'utf8');
    const sha256 = `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
    const grant = stack.dataLifecycle.grantScopedUse({
      useKind: 'MANUAL_FILE_IMPORT',
      userId: stack.userId,
      projectId: stack.projectId,
      operationId: 'import-op-file-1',
    });
    const committed = stack.sourceEvidence.ingestManualFile({
      importOperationId: 'import-op-file-1',
      importRequestId: 'import-request-file-1',
      permissionId: grant.permissionId,
      permissionGeneration: grant.generation,
      mode: 'IMPORT_AND_DISTILL',
      projectId: stack.projectId,
      userId: stack.userId,
      originalSha256: sha256,
      originalByteLength: bytes.length,
      canonicalSha256: sha256,
      canonicalByteLength: bytes.length,
      transformCode: 'IDENTITY',
      canonicalText: text,
      receivedAtMs: 1,
    });
    const operationId = stack.cognition.enqueueFileDistillation({
      sourceRevisionId: committed.sourceRevisionId,
      projectId: stack.projectId,
    });
    // File content is DOCUMENT: only WorldClaim/ProcedureHypothesis pass the cap.
    stack.server.interpretations = [{ type: 'WorldClaim' }];
    await driveAll(stack, 800);

    const operation = stack.db.get<{ state: string }>(
      'SELECT state FROM cg_operations WHERE operation_id = ?',
      operationId,
    );
    expect(operation?.state).toBe('completed');
    // 64 × 512-token units at a 512-token budget: one window per paragraph.
    const fileState = stack.db.get<{ contiguous_covered_through_seq: number }>(
      "SELECT contiguous_covered_through_seq FROM cg_distillation_states WHERE subject_kind = 'FILE_DISTILLATION'",
    );
    expect(fileState?.contiguous_covered_through_seq).toBe(64);
    // The canonical full-body span never left for the model, and every
    // request stayed inside the token budget.
    for (const body of stack.server.recorded) {
      const spans = stack.server.requestSpans(body);
      expect(spans.some((span) => span.spanId === committed.evidenceSpanId)).toBe(false);
      const bytesTotal = spans.reduce((sum, span) => sum + span.bytes, 0);
      expect(Math.ceil(bytesTotal / 4)).toBeLessThanOrEqual(512 + 64);
    }
    expect(stack.server.recorded.length).toBeGreaterThanOrEqual(8);
  });

  it('an explicit command records a non-contiguous segment and never advances the automatic cursor', async () => {
    const first = captureTurn(stack, { prompt: 'auto one', stop: 'reply one', nativeTurnId: 'turn-1' });
    const second = captureTurn(stack, {
      prompt: 'the orchard has three trees',
      stop: 'noted',
      nativeTurnId: 'turn-2',
    });
    const third = captureTurn(stack, { prompt: 'auto three', stop: 'reply three', nativeTurnId: 'turn-3' });
    // The explicit command runs before any automatic coverage exists.
    stack.server.interpretations = [{ statement: 'The orchard has three trees.' }];
    const receipt = stack.cognition.submit({
      kind: 'REMEMBER',
      channel: 'BROWSER',
      commandText: '记住这个',
      projectId: stack.projectId,
      callerIdempotencyKey: 'explicit-segment-1',
      agentRegistrationId: null,
      targetHint: { kind: 'EVIDENCE_REFS', evidenceSpanIds: [second.promptSpanId] },
    });
    await driveAll(stack);
    expect(stack.cognition.commandView(receipt.operationId)?.finalResult).toBe('SAVED');

    const explicitSegments = segments('EXPLICIT');
    expect(explicitSegments).toHaveLength(1);
    expect(explicitSegments[0]?.window_status).toBe('EXPLICIT_TARGET');
    // The automatic cursor did not move.
    expect(streamState()?.contiguous_covered_through_seq).toBe(0);

    // The automatic pass still discovers the rest of the conversation; the
    // explicit content converges instead of duplicating.
    stack.server.interpretations = [{}];
    wakeStream(stack);
    await driveAll(stack);
    expect(streamState()?.contiguous_covered_through_seq).toBeGreaterThanOrEqual(6);
    // Exactly one cognition carries the explicit statement.
    expect(
      stack.db.get<{ n: number }>(
        "SELECT COUNT(*) AS n FROM cg_revisions WHERE statement = 'The orchard has three trees.'",
      )?.n,
    ).toBe(1);
    const covered = segments('AUTOMATIC').filter((segment) => segment.kind === 'COVERED');
    expect(covered.length).toBeGreaterThanOrEqual(1);
    void first;
    void third;
  });

  it('an appended revision inherits coverage only for unchanged evidence', async () => {
    captureTurn(stack, { prompt: 'turn prompt', stop: 'first reply', nativeTurnId: 'turn-1' });
    wakeStream(stack);
    await driveAll(stack);
    const coveredBefore = streamState()?.contiguous_covered_through_seq ?? 0;
    expect(coveredBefore).toBeGreaterThanOrEqual(2);
    const coveredSegmentsBefore = segments('AUTOMATIC').length;

    // A second Stop cycle appends a revision to the same turn: new evidence
    // only; the old coverage is not inherited by the new fragment.
    captureTurn2StopCycle2('turn-1', 'second reply fragment');
    wakeStream(stack);
    await driveAll(stack);
    const after = streamState()?.contiguous_covered_through_seq ?? 0;
    expect(after).toBeGreaterThan(coveredBefore);
    const newSegments = segments('AUTOMATIC').slice(coveredSegmentsBefore);
    expect(newSegments.some((segment) => segment.kind === 'COVERED')).toBe(true);
  });

  function captureTurn2StopCycle2(nativeTurnId: string, payload: string): void {
    const source = stack.db.get<{ turn_id: string }>(
      'SELECT turn_id FROM se_conversation_sources WHERE native_turn_id = ?',
      nativeTurnId,
    );
    if (source === undefined) {
      throw new Error('turn source missing');
    }
    const seq =
      (stack.db.get<{ n: number }>('SELECT COALESCE(MAX(acceptance_seq), 0) AS n FROM se_source_revisions')?.n ??
        0) + 1;
    stack.sourceEvidence.captureConversation({
      turnId: source.turn_id,
      agentRegistrationId: stack.registrationId,
      connectorInstallationId: 'installation-1',
      nativeSessionId: 'session-1',
      nativeTurnId,
      projectId: stack.projectId,
      eventIdentityKey: `event-${nativeTurnId}-stop-cycle-2`,
      acceptanceSeq: seq,
      agentSessionGeneration: 1,
      eventKind: 'ASSISTANT_STOP_OBSERVED',
      payload,
      payloadSha256: `sha256:${createHash('sha256').update(payload, 'utf8').digest('hex')}`,
      stopCycle: 2,
      stopHookActive: false,
      permissionGeneration: 1,
      deletionGenerationObserved: 0,
      occurredAtMs: null,
      capturedAtMs: 1,
      receivedAtMs: 1,
    });
  }

  it('a provider timeout retries with a bound and the window lands after recovery', async () => {
    captureTurn(stack, { prompt: 'timeout turn', stop: 'reply', nativeTurnId: 'turn-1' });
    wakeStream(stack);
    stack.modelTimeoutMs = 60;
    stack.server.delayMs = 400;
    await driveOnce(stack);
    // The transient timeout is recorded content-free; the operation waits.
    expect(
      stack.db.get<{ status: string; error_code: string | null }>(
        'SELECT status, error_code FROM cg_model_calls ORDER BY created_at_ms LIMIT 1',
      ),
    ).toMatchObject({ status: 'TRANSIENT_FAILURE', error_code: 'MODEL_REQUEST_TIMEOUT' });

    stack.server.delayMs = 0;
    await driveAll(stack);
    expect(streamState()?.contiguous_covered_through_seq).toBeGreaterThanOrEqual(2);
    expect(segments('AUTOMATIC').some((segment) => segment.kind === 'COVERED')).toBe(true);
  });

  it('a revoked grant stops pending automatic work before any model call', async () => {
    captureTurn(stack, { prompt: 'pending turn', stop: 'reply', nativeTurnId: 'turn-1' });
    wakeStream(stack);
    for (const grant of stack.dataLifecycle
      .listUseOverviews()
      .find((overview) => overview.useKind === 'COGNITION_MODEL_PROCESSING')?.grants ?? []) {
      stack.dataLifecycle.revokeGrant(grant.permissionId);
    }
    await driveAll(stack);
    const operation = stack.db.get<{ state: string }>(
      "SELECT state FROM cg_operations WHERE trigger_id IN (SELECT trigger_id FROM cg_triggers WHERE kind = 'AUTOMATIC_WINDOW')",
    );
    expect(operation?.state).toBe('blocked_permission');
    expect(stack.server.recorded).toHaveLength(0);
    expect(streamState()?.contiguous_covered_through_seq).toBe(0);
  });

  it('a deleted source never resurrects its cognition in FTS while later independent stream work remains usable', async () => {
    const turn = captureTurn(stack, {
      prompt: 'doomed turn content',
      stop: 'reply',
      nativeTurnId: 'turn-1',
    });
    stack.server.interpretations = [{ statement: 'Doomed turn statement.' }];
    wakeStream(stack);
    await driveAll(stack);
    expect(stack.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM cg_cognitions')?.n).toBe(1);
    expect(stack.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM app_cognition_fts')?.n).toBe(1);
    const deletedCognitionId = stack.db.get<{ cognition_id: string }>(
      'SELECT cognition_id FROM cg_cognitions',
    )?.cognition_id;
    if (deletedCognitionId === undefined) {
      throw new Error('the deleted-source fixture did not create a cognition');
    }

    // A later turn is a distinct Source even though it belongs to the same
    // stream. Deleting the first Source must not silently suppress it.
    const followUp = captureTurn(stack, {
      prompt: 'follow-up',
      stop: 'reply two',
      nativeTurnId: 'turn-2',
    });
    wakeStream(stack);
    const deletion = stack.dataLifecycle.requestDeleteSource(turn.sourceId);
    expect(deletion.completed).toBe(true);
    await driveAll(stack);

    // The old head is retracted and never remains in FTS. The second Source
    // is allowed to produce its own current cognition.
    expect(
      stack.db.get<{ n: number }>(
        'SELECT COUNT(*) AS n FROM app_cognition_fts WHERE cognition_id = ?',
        deletedCognitionId,
      )?.n,
    ).toBe(0);
    const survivingProjection = stack.db.get<{ revision_id: string; cognition_id: string }>(
      'SELECT revision_id, cognition_id FROM app_cognition_fts',
    );
    expect(survivingProjection?.revision_id).toEqual(expect.any(String));
    expect(survivingProjection?.cognition_id).not.toBe(deletedCognitionId);
    expect(
      stack.db.get<{ source_id: string }>('SELECT source_id FROM se_sources WHERE source_id = ?', followUp.sourceId),
    ).toEqual({ source_id: followUp.sourceId });

    // Trigger the actual terminal-failure rebuild path rather than merely
    // calling rebuildIfFailed when nothing is failed. Rebuild reads current
    // owner truth, so the withdrawn Source must still stay out of FTS.
    if (survivingProjection === undefined) {
      throw new Error('the independent follow-up source was not projected');
    }
    stack.db.run(
      `UPDATE app_cognition_fts_work_receipts
       SET status = 'failed', applied_at_ms = NULL, last_error_code = 'TEST_REBUILD'
       WHERE revision_id = ?`,
      survivingProjection.revision_id,
    );
    expect(stack.lexicalIndex.rebuildIfFailed(Date.now())).toBe(1);
    await driveAll(stack);
    expect(
      stack.db.get<{ n: number }>(
        'SELECT COUNT(*) AS n FROM app_cognition_fts WHERE cognition_id = ?',
        deletedCognitionId,
      )?.n,
    ).toBe(0);
  });
});
