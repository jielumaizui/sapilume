import {
  OWNER_WORK_LANES,
  type OwnerWorkClaim,
  type OwnerWorkLane,
  type OwnerWorkParticipant,
} from './owner-work-contract.js';
import type { OwnerWorkRegistry } from './owner-work-registry.js';

export interface OwnerWorkLaneConfig {
  readonly claimLimit: number;
  readonly concurrency: number;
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

  constructor(
    private readonly dependencies: {
      registry: OwnerWorkRegistry;
      lanes: Readonly<Record<OwnerWorkLane, OwnerWorkLaneConfig>>;
      onUnexpectedFailure: (lane: OwnerWorkLane, errorCode: string) => void;
      afterLanePass?: ((lane: OwnerWorkLane, attempted: number) => void) | undefined;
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

  /** Runs one pass of every lane. Returns the number of claims attempted. */
  async runDueNow(): Promise<number> {
    let attempted = 0;
    for (const lane of OWNER_WORK_LANES) {
      attempted += await this.runLanePass(lane, new AbortController().signal);
    }
    return attempted;
  }

  start(intervalMs: number): void {
    for (const lane of OWNER_WORK_LANES) {
      if (this.timers.has(lane)) {
        continue;
      }
      const controller = new AbortController();
      this.controllers.set(lane, controller);
      const timer = setInterval(() => {
        void this.tick(lane);
      }, intervalMs);
      timer.unref();
      this.timers.set(lane, timer);
    }
  }

  stop(): void {
    for (const timer of this.timers.values()) {
      clearInterval(timer);
    }
    this.timers.clear();
    for (const controller of this.controllers.values()) {
      controller.abort();
    }
    this.controllers.clear();
  }

  private async tick(lane: OwnerWorkLane): Promise<void> {
    if (this.laneBusy.has(lane)) {
      return;
    }
    this.laneBusy.add(lane);
    try {
      const signal = this.controllers.get(lane)?.signal ?? new AbortController().signal;
      const attempted = await this.runLanePass(lane, signal);
      this.laneFailureActive.delete(lane);
      this.reportPass(lane, attempted);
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
        const claims = participant.claimDue(Date.now(), config.claimLimit);
        attempted += await this.executeClaims(participant, claims, signal, config.concurrency);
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

  private reportPass(lane: OwnerWorkLane, attempted: number): void {
    try {
      this.dependencies.afterLanePass?.(lane, attempted);
    } catch (error) {
      process.stderr.write(
        `[sapilume] owner work pass reporting failed (${this.errorCode(error)})\n`,
      );
    }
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
