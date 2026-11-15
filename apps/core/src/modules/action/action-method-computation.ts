import { createHash } from 'node:crypto';
import type { OwnerWorkClaim } from '../../support/durable-work/owner-work-contract.js';
import { type CapabilityRevision, type JsonSchemaSubset, matchesJsonSchema } from '../evolution/capability-revision.js';
import { type ActionMethodPort, CAPABILITY_COMPUTATION_BUDGET } from './action-method-port.js';
import type { ActionWorkStore, FrozenActionExecution } from './action-persistence-port.js';
import type { PureComputationPort, PureJsonExecutionResult } from './pure-computation.js';

/** The original business computation phase, sharing Action's physical budget and single runtime with the guard. */
export async function computeMethodBody(
  owner: { readonly store: ActionWorkStore; readonly methods: ActionMethodPort; readonly computation: PureComputationPort },
  claim: OwnerWorkClaim,
  nodeId: number,
  attemptNo: number,
  execution: FrozenActionExecution,
  revision: CapabilityRevision,
  programId: string,
  outputSchema: JsonSchemaSubset,
  inputJson: string,
  signal: AbortSignal,
  omitted = false,
): Promise<PureJsonExecutionResult> {
  const methods = owner.methods,
    computation = owner.computation;
  const program = revision.specification.programs.find((item) => item.programId === programId);
  if (program === undefined) throw new Error('ACTION_COMPUTATION_INPUT_UNAVAILABLE');
  let remaining = CAPABILITY_COMPUTATION_BUDGET.maxComputeTotalMs - owner.store.computationElapsedMs(execution.executionId);
  if (remaining < 1) throw new Error('ACTION_COMPUTATION_BUDGET_EXHAUSTED');
  if (!omitted) remaining = owner.store.reserveComputation(claim, nodeId, attemptNo, remaining, Date.now(), { phase: 'BODY' }).reservation.reservedMs;
  const result: PureJsonExecutionResult = omitted
    ? {
        status: 'COMPLETED',
        outputJson: inputJson,
        elapsedMs: 0,
        resources: { sampleIntervalMs: 100, peakRssBytes: 0, samples: 0, terminationLatencyMs: null },
      }
    : await computation.execute({
        purpose: 'COMPUTE',
        executionId: execution.executionId,
        sourceUtf8: program.sourceUtf8,
        inputJson,
        referenceTime: methods.referenceTime(execution),
        seed: Number.parseInt(createHash('sha256').update(inputJson).digest('hex').slice(0, 8), 16),
        signal,
        deadlineMs: Date.now() + remaining,
      });
  if (!omitted && (result.status === 'COMPLETED' || result.code !== 'TERMINATION_UNCONFIRMED'))
    owner.store.settleComputation(claim, nodeId, attemptNo, result.elapsedMs, { phase: 'BODY' });
  return result.status === 'COMPLETED' && !matchesJsonSchema(JSON.parse(result.outputJson) as unknown, outputSchema)
    ? { status: 'FAILED', code: 'INVALID_OUTPUT', elapsedMs: result.elapsedMs, resources: result.resources }
    : result;
}
