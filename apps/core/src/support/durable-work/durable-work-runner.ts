import {
  OWNER_WORK_LANES,
  type OwnerWorkClaim,
  type OwnerWorkLane,
  type OwnerWorkParticipant,
} from './owner-work-contract.js';
import type { OwnerWorkRegistry } from './owner-work-registry.js';

export interface OwnerWorkLaneConfig {
  /** Max claims per participant per pass; MAINTENANCE claims them one at a time. */
  readonly claimLimit: number;
  readonly concurrency: number;
}

export interface RunDueNowOptions {
  /** Restricts a foreground pass without changing the independently polled lanes. */
  readonly lanes?: readonly OwnerWorkLane[];
}

export class OwnerWorkClaimInvalid extends Error {
  readonly code = 'OWNER_WORK_CLAIM_INVALID';

  constructor(participantId: string) {
    super(`owner work participant ${participantId} returned a foreign or malformed claim`);
    this.name = 'OwnerWorkClaimInvalid';
  }
}

/**
 * One runner for the owners' durable work, split into three isolated lanes.
 * CAPTURE/MODEL/MAINTENANCE are scheduling categories only: every owner
 * keeps its own durable truth, the runner just discovers, claims and
 * advances it through the OwnerWorkParticipant port. Each lane has its own
 * timer and AbortController, so a slow, hung or failing lane never stops or
 * delays another one. MODEL concurrency is fixed at 1.
 */
export class DurableWorkRunner {
  private readonly timers = new Map<OwnerWorkLane, NodeJS.Timeout>();
  private readonly controllers = new Map<OwnerWorkLane, AbortController>();
  private readonly laneBusy = new Set<OwnerWorkLane>();
  private readonly laneFailureActive = new Set<OwnerWorkLane>();
  /** Ticks already admitted by a timer; shutdown waits for this exact set. */
  private readonly activeTicks = new Set<Promise<void>>();

  constructor(
    private readonly dependencies: {
      registry: OwnerWorkRegistry;
      lanes: Readonly<Record<OwnerWorkLane, OwnerWorkLaneConfig>>;
      onUnexpectedFailure: (lane: OwnerWorkLane, errorCode: string) => void;
    },
  ) {
    for (const lane of OWNER_WORK_LANES) {
      const config = dependencies.lanes[lane];
      if (
        config === undefined ||
        !Number.isInteger(config.claimLimit) ||
        config.claimLimit < 1 ||
        !Number.isInteger(config.concurrency) ||
        config.concurrency < 1
      ) {
        throw new Error(`owner work lane config is invalid: ${lane}`);
      }
    }
    if (dependencies.lanes.MODEL.concurrency !== 1) {
      throw new Error('MODEL lane concurrency is fixed at 1');
    }
  }

  /** Diagnostics seam: the configured concurrency of one lane (read-only). */
  laneConcurrency(lane: OwnerWorkLane): number {
    return this.dependencies.lanes[lane].concurrency;
  }

  /** Runs one foreground pass. Returns the number of claims attempted. */
  async runDueNow(options: RunDueNowOptions = {}): Promise<number> {
    let attempted = 0;
    const lanes = options.lanes ?? OWNER_WORK_LANES;
    for (const lane of lanes) {
      attempted += await this.runLanePass(lane, new AbortController().signal);
    }
    return attempted;
  }

  start(intervalMs: number, lanes: readonly OwnerWorkLane[] = OWNER_WORK_LANES): void {
    for (const lane of lanes) {
      if (this.timers.has(lane)) {
        continue;
      }
      const controller = new AbortController();
      this.controllers.set(lane, controller);
      const timer = setInterval(() => {
        // A callback can already be queued when stop() clears its interval.
        // Carry the controller that admitted this timer so a stale callback
        // cannot start a new, unabortable tick after shutdown begins.
        this.startTick(lane, controller);
      }, intervalMs);
      timer.unref();
      this.timers.set(lane, timer);
      // The listener and runtime record are already live when composition
      // starts the runner. Admit the first bounded tick now instead of adding
      // one polling interval to every cold catch-up.
      this.startTick(lane, controller);
    }
  }

  /**
   * Stops admission, aborts in-flight owner work, then waits for already
   * admitted ticks to finish. Callers must await this before closing SQLite:
   * an owner is otherwise able to report its final receipt against a closed
   * database during shutdown or a restore switch.
   */
  async stop(): Promise<void> {
    for (const timer of this.timers.values()) {
      clearInterval(timer);
    }
    this.timers.clear();
    for (const controller of this.controllers.values()) {
      controller.abort();
    }
    this.controllers.clear();
    await Promise.all([...this.activeTicks]);
  }

  private startTick(lane: OwnerWorkLane, controller: AbortController): void {
    if (controller.signal.aborted || this.controllers.get(lane) !== controller) {
      return;
    }
    const tick = this.tick(lane, controller.signal);
    this.activeTicks.add(tick);
    void tick.then(
      () => this.activeTicks.delete(tick),
      () => this.activeTicks.delete(tick),
    );
  }

  private async tick(lane: OwnerWorkLane, signal: AbortSignal): Promise<void> {
    if (signal.aborted || this.laneBusy.has(lane)) {
      return;
    }
    this.laneBusy.add(lane);
    try {
      while (!signal.aborted) {
        const passAttempted = await this.runLanePass(lane, signal);
        this.laneFailureActive.delete(lane);
        if (passAttempted === 0 || signal.aborted) break;
        // A busy lane keeps draining without the fixed polling delay, but a
        // batch boundary always gives HTTP and the independently timed lanes
        // a chance to run.
        await new Promise<void>((resolveYield) => setImmediate(resolveYield));
      }
    } catch (error) {
      // One persistent diagnostic per failure streak; the lane retries on its
      // next tick and the other lanes are never touched.
      if (this.laneFailureActive.has(lane)) {
        return;
      }
      this.laneFailureActive.add(lane);
      this.reportFailure(lane, this.errorCode(error));
    } finally {
      this.laneBusy.delete(lane);
    }
  }

  private async runLanePass(lane: OwnerWorkLane, signal: AbortSignal): Promise<number> {
    const config = this.dependencies.lanes[lane];
    let attempted = 0;
    let structuralFailure: unknown = null;
    for (const participant of this.dependencies.registry.participantsForLane(lane)) {
      if (signal.aborted) {
        break;
      }
      try {
        attempted += lane === 'MAINTENANCE'
          ? await this.runMaintenanceQuantum(participant, signal, config.claimLimit)
          : await this.executeClaims(
              participant,
              this.claimDue(participant, Date.now(), config.claimLimit),
              signal,
              config.concurrency,
            );
      } catch (error) {
        // A structurally broken participant is contained to its own claim
        // batch: the lane reports it once per streak and the other
        // participants still advance. It never reaches another lane.
        structuralFailure ??= error;
      }
    }
    if (structuralFailure !== null) {
      throw structuralFailure;
    }
    return attempted;
  }

  /**
   * Synchronous SQLite maintenance keeps one participant's working set hot
   * for a bounded quantum, but never leases work ahead of the claim being
   * applied. This lets an owner absorb adjacent pending receipts inside its
   * canonical batch transaction and avoids leaving a tail of preclaimed work
   * when shutdown interrupts the lane.
   */
  private async runMaintenanceQuantum(
    participant: OwnerWorkParticipant,
    signal: AbortSignal,
    quantum: number,
  ): Promise<number> {
    let attempted = 0;
    while (attempted < quantum && !signal.aborted) {
      const claims = this.claimDue(participant, Date.now(), 1);
      if (claims.length > 1) {
        throw new Error('MAINTENANCE_PARTICIPANT_PRECLAIMED_WORK');
      }
      if (claims.length === 0) break;
      // Claim and apply are separate owner transactions. Yield exactly at
      // their boundary so HTTP remains responsive without switching owners.
      await new Promise<void>((resolveYield) => setImmediate(resolveYield));
      attempted += await this.executeClaims(participant, claims, signal, 1);
      if (attempted < quantum && !signal.aborted) {
        await new Promise<void>((resolveYield) => setImmediate(resolveYield));
      }
    }
    return attempted;
  }

  private async executeClaims(
    participant: OwnerWorkParticipant,
    claims: readonly OwnerWorkClaim[],
    signal: AbortSignal,
    concurrency: number,
  ): Promise<number> {
    let attempted = 0;
    let index = 0;
    const workers = Array.from(
      { length: Math.min(concurrency, claims.length) },
      async () => {
        while (index < claims.length && !signal.aborted) {
          const claim = claims[index] as OwnerWorkClaim;
          index += 1;
          attempted += 1;
          try {
            await participant.executeClaim(claim, signal);
            // Owner maintenance is synchronous SQLite work today. Yielding
            // between claims preserves its owner-local state machine while
            // letting the loopback server accept health and user requests
            // during a large Support backlog.
            if (participant.lane === 'MAINTENANCE' && index < claims.length && !signal.aborted) {
              await new Promise<void>((resolveYield) => setImmediate(resolveYield));
            }
          } catch (error) {
            // The owner gets the original claim token back; the runner never
            // writes owner tables itself.
            try {
              participant.failClaim(claim, { errorCode: this.errorCode(error) });
            } catch (failureError) {
              this.reportFailure(participant.lane, this.errorCode(failureError));
            }
          }
        }
      },
    );
    await Promise.all(workers);
    return attempted;
  }

  private claimDue(
    participant: OwnerWorkParticipant,
    nowMs: number,
    limit: number,
  ): readonly OwnerWorkClaim[] {
    const claims = participant.claimDue(nowMs, limit);
    for (const claim of claims) {
      if (
        claim.ownerId !== participant.participantId ||
        claim.workId.length === 0 ||
        claim.claimToken.length === 0 ||
        !Number.isSafeInteger(claim.leaseUntilMs) ||
        !Number.isSafeInteger(claim.deadlineMs)
      ) {
        throw new OwnerWorkClaimInvalid(participant.participantId);
      }
    }
    return claims;
  }

  private reportFailure(lane: OwnerWorkLane, errorCode: string): void {
    try {
      this.dependencies.onUnexpectedFailure(lane, errorCode);
    } catch (error) {
      process.stderr.write(
        `[sapilume] owner work failure reporting failed (${this.errorCode(error)})\n`,
      );
    }
  }

  private errorCode(error: unknown): string {
    if (
      typeof error === 'object' &&
      error !== null &&
      'code' in error &&
      typeof error.code === 'string'
    ) {
      return error.code;
    }
    return error instanceof Error ? error.name : 'DURABLE_WORK_FAILED';
  }
}
