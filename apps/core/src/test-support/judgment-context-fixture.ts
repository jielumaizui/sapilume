import { randomUUID } from 'node:crypto';
import { expect, vi } from 'vitest';
import type { RunningCore } from '../composition/root.js';
import { exactDataUseScope } from '../modules/data-lifecycle/data-lifecycle-contract.js';
import { CODEX_AGENT_TYPE } from '../modules/user-control/agent-catalog.js';

export async function requestContextAfterExternalEvidence(core: RunningCore) {
  core.stack.p5Settings.configure({
    p5Enabled: true,
    judgmentStandardFormationEnabled: true,
    decisionSupportEnabled: true,
    expectedP5Revision: 1,
    expectedJudgmentStandardFormationRevision: 1,
    expectedDecisionSupportRevision: 0,
  });
  const connection = core.stack.userControl.getPrimaryAgentConnection(CODEX_AGENT_TYPE);
  if (connection === null) throw new Error('isolated Codex registration missing');
  const grant = core.stack.dataLifecycle.grantUse({
    useKind: 'CONTEXT_DELIVERY',
    userId: core.stack.userControl.getState().userId,
    scope: exactDataUseScope({ agent: connection.agentRegistrationId }),
  });
  await vi.waitFor(async () => {
    await core.stack.durableWorkRunner.runDueNow({ lanes: ['MAINTENANCE'] });
    expect(core.stack.cognitionLexicalIndex.projectionStatus().readiness).toBe('CURRENT');
  });
  const nativeTurnId = randomUUID();
  const result = await core.stack.agentRuntime.requestContextForRun(
    {
      turnId: nativeTurnId,
      nativeTurnId,
      agentRegistrationId: connection.agentRegistrationId,
      connectorInstallationId: 'p5-08-post-search',
      agentSessionGeneration: 1,
      nativeSessionId: randomUUID(),
      userId: core.stack.userControl.getState().userId,
      contextPermissionGeneration: grant.generation,
      deletionGenerationObserved: core.stack.dataLifecycle.ownerGenerations().deletionGeneration,
      taskText: 'Should I choose production dependency Alpha or production dependency Beta? Check maintenance history and exit cost.',
      currentCwd: null,
      signal: new AbortController().signal,
    },
    () => 'ALLOWED',
  );
  if ('transient' in result || result.delivery.outcome !== 'PREPARED') throw new Error(`later Context failed: ${JSON.stringify(result)}`);
  const pack = core.stack.db.get<{ pack_id: string }>('SELECT pack_id FROM ct_context_packs WHERE run_id = ?', result.record.runId);
  if (pack === undefined) throw new Error('later Context Pack missing');
  return core.stack.context.explain({ packId: pack.pack_id });
}
