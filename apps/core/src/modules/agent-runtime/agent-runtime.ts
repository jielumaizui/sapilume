import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import type {
  ContextDeliveryOutcome,
  ContextDeliveryResult,
  RunCoordinationRecord,
} from './agent-runtime-contract.js';
import { ContextIndexStale } from '../context/context.js';
import {
  ContextDeadlineExceeded,
  type ContextPort,
  type PreparedContextPack,
} from '../context/context-contract.js';
import type { ContextExplanationSummary } from '../context/context-contract.js';
import type {
  LegacySourceDeletion,
  LifecycleOperation,
  ParticipantResult,
} from '../data-lifecycle/data-lifecycle.js';

export class AgentRuntimeStateCorrupt extends Error {
  readonly code = 'AGENT_RUNTIME_STATE_CORRUPT';

  constructor(cause?: unknown) {
    super('The authoritative AgentRuntime state is missing or invalid');
    this.name = 'AgentRuntimeStateCorrupt';
    if (cause !== undefined) {
      this.cause = cause;
    }
  }
}

/**
 * The Context build finished after the authoritative ConnectorTurn stopped
 * being eligible to commit. The gateway maps this internal coordination
 * result back to the current public lifecycle outcome.
 */
export class AgentRuntimeCommitRejected extends Error {
  readonly code = 'AGENT_RUNTIME_COMMIT_REJECTED';

  constructor() {
    super('The Context build no longer belongs to an open connector turn');
    this.name = 'AgentRuntimeCommitRejected';
  }
}

/** The opaque run id is unknown to this Project (including another Project's run). */
export class AgentRuntimeRunUnknown extends Error {
  readonly code = 'AGENT_RUNTIME_RUN_UNKNOWN';

  constructor(readonly runId: string) {
    super(`No controllable run ${runId}`);
    this.name = 'AgentRuntimeRunUnknown';
  }
}

/** AgentRuntime persistence seam; implementations may only mutate ar_* state. */
export interface AgentRuntimeRepository {
  /** Inserts a no-pack result and its run in one repository-owned transaction. */
  insertRunWithDelivery(
    record: Omit<RunCoordinationRecord, 'runStopResult'>,
    delivery: {
      outcome: ContextDeliveryOutcome;
      contextPackIdentity: string | null;
      durationMs: number;
      content: string | null;
    },
  ): TurnDelivery;
  /** Called only inside Context's transaction after Context has persisted ct_*. */
  insertRunWithDeliveryInContextTransaction(
    record: Omit<RunCoordinationRecord, 'runStopResult'>,
    delivery: {
      outcome: ContextDeliveryOutcome;
      contextPackIdentity: string | null;
      durationMs: number;
      content: string | null;
    },
  ): TurnDelivery;
  findRunByTurnId(turnId: string): RunCoordinationRecord | null;
  findRunById(runId: string): RunCoordinationRecord | null;
  listRunsForProject(projectId: string, limit: number): readonly RunCoordinationRecord[];
  insertDeliveryResult(input: {
    runId: string;
    outcome: ContextDeliveryOutcome;
    contextPackIdentity: string | null;
    durationMs: number;
  }): ContextDeliveryResult;
  latestDeliveryResult(runId: string): ContextDeliveryResult | null;
  recordRunStopResult(runId: string, result: string): boolean;
  /** LifecycleParticipant: remove only runs older than the exact tombstone. */
  deleteRunsForConversation(input: {
    turnId: string;
    agentRegistrationId: string;
    connectorInstallationId: string;
    nativeSessionId: string;
    nativeTurnId: string;
    projectId: string;
    deletionGeneration: number;
  }): void;
  /** Restore-only deletion of rows migrated from the pre-ConnectorTurn schema. */
  deleteLegacyRunsForConversation(input: LegacySourceDeletion): void;
  /** Content-free turn references used by composition to reconcile owner lifecycles. */
  listCoordinatedTurnIds(): readonly string[];
  /** Removes pre-ConnectorTurn coordination rows that have no canonical turn identity. */
  deleteUnlinkedRuns(): number;
  /** Removes only AgentRuntime state for the exact turn identities selected by composition. */
  deleteRunsForTurnIds(turnIds: readonly string[]): number;
}

export interface BeginTurnInput {
  readonly turnId: string;
  readonly userId: string;
  readonly agentRegistrationId: string;
  readonly connectorInstallationId: string;
  readonly agentSessionGeneration: number;
  readonly projectId: string;
  readonly nativeSessionId: string;
  readonly nativeTurnId: string;
  readonly contextPermissionGeneration: number;
  readonly deletionGenerationObserved: number;
  readonly taskText: string;
  readonly currentCwd: string | null;
}

export interface TurnDelivery {
  readonly record: RunCoordinationRecord;
  readonly delivery: ContextDeliveryResult;
  /** Transient pack content (always null in F0); never persisted in ar_*. */
  readonly content: string | null;
}

export interface RunStopResult {
  readonly outcome: 'UNSUPPORTED_BY_CONNECTOR';
  readonly detail: string;
}

/**
 * One RunCoordinationRecord per observed turn with CONTEXT_DELIVERY permission,
 * a bounded Context build, and an honest RunStop result. It never stores prompt
 * content and never pretends to control the Codex internal loop.
 */
export class AgentRuntime {
  readonly participantId = 'agent-runtime';

  constructor(
    private readonly repository: AgentRuntimeRepository,
    private readonly context: ContextPort,
    private readonly contextTimeoutMs: number | (() => number),
  ) {}

  /** Reads the frozen delivery result of a turn, or null if never begun. */
  async findRunForTurn(turnId: string): Promise<TurnDelivery | null> {
    const record = this.repository.findRunByTurnId(turnId);
    if (record === null) {
      return null;
    }
    const delivery = this.repository.latestDeliveryResult(record.runId);
    if (delivery === null) {
      throw new AgentRuntimeStateCorrupt();
    }
    const content =
      delivery.contextPackIdentity === null
        ? null
        : this.context.readFrozen({
            runId: record.runId,
            nativeTurnId: record.nativeTurnId,
            packIdentity: delivery.contextPackIdentity,
          })?.content ?? null;
    if (
      (delivery.outcome === 'DELIVERED' || delivery.outcome === 'TRUNCATED' || delivery.outcome === 'DELIVERED_EMPTY') &&
      content === null
    ) {
      throw new AgentRuntimeStateCorrupt();
    }
    return { record, delivery, content };
  }

  /**
   * Run coordination is only needed while Context can replay for an open
   * turn. ConnectorTurn keeps the durable identity barrier; ar_* must not
   * grow as an unbounded second turn history.
   */
  listCoordinatedTurnIds(): readonly string[] {
    return this.repository.listCoordinatedTurnIds();
  }

  purgeUnlinkedRuns(): number {
    return this.repository.deleteUnlinkedRuns();
  }

  purgeTurnIds(turnIds: readonly string[]): number {
    return this.repository.deleteRunsForTurnIds(turnIds);
  }

  /** Bounded, content-free Control Center view of current Project runs. */
  listRunsForProject(projectId: string, limit: number): readonly RunCoordinationRecord[] {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
      throw new AgentRuntimeStateCorrupt();
    }
    return this.repository.listRunsForProject(projectId, limit);
  }

  explanationSummary(record: RunCoordinationRecord, delivery: ContextDeliveryResult): ContextExplanationSummary | null {
    return delivery.contextPackIdentity === null
      ? null
      : this.context.explanationSummary({
          runId: record.runId,
          nativeTurnId: record.nativeTurnId,
          packIdentity: delivery.contextPackIdentity,
        });
  }

  /**
   * Builds an in-memory Context pack first, then atomically persists Context,
   * run and delivery receipt
   * in one transaction. A concurrent duplicate loses to the unique constraint
   * and reads the frozen result instead of corrupting the turn.
   */
  async beginTurnAndDeliverContext(
    input: BeginTurnInput,
    commitAllowed: () => boolean,
  ): Promise<TurnDelivery> {
    const frozen = await this.findRunForTurn(input.turnId);
    if (frozen !== null) {
      return frozen;
    }

    const startedAt = Date.now();
    const deadlineMs = performance.now() + this.effectiveTimeoutMs();
    const runId = randomUUID();
    const build = await this.buildWithBudget(input, runId, startedAt, deadlineMs);
    // No asynchronous work may occur between this authoritative lifecycle
    // check and the synchronous SQLite transaction below. Delete and Agent
    // switch therefore cannot close the turn and then be overwritten by this
    // older build.
    if (!commitAllowed()) {
      throw new AgentRuntimeCommitRejected();
    }
    try {
      const record = this.newRunRecord(input, runId);
      if (build.prepared === null) {
        return this.repository.insertRunWithDelivery(record, build.delivery);
      }
      try {
        return this.context.commit(build.prepared, () => this.repository.insertRunWithDeliveryInContextTransaction(
          record,
          build.delivery,
        ));
      } catch (error) {
        if (error instanceof ContextDeadlineExceeded) {
          return this.repository.insertRunWithDelivery(
            record,
            this.noPackDelivery(startedAt, 'TIMEOUT').delivery,
          );
        }
        throw error;
      }
    } catch (error) {
      if (isUniqueConflict(error)) {
        const winner = await this.findRunForTurn(input.turnId);
        if (winner !== null) {
          return winner;
        }
      }
      throw error;
    }
  }

  private async buildWithBudget(
    input: BeginTurnInput,
    runId: string,
    startedAt: number,
    deadlineMs: number,
  ): Promise<{
    prepared: PreparedContextPack | null;
    delivery: { outcome: ContextDeliveryOutcome; contextPackIdentity: string | null; durationMs: number; content: string | null };
  }> {
    const request = {
      runId,
      userId: input.userId,
      projectId: input.projectId,
      agentRegistrationId: input.agentRegistrationId,
      nativeSessionId: input.nativeSessionId,
      nativeTurnId: input.nativeTurnId,
      currentCwd: input.currentCwd,
      connectorInstallationId: input.connectorInstallationId,
      agentSessionGeneration: input.agentSessionGeneration,
      taskText: input.taskText,
      contextPermissionGeneration: input.contextPermissionGeneration,
      deletionGenerationObserved: input.deletionGenerationObserved,
      deadlineMs,
    };
    try {
      const prepared = await this.withTimeout(
        Promise.resolve().then(() => this.context.prepare(request)),
        Math.max(0, deadlineMs - performance.now()),
      );
      if (performance.now() >= deadlineMs) {
        throw new ContextBuildTimeout();
      }
      return {
        prepared,
        delivery: {
          outcome:
            prepared.items.length === 0
              ? 'DELIVERED_EMPTY'
              : prepared.truncated
                ? 'TRUNCATED'
                : 'DELIVERED',
          contextPackIdentity: prepared.packIdentity,
          durationMs: Date.now() - startedAt,
          content: prepared.renderedContent,
        },
      };
    } catch (error) {
      if (error instanceof ContextBuildTimeout || error instanceof ContextDeadlineExceeded) {
        return this.noPackDelivery(startedAt, 'TIMEOUT');
      }
      if (error instanceof ContextIndexStale) {
        return this.noPackDelivery(startedAt, 'TIMEOUT');
      }
      throw new AgentRuntimeStateCorrupt(error);
    }
  }

  private noPackDelivery(
    startedAt: number,
    outcome: 'TIMEOUT',
  ): { prepared: null; delivery: { outcome: ContextDeliveryOutcome; contextPackIdentity: null; durationMs: number; content: null } } {
    return { prepared: null, delivery: { outcome, contextPackIdentity: null, durationMs: Date.now() - startedAt, content: null } };
  }

  private effectiveTimeoutMs(): number {
    return typeof this.contextTimeoutMs === 'function'
      ? this.contextTimeoutMs()
      : this.contextTimeoutMs;
  }

  private newRunRecord(
    input: BeginTurnInput,
    runId: string,
  ): Omit<RunCoordinationRecord, 'runStopResult'> {
    return {
      runId,
      turnId: input.turnId,
      agentRegistrationId: input.agentRegistrationId,
      connectorInstallationId: input.connectorInstallationId,
      agentSessionGeneration: input.agentSessionGeneration,
      projectId: input.projectId,
      nativeSessionId: input.nativeSessionId,
      nativeTurnId: input.nativeTurnId,
      contextPermissionGeneration: input.contextPermissionGeneration,
      deletionGenerationObserved: input.deletionGenerationObserved,
      observability: 'OBSERVABLE',
      state: 'OPEN',
    };
  }

  private withTimeout<T>(operation: Promise<T>, timeoutMs: number): Promise<T> {
    return new Promise((resolveRun, rejectRun) => {
      const timer = setTimeout(() => rejectRun(new ContextBuildTimeout()), timeoutMs);
      operation.then(
        (value) => {
          clearTimeout(timer);
          resolveRun(value);
        },
        (error: unknown) => {
          clearTimeout(timer);
          rejectRun(error instanceof Error ? error : new Error(String(error)));
        },
      );
    });
  }

  /** LifecycleParticipant: deletion of a source removes its coordination records. */
  supports(operation: LifecycleOperation): boolean {
    return (
      operation.operationKind === 'DELETE_SOURCE' &&
      (operation.targetIdentityKind !== 'SOURCE_ID' || operation.conversation !== null)
    );
  }

  apply(operation: LifecycleOperation): ParticipantResult {
    if (operation.operationKind !== 'DELETE_SOURCE' || !this.supports(operation)) {
      throw new AgentRuntimeStateCorrupt();
    }
    if (operation.targetIdentityKind === 'LEGACY_UNSCOPED') {
      this.repository.deleteLegacyRunsForConversation({
        ...operation.legacy,
        deletionGeneration: operation.deletionGeneration,
        sourceGeneration: operation.sourceGeneration,
      });
      return { outcome: 'APPLIED' };
    }
    const conversation = operation.conversation;
    if (conversation === null) {
      throw new AgentRuntimeStateCorrupt();
    }
    this.repository.deleteRunsForConversation({
      ...conversation,
      deletionGeneration: operation.deletionGeneration,
    });
    return { outcome: 'APPLIED' };
  }

  /**
   * RunStop for a Codex turn: the Codex connector cannot interrupt an
   * in-flight turn (RUN_BOUNDARY only), so the result is the honest
   * capability limitation, recorded on the run.
   */
  requestRunStop(runId: string): RunStopResult {
    const result: RunStopResult = {
      outcome: 'UNSUPPORTED_BY_CONNECTOR',
      detail:
        'The Codex connector observes turns but cannot interrupt an in-flight turn (RUN_BOUNDARY). To stop work, interrupt it in Codex directly.',
    };
    if (!this.repository.recordRunStopResult(runId, result.outcome)) {
      throw new AgentRuntimeStateCorrupt();
    }
    return result;
  }

  /** Project boundary check stays in the AgentRuntime owner, not the HTTP facade. */
  requestRunStopForProject(runId: string, projectId: string): RunStopResult {
    const run = this.repository.findRunById(runId);
    if (run === null || run.projectId !== projectId) {
      throw new AgentRuntimeRunUnknown(runId);
    }
    return this.requestRunStop(runId);
  }
}

class ContextBuildTimeout extends Error {
  constructor() {
    super('context build timeout');
    this.name = 'ContextBuildTimeout';
  }
}

function isUniqueConflict(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as { code?: unknown }).code === 'SQLITE_CONSTRAINT_UNIQUE'
  );
}
