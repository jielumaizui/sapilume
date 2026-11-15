import { randomUUID } from 'node:crypto';
import type { ContextExplanationSummary, ContextPackSnapshot, ContextPort, ContextRequest, PreparedContextPack } from '../modules/context/context-contract.js';

/** Test-only F1 Context port: deterministic frozen packs, never a production fallback. */
export class DeterministicContextPort implements ContextPort {
  private readonly packs = new Map<string, { snapshot: ContextPackSnapshot; summary: ContextExplanationSummary; runId: string; nativeTurnId: string }>();

  constructor(private readonly content = '') {}

  async prepare(request: ContextRequest): Promise<PreparedContextPack> {
    const { taskText: _taskText, currentCwd: _currentCwd, deadlineMs: _deadlineMs, signal: _signal, ...identity } = request;
    return {
      packId: randomUUID(),
      packIdentity: randomUUID(),
      requestIdentity: `test:${request.runId}:${request.nativeTurnId}`,
      runId: request.runId,
      request: identity,
      evaluatedAtMs: Date.now(),
      deadlineMs: request.deadlineMs,
      cognitionWatermark: 'test',
      contextWatermark: 0,
      retrievalTrace: {
        evaluatedAtMs: Date.now(),
        cognitionWatermark: '0',
        contextWatermark: 0,
        eligibilityDigest: '0'.repeat(64),
        deletionGeneration: 0,
        rejectionCounts: {
          DELIVERY_DENIED: 0,
          INFLUENCE_NOT_RETRIEVAL: 0,
          NOT_YET_EFFECTIVE: 0,
          TEMPORALLY_EXPIRED: 0,
        },
        eligibleCount: 0,
        lexicalCandidateCount: 0,
        lexicalState: 'NOT_USED_EMPTY_QUERY',
        vectorCandidateCount: 0,
        vectorState: 'DISABLED_INDEX',
        vectorReceipt: null,
        relationCandidateCount: 0,
        relationState: 'NOT_USED_NO_SEEDS',
        rerankCandidateCount: 0,
        rerankState: 'DISABLED_PROFILE',
        rerankReceipt: null,
      },
      evidenceAnswer: { kind: 'EVIDENCE_LIST_ONLY', reasonCode: 'QUALIFICATION_REQUIRED' },
      evidenceOnlyFallback: {
        evidenceAnswer: { kind: 'EVIDENCE_LIST_ONLY', reasonCode: 'OWNER_STALE' },
        items: [],
        decisions: [],
        renderedContent: this.content,
        truncated: false,
      },
      rendererVersion: 'test',
      items: [],
      decisions: [],
      renderedContent: this.content,
      truncated: false,
    };
  }

  commit<T>(prepared: PreparedContextPack, committer: (prepared: PreparedContextPack) => T): T {
    this.packs.set(prepared.packIdentity, {
      snapshot: {
        packIdentity: prepared.packIdentity,
        content: prepared.renderedContent,
        truncated: prepared.truncated,
      },
      summary: {
        packId: prepared.packId,
        includedCount: prepared.items.length,
        excludedCount: prepared.decisions.filter((decision) => decision.outcome === 'EXCLUDED').length,
        truncated: prepared.truncated,
        reasonCodes: [],
      },
      runId: prepared.runId,
      nativeTurnId: prepared.request.nativeTurnId,
    });
    return committer(prepared);
  }

  readFrozen(input: { runId: string; nativeTurnId: string; packIdentity: string }): ContextPackSnapshot | null {
    const pack = this.packs.get(input.packIdentity);
    return pack?.runId === input.runId && pack.nativeTurnId === input.nativeTurnId ? pack.snapshot : null;
  }

  explanationSummary(input: { runId: string; nativeTurnId: string; packIdentity: string }): ContextExplanationSummary | null {
    const pack = this.packs.get(input.packIdentity);
    return pack?.runId === input.runId && pack.nativeTurnId === input.nativeTurnId ? pack.summary : null;
  }

  explain(): null {
    return null;
  }

  latestPackForCognition(): null {
    return null;
  }

  async qualifyEvidenceAnswer(
    _input: Parameters<ContextPort['qualifyEvidenceAnswer']>[0],
  ): Promise<ReturnType<ContextPort['evidenceAnswerQualificationStatus']>> {
    return this.evidenceAnswerQualificationStatus();
  }

  evidenceAnswerQualificationStatus() {
    return {
      state: 'UNQUALIFIED' as const,
      qualifiedModes: 0,
      executableModes: 1,
      modelIdentityKind: null,
      expiresAtMs: null,
    };
  }

  async close(): Promise<void> {}
}
