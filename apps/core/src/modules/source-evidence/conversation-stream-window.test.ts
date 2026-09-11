import { describe, expect, it } from 'vitest';
import type { EvidenceSpanView, RevisionKind, SourceRevisionRecord } from './source-evidence-contract.js';
import type { SourceEvidenceRepository } from './source-evidence-persistence-contract.js';
import { conversationStreamWindow } from './conversation-stream-window.js';

type StreamRevision = SourceRevisionRecord & {
  readonly acceptanceSeq: number;
  readonly stopCycle: number | null;
};

function revision(input: {
  readonly id: string;
  readonly sourceId: string;
  readonly turnId: string;
  readonly kind: RevisionKind;
  readonly seq: number;
}): StreamRevision {
  return {
    sourceRevisionId: input.id,
    sourceId: input.sourceId,
    parentSourceRevisionId: null,
    revisionSeq: input.seq,
    revisionKind: input.kind,
    completeness: 'COMPLETE',
    origin: 'LIVE',
    contentId: `content-${input.id}`,
    cwdHint: null,
    nativeTurnId: input.turnId,
    permissionGeneration: 1,
    deletionGenerationObserved: 0,
    occurredAtMs: input.seq,
    capturedAtMs: input.seq,
    committedAtMs: input.seq,
    acceptanceSeq: input.seq,
    stopCycle: input.kind === 'ASSISTANT_STOP_OBSERVED' ? 1 : null,
  };
}

function read(revisions: readonly StreamRevision[], limit: number) {
  const repository = {
    findStreamOrderGap: () => null,
    findStreamRevisionsAfter: (input: { afterAcceptanceSeq: number; limit: number }) =>
      revisions.filter((entry) => entry.acceptanceSeq > input.afterAcceptanceSeq).slice(0, input.limit),
    findLatestStreamRevision: () => revisions.at(-1) ?? null,
    findSpanJoinsByRevisionIds: (ids: readonly string[]) => ids.map((id) => ({ evidenceSpanId: `span-${id}` })),
  } as unknown as SourceEvidenceRepository;
  return conversationStreamWindow({
    repository,
    agentRegistrationId: 'agent',
    connectorInstallationId: 'installation',
    nativeSessionId: 'session',
    afterAcceptanceSeq: 0,
    limit,
    readSpans: (ids) => ids.map((id) => ({ evidenceSpanId: id }) as EvidenceSpanView),
  });
}

describe('conversation stream coverage projection', () => {
  if (process.platform === 'win32')
    it('reports missing historical order before consulting even an advanced cursor', () => {
      const gap = { sourceRevisionId: 'historical-revision', sourceId: 'historical-source' };
      const repository = {
        findStreamOrderGap: () => gap,
        findStreamRevisionsAfter: () => {
          throw new Error('must not plan across missing order');
        },
        findLatestStreamRevision: () => {
          throw new Error('must not infer completeness from the known tail');
        },
      } as unknown as SourceEvidenceRepository;
      expect(
        conversationStreamWindow({
          repository,
          agentRegistrationId: 'agent',
          connectorInstallationId: 'installation',
          nativeSessionId: 'session',
          afterAcceptanceSeq: 100_000,
          limit: 1,
          readSpans: () => {
            throw new Error('must not render guessed order');
          },
        }),
      ).toEqual({ orderGap: { code: 'ACCEPTANCE_ORDER_UNKNOWN', ...gap }, turns: [], pageComplete: false, latestRevision: null });
    });

  it('uses one lookahead revision so a page boundary cannot split a complete turn', () => {
    const window = read(
      [
        revision({ id: 'prompt-1', sourceId: 'source-1', turnId: 'turn-1', kind: 'USER_PROMPT_SUBMITTED', seq: 1 }),
        revision({ id: 'stop-1', sourceId: 'source-1', turnId: 'turn-1', kind: 'ASSISTANT_STOP_OBSERVED', seq: 2 }),
        revision({ id: 'prompt-2', sourceId: 'source-2', turnId: 'turn-2', kind: 'USER_PROMPT_SUBMITTED', seq: 3 }),
      ],
      1,
    );

    expect(window.turns).toHaveLength(1);
    expect(window.turns[0]).toMatchObject({
      sourceId: 'source-1',
      integrity: 'COMPLETE',
      firstAcceptanceSeq: 1,
      lastAcceptanceSeq: 2,
    });
    expect(window.pageComplete).toBe(false);
  });

  it('surfaces the first incomplete and invalid native turn without filtering either away', () => {
    const open = read(
      [
        revision({ id: 'prompt-1', sourceId: 'source-1', turnId: 'turn-1', kind: 'USER_PROMPT_SUBMITTED', seq: 1 }),
        revision({ id: 'prompt-2', sourceId: 'source-2', turnId: 'turn-2', kind: 'USER_PROMPT_SUBMITTED', seq: 2 }),
        revision({ id: 'stop-2', sourceId: 'source-2', turnId: 'turn-2', kind: 'ASSISTANT_STOP_OBSERVED', seq: 3 }),
      ],
      3,
    );
    expect(open.turns.map((turn) => turn.integrity)).toEqual(['OPEN_TAIL', 'COMPLETE']);

    const invalid = read([revision({ id: 'stop-1', sourceId: 'source-1', turnId: 'turn-1', kind: 'ASSISTANT_STOP_OBSERVED', seq: 1 })], 1);
    expect(invalid.turns[0]?.integrity).toBe('INVALID_ORDER');
  });

  it('places an interleaved open tail before a complete turn that crosses its acceptance sequence', () => {
    const blocked = read(
      [
        revision({ id: 'prompt-a', sourceId: 'source-a', turnId: 'turn-a', kind: 'USER_PROMPT_SUBMITTED', seq: 1 }),
        revision({ id: 'prompt-b', sourceId: 'source-b', turnId: 'turn-b', kind: 'USER_PROMPT_SUBMITTED', seq: 2 }),
        revision({ id: 'stop-a', sourceId: 'source-a', turnId: 'turn-a', kind: 'ASSISTANT_STOP_OBSERVED', seq: 3 }),
      ],
      3,
    );
    expect(blocked.turns.map((turn) => [turn.sourceId, turn.integrity, turn.lastAcceptanceSeq])).toEqual([
      ['source-b', 'OPEN_TAIL', 2],
      ['source-a', 'COMPLETE', 3],
    ]);

    const closed = read(
      [
        revision({ id: 'prompt-a', sourceId: 'source-a', turnId: 'turn-a', kind: 'USER_PROMPT_SUBMITTED', seq: 1 }),
        revision({ id: 'prompt-b', sourceId: 'source-b', turnId: 'turn-b', kind: 'USER_PROMPT_SUBMITTED', seq: 2 }),
        revision({ id: 'stop-a', sourceId: 'source-a', turnId: 'turn-a', kind: 'ASSISTANT_STOP_OBSERVED', seq: 3 }),
        revision({ id: 'stop-b', sourceId: 'source-b', turnId: 'turn-b', kind: 'ASSISTANT_STOP_OBSERVED', seq: 4 }),
      ],
      4,
    );
    expect(closed.turns.map((turn) => [turn.sourceId, turn.integrity, turn.lastAcceptanceSeq])).toEqual([
      ['source-a', 'COMPLETE', 3],
      ['source-b', 'COMPLETE', 4],
    ]);
  });
});
