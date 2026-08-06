import { randomUUID } from 'node:crypto';
import { ContextBuildResultSchema } from './agent-runtime-contract.js';
import type {
  ContextBuildRequest,
  ContextDeliveryOutcome,
  ContextDeliveryResult,
  ContextPort,
  RunCoordinationRecord,
} from './agent-runtime-contract.js';
import type {
  LegacySourceDeletion,
  LifecycleOperation,
  ParticipantResult,
} from '../data-lifecycle/data-lifecycle.js';

export class AgentRuntimeStateCorrupt extends Error {
  readonly code = 'AGENT_RUNTIME_STATE_CORRUPT';

  constructor() {
    super('The authoritative AgentRuntime state is missing or invalid');
    this.name = 'AgentRuntimeStateCorrupt';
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

/** AgentRuntime persistence seam; implementations may only mutate ar_* state. */
export interface AgentRuntimeRepository {
  /** Inserts the run and its delivery receipt in one transaction. */
  insertRunWithDelivery(
    record: Omit<RunCoordinationRecord, 'runStopResult'>,
    delivery: {
      outcome: ContextDeliveryOutcome;
      contextPackIdentity: string | null;
      durationMs: number;
      content: string | null;
    },
  ): TurnDelivery;
  findRunByTurnId(turnId: string): RunCoordinationRecord | null;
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
  /** Removes transient coordination once its canonical turn can no longer replay. */
  purgeRunsForClosedTurns(): number;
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
 * AgentRuntime minimal seam (F0-08): one RunCoordinationRecord per observed
 * turn that has CONTEXT_DELIVERY permission, a bounded context build through
 * the Context seam, and an honest RunStop result. It never stores prompt
 * content and never pretends to control the Codex internal loop.
 */
export class AgentRuntime {
  readonly participantId = 'agent-runtime';

  constructor(
    private readonly repository: AgentRuntimeRepository,
    private readonly context: ContextPort,
    private readonly contextTimeoutMs: number,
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
        : await this.context.readFrozenContextPack(delivery.contextPackIdentity);
    if (
      (delivery.outcome === 'DELIVERED' || delivery.outcome === 'TRUNCATED') &&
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
  purgeClosedTurns(): number {
    return this.repository.purgeRunsForClosedTurns();
  }

  /**
   * Builds the (F0: empty) pack first, then persists run and delivery receipt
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
    const build = await this.buildWithBudget(input, startedAt);
    // No asynchronous work may occur between this authoritative lifecycle
    // check and the synchronous SQLite transaction below. Delete and Agent
    // switch therefore cannot close the turn and then be overwritten by this
    // older build.
    if (!commitAllowed()) {
      throw new AgentRuntimeCommitRejected();
    }
    try {
      return this.repository.insertRunWithDelivery(
        {
          runId: randomUUID(),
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
        },
        build,
      );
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
    startedAt: number,
  ): Promise<{ outcome: ContextDeliveryOutcome; contextPackIdentity: string | null; durationMs: number; content: string | null }> {
    const request: ContextBuildRequest = {
      userId: input.userId,
      projectId: input.projectId,
      agentRegistrationId: input.agentRegistrationId,
      connectorInstallationId: input.connectorInstallationId,
      agentSessionGeneration: input.agentSessionGeneration,
      nativeSessionId: input.nativeSessionId,
      nativeTurnId: input.nativeTurnId,
      taskText: input.taskText,
      currentCwd: input.currentCwd,
      deletionGenerationObserved: input.deletionGenerationObserved,
    };
    try {
      const result = await this.withTimeout(
        this.context.buildContextPack(request),
        this.contextTimeoutMs,
      );
      const parsed = ContextBuildResultSchema.safeParse(result);
      if (!parsed.success) {
        throw new AgentRuntimeStateCorrupt();
      }
      return {
        outcome: parsed.data.outcome,
        contextPackIdentity: parsed.data.packIdentity,
        durationMs: Date.now() - startedAt,
        content: parsed.data.content,
      };
    } catch (error) {
      if (error instanceof ContextBuildTimeout) {
        return {
          outcome: 'TIMEOUT',
          contextPackIdentity: null,
          durationMs: Date.now() - startedAt,
          content: null,
        };
      }
      throw error;
    }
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

  apply(operation: LifecycleOperation): Promise<ParticipantResult> {
    if (operation.operationKind !== 'DELETE_SOURCE' || !this.supports(operation)) {
      throw new AgentRuntimeStateCorrupt();
    }
    if (operation.targetIdentityKind === 'LEGACY_UNSCOPED') {
      this.repository.deleteLegacyRunsForConversation({
        ...operation.legacy,
        deletionGeneration: operation.deletionGeneration,
        sourceGeneration: operation.sourceGeneration,
      });
      return Promise.resolve({ outcome: 'APPLIED' });
    }
    const conversation = operation.conversation;
    if (conversation === null) {
      throw new AgentRuntimeStateCorrupt();
    }
    this.repository.deleteRunsForConversation({
      ...conversation,
      deletionGeneration: operation.deletionGeneration,
    });
    return Promise.resolve({ outcome: 'APPLIED' });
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
