import { createHash, randomUUID } from 'node:crypto';
import { canonicalJsonScj1 } from '../../support/canonical-json.js';
import type { OwnerWorkClaim } from '../../support/durable-work/owner-work-contract.js';
import { CAPABILITY_SELECTOR_VERSION } from '../evolution/capability-evaluation-protocol.js';
import { type CapabilityRevision, capabilityDigest, matchesJsonSchema } from '../evolution/capability-revision.js';
import type { SourceEvidence } from '../source-evidence/source-evidence.js';
import { readActionEvidence } from './action-evidence.js';
import { type ActionMethodPort, CAPABILITY_COMPUTATION_BUDGET } from './action-method-port.js';
import type { ActionWorkStore, FrozenActionExecution } from './action-persistence-port.js';
import { type ApplicabilityGuardVerdict, ApplicabilityGuardVerdictSchema, CAPABILITY_APPLICABILITY_GUARD_CONTRACT } from './applicability-guard-contract.js';
import { type ApplicabilityGuardKey, guardContextDigest } from './applicability-guard-receipt.js';
import { PURE_COMPUTATION_RUNTIME_VERSION, type PureComputationPort } from './pure-computation.js';

const digest = (value: string) => createHash('sha256').update(value).digest('hex');
function requireApplicable(result: ApplicabilityGuardVerdict): void {
  if (result.verdict === 'NOT_APPLICABLE') throw new Error('METHOD_NOT_APPLICABLE');
  if (result.verdict === 'UNKNOWN') throw new Error('METHOD_APPLICABILITY_UNKNOWN');
}

export function recoverActionClaims(store: ActionWorkStore, computation: PureComputationPort | undefined, nowMs: number): number {
  if (!store.hasExpiredClaims(nowMs)) return 0;
  let count = 0;
  const recover = () => {
    count = store.recoverExpired(nowMs);
  };
  if (computation === undefined) recover();
  else if (!computation.withIdleChildFence(recover)) throw new Error('CAPABILITY_CHILD_TERMINATION_UNCONFIRMED');
  return count;
}

/** Action's current step checks both actual invocation inputs before any BODY effect. All durable state remains in that step store. */
export async function checkMethodApplicability(input: {
  readonly execution: FrozenActionExecution;
  readonly rootRevision: CapabilityRevision;
  readonly revision: CapabilityRevision;
  readonly offset: number;
  readonly methodInput: string;
  readonly claim: OwnerWorkClaim;
  readonly signal: AbortSignal;
  readonly methods: ActionMethodPort;
  readonly store: ActionWorkStore;
  readonly computation: PureComputationPort;
  readonly sourceEvidence: SourceEvidence;
  readonly runtimeFingerprint: string;
  readonly current: () => void;
  readonly transact: <T>(operation: () => T) => T;
}): Promise<boolean> {
  const { execution, claim, store, computation, methods } = input;
  input.current();
  if (store.hasPendingGuard(execution.executionId) && !computation.withIdleChildFence(() => store.recoverGuardComputation(execution.executionId, Date.now())))
    return false;
  const stepAttempt = store.stepAttempt(claim);
  if (stepAttempt < 1 || stepAttempt > CAPABILITY_COMPUTATION_BUDGET.maxComputeAttempts) throw new Error('ACTION_COMPUTATION_ATTEMPTS_EXHAUSTED');
  const scopes = [
    { revision: input.rootRevision, offset: 0, inputJson: input.offset === 0 ? input.methodInput : methods.input(execution) },
    ...(input.offset === 0 ? [] : [{ revision: input.revision, offset: input.offset, inputJson: input.methodInput }]),
  ];
  for (const scope of scopes) {
    input.current();
    const value: unknown = JSON.parse(scope.inputJson);
    if (!matchesJsonSchema(value, scope.revision.specification.inputSchema)) throw new Error('ACTION_METHOD_INPUT_INVALID');
    const entry =
      scope.offset === 0 ? { digest: execution.inputCutDigest, refCount: execution.initialCut.refs.length } : store.guardEntryCut(execution, scope.offset);
    if (entry === null && execution.stepCursor !== scope.offset + 1) throw new Error('ACTION_GUARD_ENTRY_CUT_INVALID');
    const observations =
      scope.offset === 0 || entry === null || entry.digest === execution.currentCutDigest
        ? []
        : readActionEvidence(input.sourceEvidence, execution).slice(entry.refCount);
    const guard = scope.revision.specification.applicability.guard;
    const revisionDigest = capabilityDigest(scope.revision);
    const envelope = canonicalJsonScj1({
      input: value,
      observations,
      context: {
        contract: CAPABILITY_APPLICABILITY_GUARD_CONTRACT,
        revisionDigest,
        currentCutDigest: execution.currentCutDigest,
        invocationOffset: scope.offset,
        phase: entry === null || entry.digest === execution.currentCutDigest ? 'INITIAL' : 'CONTINUATION',
      },
    });
    const fields: ApplicabilityGuardKey = {
      executionId: execution.executionId,
      rootRevisionDigest: capabilityDigest(input.rootRevision),
      revisionDigest,
      guardDigest: guard.digest,
      inputCutDigest: execution.inputCutDigest,
      currentCutDigest: execution.currentCutDigest,
      selectorVersion: CAPABILITY_SELECTOR_VERSION,
      runtimeVersion: PURE_COMPUTATION_RUNTIME_VERSION,
      runtimeFingerprint: input.runtimeFingerprint,
      guardContractVersion: guard.contract,
      guardEnvelopeDigest: digest(envelope),
      actualMethodInputDigest: digest(scope.inputJson),
      invocationOffset: scope.offset,
    };
    const check = { ...fields, key: guardContextDigest(fields) };
    const state = store.guardState(execution.executionId, execution.stepCursor, stepAttempt, check);
    if (state.scope?.result != null) {
      requireApplicable(state.scope.result);
      continue;
    }
    if (store.computationElapsedMs(execution.executionId) >= CAPABILITY_COMPUTATION_BUDGET.maxComputeTotalMs)
      throw new Error('ACTION_COMPUTATION_BUDGET_EXHAUSTED');
    const reserved = input.transact(() => {
      input.current();
      return store.reserveComputation(claim, execution.stepCursor, stepAttempt, 5000, Date.now(), {
        phase: 'GUARD',
        check,
        expectedGeneration: state.generation,
        token: randomUUID(),
      });
    });
    if (reserved.status === 'ALREADY_RESERVED') return false;
    const reservation = reserved.reservation;
    if (reservation.phase !== 'GUARD') throw new Error('ACTION_GUARD_RESERVATION_INVALID');
    const result = await computation.execute({
      purpose: 'GUARD',
      executionId: execution.executionId,
      sourceUtf8: guard.sourceUtf8,
      inputJson: envelope,
      referenceTime: methods.referenceTime(execution),
      seed: Number.parseInt(check.guardEnvelopeDigest.slice(0, 8), 16),
      signal: input.signal,
      deadlineMs: Date.now() + reservation.reservedMs,
    });
    if (result.status === 'FAILED' && result.code === 'TERMINATION_UNCONFIRMED') throw new Error(result.code);
    const verdict = result.status === 'COMPLETED' ? ApplicabilityGuardVerdictSchema.parse(JSON.parse(result.outputJson)) : null;
    let invalidated: unknown;
    input.transact(() => {
      try {
        input.current();
      } catch (error) {
        invalidated = error;
      }
      store.settleComputation(claim, execution.stepCursor, stepAttempt, result.elapsedMs, {
        ...reservation,
        result: invalidated === undefined ? verdict : null,
        busy: result.status === 'FAILED' && result.code === 'RUNTIME_BUSY',
        nowMs: Date.now(),
      });
    });
    if (invalidated !== undefined) throw invalidated;
    if (store.computationElapsedMs(execution.executionId) >= CAPABILITY_COMPUTATION_BUDGET.maxComputeTotalMs)
      throw new Error('ACTION_COMPUTATION_BUDGET_EXHAUSTED');
    if (verdict !== null) {
      requireApplicable(verdict);
      continue;
    }
    if (result.status !== 'FAILED') throw new Error('ACTION_GUARD_OUTPUT_INVALID');
    const retry = store.guardState(execution.executionId, execution.stepCursor, stepAttempt, check).scope!;
    if (result.code === 'RUNTIME_BUSY' && (Date.now() < retry.busyStartedAt! || Date.now() - retry.busyStartedAt! >= 5000 || retry.busyCount >= 100))
      throw new Error('ACTION_GUARD_RUNTIME_BUSY_EXHAUSTED');
    if (retry.attempts < 2 && !['CANCELLED', 'PLATFORM_UNAVAILABLE', 'RESOURCE_LIMIT', 'RESOURCE_OBSERVATION_FAILED'].includes(result.code)) {
      input.transact(() => {
        input.current();
        store.deferGuard(claim, Date.now());
      });
      return false;
    }
    throw new Error(result.code);
  }
  input.transact(() => {
    input.current();
    store.markMethodBody(claim);
  });
  return true;
}
