import { randomUUID } from 'node:crypto';
import type {
  ContextBuildRequest,
  ContextDeliveryOutcome,
  ContextDeliveryResult,
  ContextPort,
  RunCoordinationRecord,
} from './agent-runtime-contract.js';

export class AgentRuntimeStateCorrupt extends Error {
  readonly code = 'AGENT_RUNTIME_STATE_CORRUPT';

  constructor() {
    super('The authoritative AgentRuntime state is missing or invalid');
    this.name = 'AgentRuntimeStateCorrupt';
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
  findRun(agentRegistrationId: string, nativeSessionId: string, nativeTurnId: string): RunCoordinationRecord | null;
  insertDeliveryResult(input: {
    runId: string;
    outcome: ContextDeliveryOutcome;
    contextPackIdentity: string | null;
    durationMs: number;
  }): ContextDeliveryResult;
  latestDeliveryResult(runId: string): ContextDeliveryResult | null;
  recordRunStopResult(runId: string, result: string): boolean;
  /** LifecycleParticipant: remove every run of the deleted native session. */
  deleteRunsForNativeSession(agentRegistrationId: string, nativeSessionId: string): void;
}

export interface BeginTurnInput {
  readonly agentRegistrationId: string;
  readonly agentSessionGeneration: number;
  readonly projectId: string;
  readonly nativeSessionId: string;
  readonly nativeTurnId: string;
  readonly contextPermissionGeneration: number;
}

export interface TurnDelivery {
  readonly record: RunCoordinationRecord;
  readonly delivery: ContextDeliveryResult;
  /** Transient pack content (always null in F0); never persisted in ar_*. */
  readonly content: string | null;
}

/** Reads the frozen result of an earlier delivery for the same turn. */
export interface TurnDeliveryLookup {
  findRunForTurn(
    agentRegistrationId: string,
    nativeSessionId: string,
    nativeTurnId: string,
  ): TurnDelivery | null;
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
  constructor(
    private readonly repository: AgentRuntimeRepository,
    private readonly context: ContextPort,
    private readonly contextTimeoutMs: number,
  ) {}

  /** Reads the frozen delivery result of a turn, or null if never begun. */
  findRunForTurn(
    agentRegistrationId: string,
    nativeSessionId: string,
    nativeTurnId: string,
  ): TurnDelivery | null {
    const record = this.repository.findRun(agentRegistrationId, nativeSessionId, nativeTurnId);
    if (record === null) {
      return null;
    }
    const delivery = this.repository.latestDeliveryResult(record.runId);
    if (delivery === null) {
      throw new AgentRuntimeStateCorrupt();
    }
    // Frozen receipts carry no transient content.
    return { record, delivery, content: null };
  }

  /**
   * Builds the (F0: empty) pack first, then persists run and delivery receipt
   * in one transaction. A concurrent duplicate loses to the unique constraint
   * and reads the frozen result instead of corrupting the turn.
   */
  async beginTurnAndDeliverContext(input: BeginTurnInput): Promise<TurnDelivery> {
    const frozen = this.findRunForTurn(
      input.agentRegistrationId,
      input.nativeSessionId,
      input.nativeTurnId,
    );
    if (frozen !== null) {
      return frozen;
    }

    const startedAt = Date.now();
    const build = await this.buildWithBudget(input, startedAt);
    try {
      return this.repository.insertRunWithDelivery(
        {
          runId: randomUUID(),
          agentRegistrationId: input.agentRegistrationId,
          agentSessionGeneration: input.agentSessionGeneration,
          projectId: input.projectId,
          nativeSessionId: input.nativeSessionId,
          nativeTurnId: input.nativeTurnId,
          contextPermissionGeneration: input.contextPermissionGeneration,
          observability: 'OBSERVABLE',
          state: 'OPEN',
        },
        build,
      );
    } catch (error) {
      if (isUniqueConflict(error)) {
        const winner = this.findRunForTurn(
          input.agentRegistrationId,
          input.nativeSessionId,
          input.nativeTurnId,
        );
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
      projectId: input.projectId,
      agentRegistrationId: input.agentRegistrationId,
      nativeSessionId: input.nativeSessionId,
      nativeTurnId: input.nativeTurnId,
    };
    try {
      const result = await this.withTimeout(
        this.context.buildContextPack(request),
        this.contextTimeoutMs,
      );
      return {
        outcome: result.outcome,
        contextPackIdentity: result.packIdentity,
        durationMs: Date.now() - startedAt,
        content: result.content,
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
  propagateSourceDeletion(agentRegistrationId: string, nativeSessionId: string): void {
    this.repository.deleteRunsForNativeSession(agentRegistrationId, nativeSessionId);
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
