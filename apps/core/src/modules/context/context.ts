import { randomUUID } from 'node:crypto';
import type { CurrentCognitionRevision } from '../cognition/cognition-contract.js';
import {
  CONTEXT_RENDERER_VERSION,
  ContextDeadlineExceeded,
  ContextIndexStale,
} from './context-contract.js';
import type {
  ContextDependencies,
  ContextExplanationSummary,
  ContextPackExplanation,
  ContextPackItem,
  ContextPackSnapshot,
  ContextReasonCode,
  ContextRequest,
  ContextPort,
  PreparedContextPack,
} from './context-contract.js';

const MAX_QUERY_CHARS = 1200;
const MAX_QUERY_TERMS = 12;

export class Context implements ContextPort {
  readonly participantName = 'CONTEXT_PACKS';

  constructor(private readonly dependencies: ContextDependencies) {}

  async prepare(request: ContextRequest): Promise<PreparedContextPack> {
    this.assertBeforeDeadline(request.deadlineMs);
    const query = request.taskText.slice(0, MAX_QUERY_CHARS);
    const terms = extractTerms(`${query} ${(request.currentCwd ?? '').slice(0, 512)}`);
    const asOfMs = this.dependencies.nowMs();
    this.assertBeforeDeadline(request.deadlineMs);
    const selection = await this.dependencies.selector.select({
      userId: request.userId,
      agentRegistrationId: request.agentRegistrationId,
      contextPermissionGeneration: request.contextPermissionGeneration,
      terms,
      evaluatedAtMs: asOfMs,
      limit: Math.max(this.dependencies.maxItems() * 4, 20),
      deadlineMs: request.deadlineMs,
    });
    const candidateRefs = selection.candidateRefs;
    const ownerWatermark = selection.cognitionWatermark;
    this.assertBeforeDeadline(request.deadlineMs);
    const confirmed = this.dependencies.cognition.readCurrent(candidateRefs.map((candidate) => candidate.revisionId));
    this.assertBeforeDeadline(request.deadlineMs);
    const items: ContextPackItem[] = [];
    const packSourceIds = new Set<string>();
    const decisions: Array<{
      cognitionId: string | null;
      revisionId: string | null;
      outcome: 'INCLUDED' | 'EXCLUDED';
      reasonCodes: readonly ContextReasonCode[];
    }> = [];
    const currentByRevision = new Map(confirmed.map((candidate) => [candidate.revisionId, candidate]));
    const candidates: CurrentCognitionRevision[] = [];
    for (const candidateRef of candidateRefs) {
      this.assertBeforeDeadline(request.deadlineMs);
      const candidate = currentByRevision.get(candidateRef.revisionId);
      if (candidate === undefined) {
        const inspection = this.dependencies.cognition.inspectContextCandidate(candidateRef.revisionId);
        if (inspection?.kind === 'EXCLUDED') {
          decisions.push({
            cognitionId: inspection.cognitionId,
            revisionId: inspection.revisionId,
            outcome: 'EXCLUDED',
            reasonCodes: [inspection.reasonCode],
          });
        }
        continue;
      }
      const exclusion = exclusionReason(candidate, terms.length > 0, asOfMs);
      if (exclusion === null) {
        candidates.push(candidate);
        continue;
      }
      decisions.push({
        cognitionId: candidate.cognitionId,
        revisionId: candidate.revisionId,
        outcome: 'EXCLUDED',
        reasonCodes: [exclusion],
      });
    }
    this.assertBeforeDeadline(request.deadlineMs);
    let rendered = 'Sapilume cognition:\n';
    let truncated = false;
    for (const candidate of candidates) {
      this.assertBeforeDeadline(request.deadlineMs);
      const inclusionCodes: ContextReasonCode[] = [
        'INCLUDED_APPLICABILITY_MATCH',
        'INCLUDED_TEMPORAL_MATCH',
        ...(terms.length > 0 ? (['INCLUDED_TASK_RELEVANT'] as const) : []),
        ...(candidate.type === 'UserDirective' ? (['INCLUDED_USER_DIRECTIVE_PRIORITY'] as const) : []),
      ];
      const line = renderLine(candidate);
      if (items.length >= this.dependencies.maxItems() || rendered.length + line.length > this.dependencies.outputBudgetChars()) {
        decisions.push({
          cognitionId: candidate.cognitionId,
          revisionId: candidate.revisionId,
          outcome: 'EXCLUDED',
          reasonCodes: ['EXCLUDED_TRUNCATED_BY_BUDGET'],
        });
        truncated = true;
        continue;
      }
      const sourceIds = candidate.sourceIds ?? [];
      sourceIds.forEach((sourceId) => packSourceIds.add(sourceId));
      items.push({
        cognitionId: candidate.cognitionId,
        revisionId: candidate.revisionId,
        type: candidate.type,
        applicabilitySummary: candidate.applicability.summary,
        statement: candidate.statement,
        allowedInfluence: candidate.allowedInfluence,
        temporalSummary: JSON.stringify(candidate.temporalValidity),
        uncertainty: candidate.uncertainty,
        conflictNotice: candidate.conflictNotice,
        provenanceHealth: candidate.provenanceHealth,
        inclusionCodes,
      });
      decisions.push({
        cognitionId: candidate.cognitionId,
        revisionId: candidate.revisionId,
        outcome: 'INCLUDED',
        reasonCodes: inclusionCodes,
      });
      rendered += line;
    }
    if (query.length < request.taskText.length) {
      decisions.push({ cognitionId: null, revisionId: null, outcome: 'EXCLUDED', reasonCodes: ['QUERY_TRUNCATED'] });
    }
    if (items.length === 0) {
      rendered = '';
    }
    this.assertBeforeDeadline(request.deadlineMs);
    const {
      taskText: _taskText,
      currentCwd: _currentCwd,
      deadlineMs: _deadlineMs,
      ...identity
    } = request;
    return {
      packId: randomUUID(),
      packIdentity: randomUUID(),
      requestIdentity: contextRequestIdentity(identity, ownerWatermark),
      runId: request.runId,
      request: identity,
      evaluatedAtMs: asOfMs,
      deadlineMs: request.deadlineMs,
      cognitionWatermark: ownerWatermark,
      contextWatermark: selection.contextWatermark,
      rendererVersion: CONTEXT_RENDERER_VERSION,
      items,
      sourceIds: [...packSourceIds].sort(),
      decisions,
      renderedContent: rendered,
      truncated,
    };
  }

  commit<T>(prepared: PreparedContextPack, committer: (prepared: PreparedContextPack) => T): T {
    this.assertBeforeDeadline(prepared.deadlineMs);
    return this.dependencies.repository.transact(() => {
      const recheck = this.dependencies.repository.finalRecheck(
        prepared,
        this.dependencies.nowMs(),
      );
      if (recheck === 'INDEX_STALE') throw new ContextIndexStale();
      if (recheck === 'REJECTED') throw new ContextCommitRejected();
      this.dependencies.repository.persist(prepared);
      this.assertBeforeDeadline(prepared.deadlineMs);
      const result = committer(prepared);
      this.assertBeforeDeadline(prepared.deadlineMs);
      return result;
    });
  }

  readFrozen(input: { runId: string; nativeTurnId: string; packIdentity: string }): ContextPackSnapshot | null {
    return this.dependencies.repository.readFrozen(input);
  }

  explanationSummary(input: { runId: string; nativeTurnId: string; packIdentity: string }): ContextExplanationSummary | null {
    return this.dependencies.repository.explanationSummary(input);
  }

  explain(input: {
    packId: string;
    cognitionId?: string | undefined;
  }): ContextPackExplanation | null {
    const frozen = this.dependencies.repository.readExplanation(input.packId);
    if (frozen === null || input.cognitionId === undefined) return frozen;
    const decided = frozen.decisions.find((decision) => decision.cognitionId === input.cognitionId);
    if (decided !== undefined) {
      return { ...frozen, status: 'FROZEN', decisions: [decided] };
    }
    // Absence is itself frozen truth: this Cognition was not evaluated for
    // this Pack. Current Cognition state must never be used to invent a past
    // scope, lifecycle, deletion or relevance decision.
    return { ...frozen, status: 'HISTORICAL_DECISION_UNAVAILABLE', decisions: [] };
  }

  latestPackForCognition(cognitionId: string): string | null {
    return this.dependencies.repository.findLatestPackForCognition(cognitionId);
  }

  close(): Promise<void> {
    return this.dependencies.selector.close();
  }

  /** Startup/maintenance entry: never runs from prepare, so a failed Context
   * build cannot leave Context owner writes behind before final recheck. */
  purgeExpired(nowMs = Date.now()): number {
    return this.dependencies.repository.purgeExpired(
      nowMs - this.dependencies.retentionDays() * 24 * 60 * 60 * 1000,
    );
  }

  applySourceDeletion(operation: { readonly sourceId: string }): void {
    this.dependencies.repository.invalidateSource(operation.sourceId, Date.now());
  }

  private assertBeforeDeadline(deadlineMs: number): void {
    if (this.dependencies.deadlineNowMs() >= deadlineMs) {
      throw new ContextDeadlineExceeded();
    }
  }
}

export class ContextCommitRejected extends Error {
  readonly code = 'CONTEXT_COMMIT_REJECTED';
  constructor() {
    super('The Context selection is no longer eligible to commit');
    this.name = 'ContextCommitRejected';
  }
}

export class ContextStateCorrupt extends Error {
  readonly code = 'CONTEXT_STATE_CORRUPT';
  constructor() {
    super('The Context owner state is missing or invalid');
    this.name = 'ContextStateCorrupt';
  }
}

function extractTerms(taskText: string): string[] {
  return [...new Set(taskText.normalize('NFC').toLocaleLowerCase().match(/[\p{L}\p{N}_-]{2,}/gu) ?? [])]
    .slice(0, MAX_QUERY_TERMS);
}

type ContextEligibilityCandidate = Pick<
  CurrentCognitionRevision,
  | 'allowedInfluence'
  | 'type'
  | 'temporalValidity'
>;

function isContinuousContextType(type: string): boolean {
  return type === 'UserDirective' || type === 'UserPreference' || type === 'UserDecision';
}

function exclusionReason(
  candidate: ContextEligibilityCandidate,
  hasTaskTerms: boolean,
  asOfMs: number,
): ContextReasonCode | null {
  const temporal = candidate.temporalValidity;
  if (
    (temporal.kind === 'EFFECTIVE_FROM' || temporal.kind === 'EFFECTIVE_DURING') &&
    asOfMs < temporal.effectiveFromMs
  ) {
    return 'EXCLUDED_NOT_YET_EFFECTIVE';
  }
  if (
    (temporal.kind === 'EXPIRES_AT' || temporal.kind === 'EFFECTIVE_DURING') &&
    asOfMs >= temporal.expiresAtMs
  ) {
    return 'EXCLUDED_TEMPORALLY_EXPIRED';
  }
  if (!candidate.allowedInfluence.includes('RETRIEVAL')) {
    return 'EXCLUDED_INFLUENCE_NOT_APPLICABLE';
  }
  if (!hasTaskTerms && !isContinuousContextType(candidate.type)) {
    return 'EXCLUDED_LOW_RELEVANCE';
  }
  return null;
}

function renderLine(candidate: CurrentCognitionRevision): string {
  return `- [${candidate.type}; ${candidate.applicability.summary}] ${candidate.statement}\n`;
}

function contextRequestIdentity(
  request: Omit<ContextRequest, 'taskText' | 'currentCwd' | 'deadlineMs'>,
  cognitionWatermark: string,
): string {
  return [
    request.runId,
    request.nativeTurnId,
    request.contextPermissionGeneration,
    request.deletionGenerationObserved,
    cognitionWatermark,
    CONTEXT_RENDERER_VERSION,
  ].join(':');
}
