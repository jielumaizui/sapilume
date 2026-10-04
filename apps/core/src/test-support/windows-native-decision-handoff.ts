import { randomUUID } from 'node:crypto';
import { defaultCredentialReader, readConnectorRuntimeDescriptor } from '@sapilume/agent-connector-bridge/core-client';
import { CONNECTOR_BOOTSTRAP_CREDENTIAL_SERVICE } from '@sapilume/contracts/agent-connector-contract';
import { expect } from 'vitest';
import { startCore as startCompiledCore } from '../../dist/composition/root.js';
import { ControlCenterRuntimeFiles } from '../composition/control-center-runtime.js';
import type { RunningCore, StartCoreOptions, startCore } from '../composition/root.js';
import { exactDataUseScope } from '../modules/data-lifecycle/data-lifecycle-contract.js';
import { WindowsPlatformAdapter } from '../platform/windows-platform.js';
import { freePort, requireAgentProvider } from './core-start-fixture.js';
import { ISOLATED_AGENT_PROBES } from './isolated-agent-probes.mjs';

export async function startWindowsNativeDecisionCore(input: {
  readonly dataDir: string;
  readonly uiDir: string;
  readonly agentType: string;
  readonly probes: Partial<StartCoreOptions>;
}): Promise<{ readonly core: RunningCore; readonly standardRevisionId: string }> {
  const start = startCompiledCore as unknown as typeof startCore;
  const platform = new WindowsPlatformAdapter();
  const running = await start({
    ...ISOLATED_AGENT_PROBES,
    ...input.probes,
    dataDir: input.dataDir,
    uiDir: input.uiDir,
    platform,
    port: await freePort(),
    autoOpen: false,
  });
  const core: RunningCore = {
    ...running,
    async close() {
      await running.close();
      const files = new ControlCenterRuntimeFiles(input.dataDir);
      for (const { service, account } of files.listCredentialAccounts()) {
        await platform.credentials.delete(service, account);
        files.forgetCredentialAccount(service, account);
        expect(await platform.credentials.read(service, account)).toBeNull();
      }
    },
  };
  try {
    core.stack.userControl.acknowledgeBookmark();
    core.stack.userControl.completeOnboarding('en');
    core.stack.p5Settings.configure({
      p5Enabled: true,
      judgmentStandardFormationEnabled: true,
      decisionSupportEnabled: true,
      expectedP5Revision: 0,
      expectedJudgmentStandardFormationRevision: 0,
      expectedDecisionSupportRevision: 0,
    });
    const standard = core.stack.judgmentStandards.create({
      commandId: randomUUID(),
      normativeText: 'I check maintenance history and exit cost when choosing a production dependency.',
      payload: {
        trigger: {
          decisionDomain: 'production dependency',
          situationSummary: 'Choose a production dependency',
          requiredCues: ['maintenance history', 'exit cost'],
          excludedCues: [],
        },
        judgmentMoves: [{ kind: 'CHECK', prompt: 'Check maintenance history', materiality: 'REQUIRED' }],
        evidenceRequirements: [
          {
            role: 'CHALLENGE',
            description: 'Look for an independent counterexample',
            acceptableSourceKindIds: ['FILE'],
            minIndependentGroups: 1,
            requiresObjectiveObservation: false,
          },
        ],
        applicability: {
          summary: 'production dependency',
          activities: ['choosing'],
          objects: ['dependency'],
          toolsTechnologies: [],
          environments: [],
          audiences: [],
        },
        recommendedObservation: null,
      },
      temporalValidity: { kind: 'STANDING' },
      materialApplicabilityCovered: true,
      expectedP5Revision: 1,
      expectedJudgmentStandardFormationRevision: 1,
      expectedRestoreEpoch: 0,
    }).standard;
    const connection = requireAgentProvider(core.stack.agentGateway.listAgents(), input.agentType);
    await core.stack.agentGateway.rebindAgent(connection.agentRegistrationId);
    core.stack.dataLifecycle.grantUse({
      useKind: 'CONTEXT_DELIVERY',
      userId: core.stack.userControl.getState().userId,
      scope: exactDataUseScope({ agent: connection.agentRegistrationId }),
    });
    const descriptor = readConnectorRuntimeDescriptor(input.dataDir);
    expect(await defaultCredentialReader()(CONNECTOR_BOOTSTRAP_CREDENTIAL_SERVICE, descriptor.bootstrapCredentialAccount)).not.toBeNull();
    return { core, standardRevisionId: standard.revisionId };
  } catch (error) {
    await core.close();
    throw error;
  }
}

export function nativeHandoffReceipt(core: RunningCore): { readonly pack_id: string; readonly exposure_id: string; readonly run_id: string } | undefined {
  return core.stack.db.get<{ pack_id: string; exposure_id: string; run_id: string }>(
    `SELECT p.pack_id, d.exposure_id, d.run_id FROM ct_context_packs p
     JOIN ar_context_delivery_results d ON d.run_id = p.run_id AND d.context_pack_identity = p.pack_identity
     WHERE d.handoff = 'REPORTED' AND d.outcome = 'PREPARED' LIMIT 1`,
  );
}

export function assertWindowsNativeDecisionHandoff(input: {
  readonly core: RunningCore;
  readonly standardRevisionId: string;
  readonly receipt: NonNullable<ReturnType<typeof nativeHandoffReceipt>>;
}): void {
  const support = input.core.stack.context.explain({ packId: input.receipt.pack_id })?.decisionSupport;
  expect(support?.block?.content).toContain('Sapilume decision support:');
  expect(support?.frame.standards.map((item) => item.revisionId)).toContain(input.standardRevisionId);
  expect(input.core.stack.agentRuntime.inspectRun(input.receipt.run_id)?.exposures[0]?.exposureId).toBe(input.receipt.exposure_id);
}
