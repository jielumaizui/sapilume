import type { CapabilityDependencyRef, HistoricalCapabilityRevision } from '../evolution/capability-revision.js';
import { CAPABILITY_COMPUTATION_BUDGET } from './action-method-port.js';
import type { CommittedMethodStep, FrozenActionExecution } from './action-persistence-port.js';

export type MethodOutputProvenance =
  | { readonly kind: 'COMPUTED'; readonly computationStepRef: string; readonly unverifiedInferenceInput: boolean }
  | { readonly kind: 'HYPOTHESIS' | 'UNKNOWN'; readonly computationStepRef: null; readonly unverifiedInferenceInput: false };

type ProvenanceRevision = { readonly revision: HistoricalCapabilityRevision; readonly digest: string };

/** Interpret existing Action receipts; never execute a program or create a second provenance state. */
export function methodOutputProvenance(
  execution: FrozenActionExecution,
  rootRead: ProvenanceRevision,
  step: (nodeId: number) => CommittedMethodStep | null,
  dependency: (ref: CapabilityDependencyRef) => ProvenanceRevision | null,
): MethodOutputProvenance {
  // Each digest belongs to this exact read: verified by the historical owner or computed by the emit caller.
  const root = rootRead.revision;
  const unknown = { kind: 'UNKNOWN', computationStepRef: null, unverifiedInferenceInput: false } as const;
  if (
    execution.purpose !== 'TASK' ||
    execution.methodKind !== 'LEARNED' ||
    root.role !== 'TASK_METHOD' ||
    root.revisionId !== execution.capabilityRevisionId ||
    rootRead.digest !== execution.methodDigest
  )
    return unknown;
  const emit = root.specification.workflow.at(-1);
  if (emit?.kind !== 'emit_result') return unknown;
  let revision = root,
    nodeId = emit.input.nodeId,
    offset = 0;
  let parentInput: number | null = null;
  let computationStepRef: string | null = null;
  const visited = new Set<number>();
  // The persisted workflow address space is 12 root nodes plus 12 children of at most 12 nodes.
  for (let count = 0; count < 156; count += 1) {
    const node = revision.specification.workflow[nodeId - 1];
    const address = offset + nodeId;
    if (node?.nodeId !== nodeId || visited.has(address)) return unknown;
    visited.add(address);
    const receipt = step(address);
    if (
      receipt === null ||
      !Number.isSafeInteger(receipt.attemptNo) ||
      receipt.attemptNo < 1 ||
      receipt.attemptNo > CAPABILITY_COMPUTATION_BUDGET.maxComputeAttempts ||
      receipt.ref !== `${execution.executionId}:${address}:${receipt.attemptNo}` ||
      receipt.inputDigest === null ||
      !/^[a-f0-9]{64}$/u.test(receipt.inputDigest)
    )
      return unknown;
    if (node.kind === 'compute') {
      if (receipt.computeElapsedMs === null || !Number.isFinite(receipt.computeElapsedMs) || receipt.computeElapsedMs < 0 || receipt.inferenceCommitted)
        return unknown;
      computationStepRef ??= receipt.ref;
      nodeId = node.input.nodeId;
    } else if (node.kind === 'infer') {
      if (!receipt.inferenceCommitted || receipt.computeElapsedMs !== null) return unknown;
      return computationStepRef === null
        ? { kind: 'HYPOTHESIS', computationStepRef: null, unverifiedInferenceInput: false }
        : { kind: 'COMPUTED', computationStepRef, unverifiedInferenceInput: true };
    } else if (node.kind === 'invoke_capability') {
      if (offset !== 0) return unknown;
      const ref = revision.specification.dependencies?.find((item) => item.revisionId === node.dependencyRevisionId);
      const childRead = ref === undefined ? null : dependency(ref);
      const child = childRead?.revision ?? null;
      if (
        ref === undefined ||
        child === null ||
        child.role !== 'TASK_METHOD' ||
        child.revisionId === root.revisionId ||
        child.revisionId !== ref.revisionId ||
        child.capabilityId !== ref.capabilityId ||
        childRead?.digest !== ref.digest ||
        (child.specification.dependencies?.length ?? 0) !== 0
      )
        return unknown;
      parentInput = node.input.nodeId;
      offset = 12 + (node.nodeId - 1) * 12;
      revision = child;
      nodeId = child.specification.workflow.length;
    } else if (node.kind === 'emit_result') {
      if (offset === 0) return unknown;
      nodeId = node.input.nodeId;
    } else if (node.kind === 'read_evidence' && parentInput !== null) {
      nodeId = parentInput;
      parentInput = null;
      revision = root;
      offset = 0;
    } else if (node.kind === 'read_evidence' || node.kind === 'select_context' || node.kind === 'request_observation') {
      // Context and observation replace their input with newly read evidence; their input is not the output's data producer.
      return computationStepRef === null ? unknown : { kind: 'COMPUTED', computationStepRef, unverifiedInferenceInput: false };
    } else return unknown;
  }
  return unknown;
}
