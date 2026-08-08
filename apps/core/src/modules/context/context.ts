import { randomUUID } from 'node:crypto';
import type { LifecycleOperation, ParticipantResult } from '../data-lifecycle/data-lifecycle.js';
import type { CurrentCognitionRevision } from '../cognition/cognition-contract.js';
import type { TemporalValidity } from '../cognition/cognition-model-port.js';
import {
  CONTEXT_RENDERER_VERSION,
  ContextDeadlineExceeded,
  ContextLexicalCandidateStale,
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
  readonly participantId = 'context';

  constructor(private readonly dependencies: ContextDependencies) {}

  prepare(request: ContextRequest): PreparedContextPack {
    this.assertBeforeDeadline(request.deadlineMs);
    const query = request.taskText.slice(0, MAX_QUERY_CHARS);
    const terms = extractTerms(query);
    const asOfMs = this.dependencies.nowMs();
    this.assertBeforeDeadline(request.deadlineMs);
    let candidateRefs;
    try {
      candidateRefs = this.dependencies.lexicalCandidates.contextCandidates({
        terms,
        projectId: request.projectId,
        agentRegistrationId: request.agentRegistrationId,
        limit: Math.max(this.dependencies.maxItems() * 4, 20),
      });
    } catch (error) {
      if (error instanceof ContextLexicalCandidateStale) {
        throw new ContextIndexStale();
      }
      throw error;
    }
    this.assertBeforeDeadline(request.deadlineMs);
    const ownerWatermark = this.dependencies.cognition.currentWatermark();
    if (this.dependencies.lexicalCandidates.appliedWatermark() !== ownerWatermark) {
      throw new ContextIndexStale();
    }
    this.assertBeforeDeadline(request.deadlineMs);
    const confirmed = this.dependencies.cognition.readCurrent(candidateRefs.map((candidate) => candidate.revisionId));
    this.assertBeforeDeadline(request.deadlineMs);
    const order = new Map(candidateRefs.map((candidate, index) => [candidate.revisionId, index]));
    const items: ContextPackItem[] = [];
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
      const exclusion = exclusionReason(candidate, {
        projectId: request.projectId,
        agentRegistrationId: request.agentRegistrationId,
        hasTaskTerms: terms.length > 0,
      }, asOfMs);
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
    candidates.sort((left, right) => rankCandidate(left, right, order, terms));
    this.assertBeforeDeadline(request.deadlineMs);
    let rendered = 'Sapilume cognition:\n';
    let truncated = false;
    for (const candidate of candidates) {
      this.assertBeforeDeadline(request.deadlineMs);
      const inclusionCodes: ContextReasonCode[] = [
        'INCLUDED_SCOPE_MATCH',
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
      items.push({
        cognitionId: candidate.cognitionId,
        revisionId: candidate.revisionId,
        type: candidate.type,
        effectiveScope: candidate.effectiveScope,
        statement: candidate.statement,
        allowedInfluence: candidate.allowedInfluence,
        sourceIds,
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
      rendererVersion: CONTEXT_RENDERER_VERSION,
      items,
      decisions,
      renderedContent: rendered,
      truncated,
    };
  }

  commit<T>(prepared: PreparedContextPack, committer: (prepared: PreparedContextPack) => T): T {
    this.assertBeforeDeadline(prepared.deadlineMs);
    return this.dependencies.repository.transact(() => {
      this.dependencies.repository.persist(prepared);
      return committer(prepared);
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
    projectId: string;
    cognitionId?: string | undefined;
    revisionId?: string | undefined;
  }): ContextPackExplanation | null {
    const frozen = this.dependencies.repository.readExplanation(input);
    if (frozen === null || input.cognitionId === undefined) return frozen;
    const decided = frozen.decisions.find((decision) => decision.cognitionId === input.cognitionId);
    if (decided !== undefined) {
      return { ...frozen, status: 'FROZEN', decisions: [decided] };
    }
    if (input.revisionId === undefined) {
      return { ...frozen, status: 'HISTORICAL_DECISION_UNAVAILABLE', decisions: [] };
    }
    const inspection = this.dependencies.cognition.inspectContextCandidate(input.revisionId);
    if (inspection === null) {
      return { ...frozen, status: 'HISTORICAL_DECISION_UNAVAILABLE', decisions: [] };
    }
    if (inspection.kind === 'EXCLUDED') {
      return inspection.cognitionId !== input.cognitionId
        ? { ...frozen, status: 'HISTORICAL_DECISION_UNAVAILABLE', decisions: [] }
        : {
            ...frozen,
            status: 'ON_DEMAND',
            decisions: [{
              cognitionId: inspection.cognitionId,
              revisionId: inspection.revisionId,
              outcome: 'EXCLUDED',
              reasonCodes: [inspection.reasonCode],
              item: null,
            }],
          };
    }
    const revision = inspection.revision;
    if (
      revision.cognitionId !== input.cognitionId ||
      revision.revisionCreatedAtMs > frozen.evaluatedAtMs
    ) {
      return { ...frozen, status: 'HISTORICAL_DECISION_UNAVAILABLE', decisions: [] };
    }
    // The pack intentionally does not persist task text. The shared evaluator
    // can still judge every owner fact that is frozen in the Pack; a current
    // revision that passes them but had no decision was outside the bounded
    // top candidate set and is therefore honestly low-relevance, never a
    // retroactive member.
    const reasonCode = exclusionReason(revision, {
      projectId: frozen.projectId,
      agentRegistrationId: frozen.agentRegistrationId,
      hasTaskTerms: false,
    }, frozen.evaluatedAtMs) ?? 'EXCLUDED_LOW_RELEVANCE';
    return {
      ...frozen,
      status: 'ON_DEMAND',
      decisions: [{
        cognitionId: revision.cognitionId,
        revisionId: revision.revisionId,
        outcome: 'EXCLUDED',
        reasonCodes: [reasonCode],
        item: null,
      }],
    };
  }

  latestPackForCognition(input: { projectId: string; cognitionId: string }): string | null {
    return this.dependencies.repository.findLatestPackForCognition(input);
  }

  /** Startup/maintenance entry: never runs from prepare, so a failed Context
   * build cannot leave Context owner writes behind before final recheck. */
  purgeExpired(nowMs = Date.now()): number {
    return this.dependencies.repository.purgeExpired(
      nowMs - this.dependencies.retentionDays() * 24 * 60 * 60 * 1000,
    );
  }

  supports(operation: LifecycleOperation): boolean {
    return operation.operationKind === 'DELETE_SOURCE' && operation.targetIdentityKind === 'SOURCE_ID';
  }

  apply(operation: LifecycleOperation): ParticipantResult {
    if (!this.supports(operation) || operation.targetIdentityKind !== 'SOURCE_ID') {
      throw new ContextStateCorrupt();
    }
    this.dependencies.repository.invalidateSource(operation.sourceId, Date.now());
    return { outcome: 'APPLIED' };
  }

  private assertBeforeDeadline(deadlineMs: number): void {
    if (this.dependencies.deadlineNowMs() >= deadlineMs) {
      throw new ContextDeadlineExceeded();
    }
  }
}

export class ContextIndexStale extends Error {
  readonly code = 'CONTEXT_INDEX_STALE';
  constructor() {
    super('The lexical Context index is behind the Cognition owner watermark');
    this.name = 'ContextIndexStale';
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

type RankedCognition = Pick<
  CurrentCognitionRevision,
  'revisionId' | 'effectiveScope' | 'type' | 'assertion' | 'revisionCreatedAtMs' | 'temporalValidity'
>;

type ContextEligibilityCandidate = Pick<
  CurrentCognitionRevision,
  | 'effectiveScope'
  | 'scopeProjectId'
  | 'scopeAgentRegistrationId'
  | 'allowedInfluence'
  | 'type'
  | 'temporalValidity'
>;

function rankCandidate(
  left: RankedCognition,
  right: RankedCognition,
  lexicalOrder: ReadonlyMap<string, number>,
  terms: readonly string[],
): number {
  const leftLexical = terms.length === 0 ? 0 : (lexicalOrder.get(left.revisionId) ?? Number.MAX_SAFE_INTEGER);
  const rightLexical = terms.length === 0 ? 0 : (lexicalOrder.get(right.revisionId) ?? Number.MAX_SAFE_INTEGER);
  return (
    leftLexical - rightLexical ||
    scopeRank(right.effectiveScope) - scopeRank(left.effectiveScope) ||
    typeRank(right.type) - typeRank(left.type) ||
    assertionRank(right.assertion) - assertionRank(left.assertion) ||
    right.revisionCreatedAtMs - left.revisionCreatedAtMs ||
    temporalSpecificityRank(right.temporalValidity) - temporalSpecificityRank(left.temporalValidity) ||
    temporalKey(left.temporalValidity).localeCompare(temporalKey(right.temporalValidity)) ||
    left.revisionId.localeCompare(right.revisionId)
  );
}

function temporalSpecificityRank(value: TemporalValidity): number {
  return value.kind === 'EFFECTIVE_DURING'
    ? 3
    : value.kind === 'EFFECTIVE_FROM' || value.kind === 'EXPIRES_AT'
      ? 2
      : 1;
}

function temporalKey(value: TemporalValidity): string {
  switch (value.kind) {
    case 'STANDING':
      return 'STANDING';
    case 'EFFECTIVE_FROM':
      return `EFFECTIVE_FROM:${value.effectiveFromMs}`;
    case 'EXPIRES_AT':
      return `EXPIRES_AT:${value.expiresAtMs}`;
    case 'EFFECTIVE_DURING':
      return `EFFECTIVE_DURING:${value.effectiveFromMs}:${value.expiresAtMs}`;
  }
}

function scopeRank(scope: string): number {
  return scope === 'PROJECT_AGENT' ? 2 : scope === 'PROJECT' ? 1 : 0;
}

function typeRank(type: string): number {
  return type === 'UserDirective' ? 2 : type === 'ProjectDecision' ? 1 : 0;
}

function assertionRank(assertion: string): number {
  return assertion === 'USER_CONFIRMED' ? 1 : 0;
}

function isContinuousContextType(type: string): boolean {
  return type === 'UserDirective' || type === 'UserPreference' || type === 'ProjectDecision';
}

function exclusionReason(
  candidate: ContextEligibilityCandidate,
  scope: {
    readonly projectId: string;
    readonly agentRegistrationId: string;
    readonly hasTaskTerms: boolean;
  },
  asOfMs: number,
): ContextReasonCode | null {
  if (
    (candidate.effectiveScope !== 'USER_GLOBAL' && candidate.scopeProjectId !== scope.projectId) ||
    (candidate.scopeAgentRegistrationId !== null && candidate.scopeAgentRegistrationId !== scope.agentRegistrationId)
  ) {
    return 'EXCLUDED_SCOPE_MISMATCH';
  }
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
  if (candidate.type === 'ProcedureHypothesis' || (!scope.hasTaskTerms && !isContinuousContextType(candidate.type))) {
    return 'EXCLUDED_LOW_RELEVANCE';
  }
  return null;
}

function renderLine(candidate: { type: string; effectiveScope: string; statement: string }): string {
  return `- [${candidate.type}; ${candidate.effectiveScope}] ${candidate.statement}\n`;
}

function contextRequestIdentity(
  request: Omit<ContextRequest, 'taskText' | 'currentCwd' | 'deadlineMs'>,
  cognitionWatermark: string,
): string {
  return [
    request.runId,
    request.nativeTurnId,
    request.projectId,
    request.contextPermissionGeneration,
    request.deletionGenerationObserved,
    cognitionWatermark,
    CONTEXT_RENDERER_VERSION,
  ].join(':');
}
