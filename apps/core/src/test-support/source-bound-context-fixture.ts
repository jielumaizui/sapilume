import { deepStrictEqual, strictEqual } from 'node:assert';
import { createHash, randomUUID } from 'node:crypto';
import type { RunningCore } from '../composition/root.js';
import { exactDataUseScope } from '../modules/data-lifecycle/data-lifecycle-contract.js';
import { selectContextLines, type ContextSelectionLine } from '../modules/context/context-policy-selection.js';

type ContextFixtureCore = {
  readonly stack: {
    readonly db: Pick<RunningCore['stack']['db'], 'get'>;
    readonly dataLifecycle: Pick<RunningCore['stack']['dataLifecycle'], 'checkEligibility' | 'grantUse'>;
    readonly agentRuntime: Pick<RunningCore['stack']['agentRuntime'], 'ensureNativeRun' | 'linkSourceFact' | 'requestContextForRun'>;
    readonly sourceEvidence: {
      readonly connectorCapture: Pick<RunningCore['stack']['sourceEvidence']['connectorCapture'], 'accept' | 'capture' | 'claim' | 'complete'>;
    };
  };
};

export function droppedContextRevision(core: ContextFixtureCore, packId: string, baseline: 100 | 75, candidate: 75 | 50): string {
  const row = core.stack.db.get<{ metadata_json: string }>('SELECT metadata_json FROM ct_context_selection_frames WHERE pack_id = ?', packId);
  if (row === undefined) throw new Error('Context frame missing from real Pack');
  const frame = JSON.parse(row.metadata_json) as {
    candidates: (ContextSelectionLine & { selected: boolean })[];
    maxItems: number;
    outputBudgetChars: number;
  };
  const first = selectContextLines({
    candidates: frame.candidates,
    maxItems: frame.maxItems,
    maxChars: frame.outputBudgetChars,
    optionalBudgetPercent: baseline,
  });
  const next = selectContextLines({
    candidates: frame.candidates,
    maxItems: frame.maxItems,
    maxChars: frame.outputBudgetChars,
    optionalBudgetPercent: candidate,
  });
  deepStrictEqual(
    frame.candidates.filter((item) => item.selected).map((item) => item.revisionId),
    first.selectedRevisionIds,
  );
  const dropped = first.selectedRevisionIds.find((revisionId) => !next.selectedRevisionIds.includes(revisionId));
  if (dropped === undefined) throw new Error('synthetic corpus did not produce an adjacent-budget contrast');
  return dropped;
}

export async function requestSourceBoundContext(
  core: ContextFixtureCore,
  input: Parameters<RunningCore['stack']['agentRuntime']['requestContextForRun']>[0],
  allowDelivery: Parameters<RunningCore['stack']['agentRuntime']['requestContextForRun']>[1],
) {
  const scope = exactDataUseScope({ agent: input.agentRegistrationId });
  const access = core.stack.dataLifecycle.checkEligibility({ useKind: 'NEW_CONVERSATION_CAPTURE', userId: input.userId, scope });
  const grant = access.matchedGrants[0] ?? core.stack.dataLifecycle.grantUse({ useKind: 'NEW_CONVERSATION_CAPTURE', userId: input.userId, scope });
  core.stack.agentRuntime.ensureNativeRun(input);
  const event = {
    agentRegistrationId: input.agentRegistrationId,
    connectorInstallationId: input.connectorInstallationId,
    nativeSessionId: input.nativeSessionId,
    nativeTurnId: input.nativeTurnId,
    eventKind: 'USER_PROMPT_SUBMITTED' as const,
    permissionGeneration: grant.generation,
    deletionGenerationObserved: input.deletionGenerationObserved,
    payloadSha256: `sha256:${createHash('sha256').update(input.taskText).digest('hex')}`,
    payload: input.taskText,
    cwdHint: '/synthetic/p4-context',
    occurredAtMs: Date.now(),
    capturedAtMs: Date.now(),
  };
  const accepted = core.stack.sourceEvidence.connectorCapture.accept(
    {
      ...event,
      userId: input.userId,
      agentSessionGeneration: input.agentSessionGeneration,
      origin: 'LIVE',
      bridgeRequestId: randomUUID(),
      stopCycle: null,
      stopHookActive: null,
    },
    { maxPendingEvents: 20, maxPendingPayloadBytes: 10_000 },
  );
  const source = core.stack.sourceEvidence.connectorCapture.capture({
    ...event,
    connectorTurnId: accepted.connectorTurnId,
    userId: input.userId,
    receivedAtMs: Date.now(),
  });
  strictEqual(
    core.stack.agentRuntime.linkSourceFact({
      kind: 'SOURCE_TURN',
      agentRegistrationId: input.agentRegistrationId,
      connectorInstallationId: input.connectorInstallationId,
      nativeSessionId: input.nativeSessionId,
      nativeTurnId: input.nativeTurnId,
      sourceId: source.sourceId,
      sourceRevisionId: source.sourceRevisionId,
      evidenceSpanId: source.evidenceSpanId,
    }),
    true,
  );
  if (accepted.inboxId === null) throw new Error('native Source inbox receipt missing');
  const claim = core.stack.sourceEvidence.connectorCapture.claim(accepted.inboxId, 30_000);
  if (claim === null) throw new Error('native Source inbox not claimable');
  core.stack.sourceEvidence.connectorCapture.complete(accepted.inboxId, claim.claimToken, source.sourceRevisionId);
  return core.stack.agentRuntime.requestContextForRun({ ...input, currentCwd: event.cwdHint }, allowDelivery);
}
