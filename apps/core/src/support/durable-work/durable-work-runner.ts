import {
  OWNER_WORK_LANES,
  ownerWorkErrorCode,
  type OwnerWorkClaim,
  type OwnerWorkLane,
  type OwnerWorkParticipant,
  type SettleLocalOwnerWork,
} from './owner-work-contract.js';
import type { OwnerWorkRegistry } from './owner-work-registry.js';
import type { ApplicationAdmissionGate, ApplicationExclusiveAdmission } from '../request-quiescence.js';

// Bound synchronous CAPTURE bursts without paying an event-loop turn per short claim.
const CAPTURE_YIELD_INTERVAL_MS = 4;

export interface OwnerWorkLaneConfig {
  /** Max claims per participant per pass; MAINTENANCE claims them one at a time. */
  readonly claimLimit: number;
  readonly concurrency: number;
}

export interface RunDueNowOptions {
  /** Restricts a foreground pass without changing the independently polled lanes. */
  readonly lanes?: readonly OwnerWorkLane[];
  /** Gate-issued capability for owner work that belongs to a live exclusive operation. */
  readonly inheritedExclusive?: ApplicationExclusiveAdmission;
}

export interface StartOwnerWorkOptions {
  readonly lanes?: readonly OwnerWorkLane[];
  /**
   * Admit the first tick when the lane is registered. Core uses a deferred
   * first pass for MODEL/MAINTENANCE so a large SQLite backlog cannot delay
   * publishing the already-bound runtime surface.
   */
  readonly initialPass?: boolean;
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
  /** Admitted lane ticks; shutdown waits for this exact set. */
  private readonly activeTicks = new Set<Promise<void>>();
  /** Foreground passes are also writer admission and must drain before a cut. */
  private readonly activeForegroundPasses = new Set<Promise<number>>();
  private claimAdmissionSuspended = false;
  /**
   * Bounded user-facing work may finish owner mutations directly instead of
   * waiting for a polling lane. While such work is active, MAINTENANCE keeps
   * any claim it already owns but does not claim another one. This is only an
   * in-memory scheduling priority: owner receipts and retry state remain in
   * their canonical tables, and CAPTURE/MODEL continue independently.
   */
  private foregroundPriorityHolders = 0;

  constructor(
    private readonly dependencies: {
      registry: OwnerWorkRegistry;
      admissionGate: ApplicationAdmissionGate;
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

  /** Wake the existing lane after user admission; its controller owns the work lifetime. */
  wake(lane: OwnerWorkLane): void {
    if (this.claimAdmissionSuspended || this.laneBusy.has(lane)) return;
    let controller = this.controllers.get(lane);
    if (controller === undefined) {
      controller = new AbortController();
      this.controllers.set(lane, controller);
    }
    this.startTick(lane, controller);
  }

  /** Runs one foreground pass. Returns the number of claims attempted. */
  async runDueNow(options: RunDueNowOptions = {}): Promise<number> {
    if (this.claimAdmissionSuspended) return 0;
    const pass = this.runDueNowInternal(options);
    this.activeForegroundPasses.add(pass);
    try {
      return await pass;
    } finally {
      this.activeForegroundPasses.delete(pass);
    }
  }

  /**
   * Gives a bounded foreground operation priority over new MAINTENANCE
   * claims. Parallel/nested callers share one lease count; releasing the last
   * lease immediately wakes the live MAINTENANCE lane instead of waiting for
   * its next polling interval.
   */
  async withForegroundPriority<T>(operation: () => Promise<T>): Promise<T> {
    this.foregroundPriorityHolders += 1;
    try {
      return await operation();
    } finally {
      this.foregroundPriorityHolders -= 1;
      if (this.foregroundPriorityHolders === 0) {
        const controller = this.controllers.get('MAINTENANCE');
        if (controller !== undefined) this.startTick('MAINTENANCE', controller);
      }
    }
  }

  /**
   * Stops new durable-work claims and drains all claims that were already
   * admitted. Portable cuts use this before their short mutation-exclusive
   * section; the runner remains the sole scheduler and claim owner.
   */
  async withClaimsSuspended<T>(operation: () => Promise<T>): Promise<T> {
    if (this.claimAdmissionSuspended) {
      throw new Error('durable work claim admission is already suspended');
    }
    this.claimAdmissionSuspended = true;
    try {
      await Promise.all([...this.activeTicks, ...this.activeForegroundPasses]);
      return await operation();
    } finally {
      this.claimAdmissionSuspended = false;
      for (const [lane, controller] of this.controllers) {
        this.startTick(lane, controller);
      }
    }
  }

  private async runDueNowInternal(options: RunDueNowOptions): Promise<number> {
    let attempted = 0;
    const lanes = options.lanes ?? OWNER_WORK_LANES;
    for (const lane of lanes) {
      if (this.claimAdmissionSuspended) break;
      if (this.laneBusy.has(lane)) continue;
      this.laneBusy.add(lane);
      try {
        attempted += await this.runLanePass(lane, new AbortController().signal, options.inheritedExclusive);
      } finally {
        this.laneBusy.delete(lane);
      }
    }
    return attempted;
  }

  start(intervalMs: number, options: StartOwnerWorkOptions = {}): void {
    const lanes = options.lanes ?? OWNER_WORK_LANES;
    for (const lane of lanes) {
      if (this.timers.has(lane)) {
        continue;
      }
      const controller = this.controllers.get(lane) ?? new AbortController();
      this.controllers.set(lane, controller);
      const timer = setInterval(() => {
        // A callback can already be queued when stop() clears its interval.
        // Carry the controller that admitted this timer so a stale callback
        // cannot start a new, unabortable tick after shutdown begins.
        this.startTick(lane, controller);
      }, intervalMs);
      timer.unref();
      this.timers.set(lane, timer);
      if (options.initialPass !== false) {
        // Callers that have already published their live surface may request
        // immediate catch-up instead of paying one polling interval.
        this.startTick(lane, controller);
      }
    }
  }

  /**
   * Stops admission, aborts in-flight owner work, then waits for already
   * admitted ticks and foreground passes to finish. Callers must await this before closing SQLite:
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
    await Promise.all([...this.activeTicks, ...this.activeForegroundPasses]);
  }

  private startTick(lane: OwnerWorkLane, controller: AbortController): void {
    if (this.claimAdmissionSuspended || controller.signal.aborted || this.controllers.get(lane) !== controller) {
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
      while (!signal.aborted && !this.claimAdmissionSuspended) {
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
      this.reportFailure(lane, ownerWorkErrorCode(error));
    } finally {
      this.laneBusy.delete(lane);
    }
  }

  private async runLanePass(lane: OwnerWorkLane, signal: AbortSignal, inheritedExclusive?: ApplicationExclusiveAdmission): Promise<number> {
    if (this.claimAdmissionSuspended) return 0;
    if (lane === 'MAINTENANCE' && this.foregroundPriorityHolders > 0) return 0;
    const config = this.dependencies.lanes[lane];
    let attempted = 0;
    let structuralFailure: unknown = null;
    for (const participant of this.dependencies.registry.participantsForLane(lane)) {
      if (signal.aborted || this.claimAdmissionSuspended) {
        break;
      }
      try {
        const nowMs = Date.now();
        participant.recoverExpiredClaims(nowMs);
        if (lane === 'MAINTENANCE') {
          attempted += await this.runMaintenanceQuantum(participant, signal, config.claimLimit, inheritedExclusive);
        } else {
          const settleLocal = lane === 'MODEL' ? participant.prepareLocalPass?.() : undefined;
          const local = settleLocal === undefined ? null : await this.runLocalPass(participant, settleLocal, nowMs, signal, inheritedExclusive);
          attempted += local?.completed ?? 0;
          const claims = local === null ? this.claimDue(participant, nowMs, config.claimLimit) : local.claim === null ? [] : [local.claim];
          attempted += await this.executeClaims(participant, claims, signal, config.concurrency, inheritedExclusive);
        }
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

  private async runLocalPass(
    participant: OwnerWorkParticipant,
    settleLocal: SettleLocalOwnerWork,
    nowMs: number,
    signal: AbortSignal,
    inheritedExclusive: ApplicationExclusiveAdmission | undefined,
  ) {
    const leaseId = `durable-work:${participant.participantId}:local-pass`;
    await this.dependencies.admissionGate.enter(leaseId, 'MUTATION', signal, inheritedExclusive);
    try {
      if (this.claimAdmissionSuspended || signal.aborted) return { completed: 0, claim: null };
      const pass = settleLocal(nowMs);
      if (pass?.claim) this.validateClaim(participant, pass.claim);
      return pass;
    } finally {
      this.dependencies.admissionGate.leave(leaseId);
    }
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
    inheritedExclusive?: ApplicationExclusiveAdmission,
  ): Promise<number> {
    let attempted = 0;
    while (attempted < quantum && !signal.aborted && !this.claimAdmissionSuspended && this.foregroundPriorityHolders === 0) {
      const claims = this.claimDue(participant, Date.now(), 1);
      if (claims.length > 1) {
        throw new Error('MAINTENANCE_PARTICIPANT_PRECLAIMED_WORK');
      }
      if (claims.length === 0) break;
      // Claim and apply are separate owner transactions. Yield exactly at
      // their boundary so HTTP remains responsive without switching owners.
      await new Promise<void>((resolveYield) => setImmediate(resolveYield));
      attempted += await this.executeClaims(participant, claims, signal, 1, inheritedExclusive);
      if (!signal.aborted) {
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
    inheritedExclusive?: ApplicationExclusiveAdmission,
  ): Promise<number> {
    let attempted = 0;
    let index = 0;
    const workers = Array.from({ length: Math.min(concurrency, claims.length) }, async () => {
      let captureYieldAtMs = participant.lane === 'CAPTURE' ? performance.now() + CAPTURE_YIELD_INTERVAL_MS : 0;
      while (index < claims.length && !signal.aborted) {
        const claim = claims[index] as OwnerWorkClaim;
        index += 1;
        attempted += 1;
        const leaseId = `durable-work:${participant.participantId}:${claim.claimToken}`;
        let admitted = false;
        try {
          await this.dependencies.admissionGate.enter(leaseId, 'MUTATION', signal, inheritedExclusive);
          admitted = true;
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
            participant.failClaim(claim, { errorCode: ownerWorkErrorCode(error) });
          } catch (failureError) {
            this.reportFailure(participant.lane, ownerWorkErrorCode(failureError));
          }
        } finally {
          if (admitted) this.dependencies.admissionGate.leave(leaseId);
        }
        // CAPTURE owners can finish synchronously. Resolved promises alone
        // keep the whole batch in microtasks, starving HTTP and stop callbacks.
        // Yield only after the owner has settled and released its writer lease.
        if (participant.lane === 'CAPTURE' && index < claims.length && !signal.aborted && performance.now() >= captureYieldAtMs) {
          await new Promise<void>((resolveYield) => setImmediate(resolveYield));
          captureYieldAtMs = performance.now() + CAPTURE_YIELD_INTERVAL_MS;
        }
      }
    });
    await Promise.all(workers);
    return attempted;
  }

  private claimDue(participant: OwnerWorkParticipant, nowMs: number, limit: number): readonly OwnerWorkClaim[] {
    const claims = participant.claimDue(nowMs, limit);
    for (const claim of claims) this.validateClaim(participant, claim);
    return claims;
  }

  private validateClaim(participant: OwnerWorkParticipant, claim: OwnerWorkClaim): void {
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

  private reportFailure(lane: OwnerWorkLane, errorCode: string): void {
    try {
      this.dependencies.onUnexpectedFailure(lane, errorCode);
    } catch (error) {
      process.stderr.write(`[sapilume] owner work failure reporting failed (${ownerWorkErrorCode(error)})\n`);
    }
  }
}
