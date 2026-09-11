import type { ConversationStreamWindow, ConversationStreamWindowTurn, EvidenceSpanView, StreamWindowRevision } from './source-evidence-contract.js';
import type { SourceEvidenceRepository } from './source-evidence-persistence-contract.js';
import { SourceEvidenceReadInvalid } from './source-evidence-values.js';

/** Bounded SourceEvidence read projection; it owns no cursor or coverage fact. */
export function conversationStreamWindow(input: {
  readonly repository: SourceEvidenceRepository;
  readonly agentRegistrationId: string;
  readonly connectorInstallationId: string;
  readonly nativeSessionId: string;
  readonly afterAcceptanceSeq: number;
  readonly limit: number;
  readonly readSpans: (evidenceSpanIds: readonly string[]) => readonly EvidenceSpanView[];
}): ConversationStreamWindow {
  if (!Number.isInteger(input.limit) || input.limit < 1) {
    throw new SourceEvidenceReadInvalid('stream window limit must be positive');
  }
  const query = {
    agentRegistrationId: input.agentRegistrationId,
    connectorInstallationId: input.connectorInstallationId,
    nativeSessionId: input.nativeSessionId,
    afterAcceptanceSeq: input.afterAcceptanceSeq,
  };
  const orderGap = input.repository.findStreamOrderGap(query);
  if (orderGap !== null) {
    return { orderGap: { code: 'ACCEPTANCE_ORDER_UNKNOWN', ...orderGap }, turns: [], pageComplete: false, latestRevision: null };
  }
  const revisions = input.repository.findStreamRevisionsAfter({ ...query, limit: input.limit + 1 });
  const groups = new Map<string, ConversationStreamWindowTurn>();
  for (const revision of revisions) {
    const key = revision.nativeTurnId ?? revision.sourceRevisionId;
    const streamRevision: StreamWindowRevision = {
      sourceRevisionId: revision.sourceRevisionId,
      sourceId: revision.sourceId,
      revisionKind: revision.revisionKind,
      acceptanceSeq: revision.acceptanceSeq,
      spans: input.readSpans(input.repository.findSpanJoinsByRevisionIds([revision.sourceRevisionId]).map((span) => span.evidenceSpanId)),
    };
    const current = groups.get(key);
    groups.set(key, {
      sourceId: revision.sourceId,
      complete: false,
      integrity: 'OPEN_TAIL',
      firstAcceptanceSeq: current?.firstAcceptanceSeq ?? revision.acceptanceSeq,
      lastAcceptanceSeq: revision.acceptanceSeq,
      revisions: [...(current?.revisions ?? []), streamRevision],
    });
  }
  const turns = [...groups.values()]
    .map((turn): ConversationStreamWindowTurn => {
      const kinds = turn.revisions.map((revision) => revision.revisionKind);
      const sameSource = new Set(turn.revisions.map((revision) => revision.sourceId)).size === 1;
      const integrity =
        sameSource && kinds.length === 2 && kinds[0] === 'USER_PROMPT_SUBMITTED' && kinds[1] === 'ASSISTANT_STOP_OBSERVED'
          ? 'COMPLETE'
          : sameSource && kinds.length === 1 && kinds[0] === 'USER_PROMPT_SUBMITTED'
            ? 'OPEN_TAIL'
            : 'INVALID_ORDER';
      return { ...turn, complete: integrity === 'COMPLETE', integrity };
    })
    .sort((left, right) => {
      // A complete turn is safe only after its Stop; an incomplete turn blocks
      // at its first revision. Ordering by that boundary prevents A1,B2,A3
      // from advancing coverage through A3 while B2 is still an open tail.
      const leftBoundary = left.complete ? left.lastAcceptanceSeq : left.firstAcceptanceSeq;
      const rightBoundary = right.complete ? right.lastAcceptanceSeq : right.firstAcceptanceSeq;
      return leftBoundary - rightBoundary || left.firstAcceptanceSeq - right.firstAcceptanceSeq;
    });
  const boundary = revisions[input.limit - 1]?.acceptanceSeq ?? Number.MAX_SAFE_INTEGER;
  const visibleTurns = turns.filter((turn) => turn.firstAcceptanceSeq <= boundary);
  const latest = input.repository.findLatestStreamRevision(query);
  const lastVisible = visibleTurns.at(-1)?.lastAcceptanceSeq ?? input.afterAcceptanceSeq;
  return {
    orderGap: null,
    turns: visibleTurns,
    pageComplete: latest === null || lastVisible >= latest.acceptanceSeq,
    latestRevision:
      latest === null
        ? null
        : {
            sourceRevisionId: latest.sourceRevisionId,
            acceptanceSeq: latest.acceptanceSeq,
            kind: latest.revisionKind,
          },
  };
}
