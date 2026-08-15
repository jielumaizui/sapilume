import { CognitionStateCorrupt } from './cognition-contract.js';
import type { CognitionDependencies } from './cognition-dependencies.js';
import type { DistillationStateRecord } from './cognition-persistence-contract.js';

/** Read-only progress helpers; durable coverage facts remain repository-owned. */
export function streamHasRevisionAfter(
  dependencies: CognitionDependencies,
  state: DistillationStateRecord,
  afterAcceptanceSeq: number,
): boolean {
  if (
    state.agentRegistrationId === null ||
    state.connectorInstallationId === null ||
    state.nativeSessionId === null
  ) throw new CognitionStateCorrupt();
  const window = dependencies.sourceEvidence.readConversationStreamWindow({
    agentRegistrationId: state.agentRegistrationId,
    connectorInstallationId: state.connectorInstallationId,
    nativeSessionId: state.nativeSessionId,
    afterAcceptanceSeq,
    limit: 1,
  });
  return window.latestRevision !== null &&
    window.latestRevision.acceptanceSeq > afterAcceptanceSeq;
}

/** Clear a remembered prompt tail only after contiguous coverage reaches it. */
export function clearedOpenTail(
  dependencies: CognitionDependencies,
  state: DistillationStateRecord,
  coveredThroughSeq: number,
): string | null | undefined {
  if (state.openTailRevisionId === null) return undefined;
  const context = dependencies.sourceEvidence.distillationSubjectForRevision(
    state.openTailRevisionId,
  );
  return context !== null && context.acceptanceSeq <= coveredThroughSeq ? null : undefined;
}
