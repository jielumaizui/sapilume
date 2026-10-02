import { createHash } from 'node:crypto';
import type { SqliteCognitionProblemHistoryStore } from '../adapters/sqlite/cognition-problem-history-store.js';
import type { SqliteCognitionProblemStore } from '../adapters/sqlite/cognition-problem-store.js';
import { explicitProblemOutcome } from '../modules/cognition/explicit-problem-outcome.js';
import type { ProblemSourceRef } from '../modules/cognition/problem-thread.js';
import type { SourceEvidence } from '../modules/source-evidence/source-evidence.js';
import { canonicalJsonScj1 } from '../support/canonical-json.js';
import type { CapabilityCommands } from './capability-commands.js';

/** Accepts fully observed native ranges; incomplete candidates remain in original CG coverage. */
export class HistoricalProblemEpisodes {
  constructor(
    private readonly deps: {
      readonly store: SqliteCognitionProblemHistoryStore;
      readonly problems: SqliteCognitionProblemStore;
      readonly commands: CapabilityCommands;
      readonly sources: SourceEvidence;
      readonly userId: () => string;
      readonly sourceAllowed: (sourceId: string) => boolean;
    },
  ) {}

  recover(): void {
    const page = this.deps.store.page();
    if (page === null) return;
    this.deps.store.transact(() => {
      for (const row of page.rows) this.accept(row.episodeId);
      this.deps.store.advance(page.after, page.rows);
    });
  }

  accept(episodeId: string): void {
    const { store, sources, problems, commands } = this.deps;
    const candidate = store.candidate(episodeId);
    if (candidate === null) return;
    const range = store.nativeRange(candidate);
    if (range.length < 4 || range.length > 20 || range.some((event) => !this.deps.sourceAllowed(event.sourceId))) return;
    if (
      range.some(
        (event) =>
          sources.connectorCapture.originalNativeTurnRevision({
            ...candidate,
            nativeTurnId: event.nativeTurnId,
            eventKind: event.eventKind,
          }) !== event.sourceRevisionId,
      )
    )
      return;
    const window = sources.readConversationStreamWindow({ ...candidate, afterAcceptanceSeq: Math.max(0, candidate.startSeq - 1), limit: 20 });
    const turns = window.turns.filter((turn) => turn.firstAcceptanceSeq >= candidate.startSeq && turn.lastAcceptanceSeq <= candidate.endSeq);
    if (window.orderGap !== null || turns.length < 2 || turns.some((turn) => turn.integrity !== 'COMPLETE')) return;
    const revisions = turns.flatMap((turn) => turn.revisions);
    if (revisions.length !== range.length || revisions.some((revision) => !range.some((event) => event.sourceRevisionId === revision.sourceRevisionId))) return;
    const spans = revisions.flatMap((revision) => revision.spans);
    if (spans.length > 20 || spans.some((span) => !span.eligibleForCognition || !this.deps.sourceAllowed(span.sourceId))) return;
    const goal = turns[0]!.revisions[0]!.spans;
    const processing = turns[0]!.revisions[1]!.spans;
    const outcome = turns.at(-1)!.revisions[0]!.spans;
    if (
      goal.length !== 1 ||
      goal[0]!.role !== 'USER' ||
      goal[0]!.quote.length > 4000 ||
      processing.length === 0 ||
      outcome.length !== 1 ||
      outcome[0]!.role !== 'USER' ||
      explicitProblemOutcome(outcome[0]!.quote) === 'UNKNOWN'
    )
      return;
    const goalEvent = range.find((event) => event.sourceRevisionId === goal[0]!.sourceRevisionId)!;
    const outcomeEvent = range.find((event) => event.sourceRevisionId === outcome[0]!.sourceRevisionId)!;
    if (goalEvent.nativeTurnId === outcomeEvent.nativeTurnId) return;
    const ref = (span: (typeof spans)[number]): ProblemSourceRef => ({
      sourceId: span.sourceId,
      sourceRevisionId: span.sourceRevisionId,
      evidenceSpanId: span.evidenceSpanId,
    });
    const inputRefs = spans
      .filter((span) => revisions.find((revision) => revision.sourceRevisionId === span.sourceRevisionId)!.acceptanceSeq < outcomeEvent.acceptanceSeq)
      .map(ref);
    const origin = {
      kind: 'HISTORY_EVIDENCE' as const,
      agentRegistrationId: candidate.agentRegistrationId,
      connectorInstallationId: candidate.connectorInstallationId,
      nativeSessionId: candidate.nativeSessionId,
      exactRange: range,
      sourceRevisionRefs: range.map((event) => event.sourceRevisionId),
      inputRefs,
    };
    const originKey = createHash('sha256').update(canonicalJsonScj1(origin)).digest('hex');
    store.transact(() => {
      const problem = commands.createProblem(
        'HISTORY',
        {
          requestId: originKey,
          question: goal[0]!.quote,
          sourceRefs: inputRefs.filter((item) => item.evidenceSpanId !== goal[0]!.evidenceSpanId),
        },
        ref(goal[0]!),
      );
      if (problem.latestEpisodeId !== null) return;
      const commandId = `history-outcome:${originKey}`;
      sources.runFeedback.bindAcceptedProblemReference({
        userId: this.deps.userId(),
        commandId,
        typedKind: 'PROBLEM_OUTCOME_V1',
        ...ref(outcome[0]!),
        fingerprint: createHash('sha256')
          .update(canonicalJsonScj1(ref(outcome[0]!)))
          .digest('hex'),
      });
      const acceptedEpisodeId = problems.acceptHistoricalEpisode({
        problemId: problem.problemId,
        expectedProblemRevision: problem.revision,
        originKey,
        origin,
        outputSourceRevisionId: processing.at(-1)!.sourceRevisionId,
        nowMs: Date.now(),
      });
      problems.recordOutcome({
        commandId,
        problemId: problem.problemId,
        episodeId: acceptedEpisodeId,
        executionId: null,
        expectedProblemRevision: problem.revision + 1,
        outcomeState: explicitProblemOutcome(outcome[0]!.quote),
        evidence: ref(outcome[0]!),
        nowMs: Date.now(),
      });
    });
  }
}
