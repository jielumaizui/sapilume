import { createHash } from 'node:crypto';
import type { SourceEvidence } from '../source-evidence/source-evidence.js';
import type { AgentConnectorRunCapabilityRequest, AgentConnectorCapabilityRequest } from '@sapilume/contracts/agent-connector-contract';
import type {
  NativeCapabilityIdentity,
  NativeCapabilityRequest,
  AgentCapabilityRequestStore,
  NativeCapabilityAdmissionPort,
} from './agent-capability-request.js';
import type { OwnerWorkClaim, OwnerWorkParticipant } from '../../support/durable-work/owner-work-contract.js';
import { canonicalJsonScj1 } from '../../support/canonical-json.js';

/** Finite request admission, woken by committed Source facts and restored from its pending index. */
export class AgentCapabilityRequests implements OwnerWorkParticipant {
  readonly participantId = 'AGENT_CAPABILITY_REQUESTS';
  readonly lane = 'MAINTENANCE' as const;
  constructor(
    private readonly deps: {
      store: AgentCapabilityRequestStore;
      commands: NativeCapabilityAdmissionPort;
      sourceEvidence: SourceEvidence;
      transact: <T>(operation: () => T) => T;
      current: (identity: NativeCapabilityIdentity, acceptedStep?: boolean) => string | null;
    },
  ) {
    deps.store.recover(Number.MAX_SAFE_INTEGER);
    deps.store.wake();
  }
  run(identity: NativeCapabilityIdentity, input: AgentConnectorRunCapabilityRequest): NativeCapabilityRequest {
    const digest = createHash('sha256').update(canonicalJsonScj1(input)).digest('hex');
    return this.deps.transact(() => {
      const existing = this.deps.store.find(identity.callerKey, input.requestId);
      if (existing !== null) {
        if (existing.payloadDigest !== digest) throw new Error('CAPABILITY_REQUEST_CONFLICT');
        return existing;
      }
      const request = this.deps.store.insert(identity, input, digest, Date.now());
      this.accept(request);
      return this.deps.store.find(identity.callerKey, input.requestId)!;
    });
  }
  find(caller: string, requestId: string): NativeCapabilityRequest | null {
    return this.deps.store.find(caller, requestId);
  }
  observe<T>(
    identity: NativeCapabilityIdentity,
    input: Extract<AgentConnectorCapabilityRequest, { tool: 'OBSERVATION' }>,
    operation: (replayed: boolean) => T,
  ): T {
    return this.deps.transact(() => {
      const digest = createHash('sha256').update(canonicalJsonScj1(input)).digest('hex');
      const previous = this.find(identity.callerKey, input.requestId);
      if (previous !== null) {
        if (previous.payloadDigest !== digest || previous.executionId !== input.executionId) throw new Error('CAPABILITY_REQUEST_CONFLICT');
      } else {
        const request = this.deps.store.insert(identity, input, digest, Date.now());
        this.deps.store.bind(request, input.executionId);
      }
      return operation(previous !== null);
    });
  }
  cancel(caller: string, requestId: string, expectedRevision: number): NativeCapabilityRequest | null {
    return this.deps.transact(() => {
      const request = this.find(caller, requestId);
      if (request === null) return null;
      if (request.state === 'WAITING_SOURCE') {
        if (request.revision !== expectedRevision) throw new Error('CAPABILITY_REQUEST_REVISION_CONFLICT');
        this.deps.store.invalidate(request, 'USER_CANCELLED');
      }
      return this.find(caller, requestId);
    });
  }
  executionCurrent(caller: string, requestId: string, acceptedStep: boolean, executionId?: string): boolean {
    const request = this.find(caller, requestId);
    return (
      request?.state === 'ACCEPTED' &&
      (executionId === undefined || executionId === request.executionId) &&
      this.deps.current(request.identity, acceptedStep) === null
    );
  }
  wake(): void {
    this.deps.store.wake();
  }
  private accept(request: NativeCapabilityRequest): void {
    const invalid = Date.now() >= request.expiresAtMs ? 'REQUEST_EXPIRED' : this.deps.current(request.identity);
    if (invalid === 'CAPABILITY_NATIVE_REOBSERVATION_REQUIRED') return;
    if (invalid !== null) {
      this.deps.store.invalidate(request, invalid);
      return;
    }
    const { identity, request: input } = request;
    if (input.tool !== 'RUN') throw new Error('CAPABILITY_REQUEST_RECORD_INVALID');
    let problemId: string;
    if (input.problem.kind === 'REFERENCE') problemId = input.problem.problemId;
    else {
      const spans = this.deps.sourceEvidence.connectorCapture.nativeTurnEvidence({ ...identity, eventKind: 'USER_PROMPT_SUBMITTED' });
      const turn = this.deps.sourceEvidence.connectorCapture.findEvent({ ...identity, eventKind: 'USER_PROMPT_SUBMITTED' });
      const user = spans.filter((span) => span.role === 'USER' && span.eligibleForCognition && `sha256:${span.quoteSha256}` === turn?.payloadSha256);
      if (user.length === 0) return;
      if (user.length !== 1 || user[0]!.quote.length > 4000) throw new Error('CAPABILITY_NATIVE_GOAL_LIMIT');
      const goal = user[0]!;
      problemId = this.deps.commands.createProblem(
        identity.callerKey,
        {
          requestId: input.requestId,
          question: goal.quote,
          sourceRefs: input.inputRefs,
        },
        { sourceId: goal.sourceId, sourceRevisionId: goal.sourceRevisionId, evidenceSpanId: goal.evidenceSpanId },
      ).problemId;
    }
    const execution = this.deps.commands.acceptTask(
      identity.callerKey,
      { requestId: input.requestId, problemId, inputRefs: input.inputRefs, method: input.method },
      { runId: identity.runId, requestId: input.requestId },
    );
    this.deps.store.bind(request, execution.executionId);
  }
  recoverExpiredClaims(nowMs: number): number {
    return this.deps.store.recover(nowMs);
  }
  claimDue(nowMs: number, limit: number): readonly OwnerWorkClaim[] {
    return this.deps.store.claim(nowMs, limit);
  }
  renewClaim(claim: OwnerWorkClaim, untilMs: number): boolean {
    return this.deps.store.renew(claim, untilMs);
  }
  async executeClaim(claim: OwnerWorkClaim, signal: AbortSignal): Promise<void> {
    this.deps.transact(() => {
      const request = this.deps.store.claimed(claim);
      if (request === null) return;
      if (signal.aborted) {
        this.deps.store.defer(claim, Date.now());
        return;
      }
      this.accept(request);
      this.deps.store.defer(claim, request.expiresAtMs);
    });
  }
  failClaim(claim: OwnerWorkClaim, failure: { errorCode: string }): void {
    this.deps.transact(() => {
      const request = this.deps.store.claimed(claim);
      if (request !== null) this.deps.store.invalidate(request, failure.errorCode);
    });
  }
}
