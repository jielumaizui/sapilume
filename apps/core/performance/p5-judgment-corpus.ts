import { createHash, randomUUID } from 'node:crypto';
import type { RunningCore } from '../src/composition/root.js';
import { SqliteCognitionEvidenceGapStore } from '../src/adapters/sqlite/cognition-evidence-gap-store.js';
import type { JudgmentStandardPayloadV1 } from '../src/modules/cognition/judgment-standard-contract.js';
import { CODEX_AGENT_TYPE } from '../src/modules/user-control/agent-catalog.js';

function standardPayload(index: number): JudgmentStandardPayloadV1 {
  const role = (['SUPPORT', 'CHALLENGE', 'MISSING_CONDITION'] as const)[index % 3]!;
  return {
    trigger: {
      decisionDomain: 'production dependency selection',
      situationSummary: `Choose production dependency ${index}`,
      requiredCues: ['maintenance history', 'exit cost'],
      excludedCues: ['popularity alone'],
    },
    judgmentMoves: [{ kind: 'CHECK', prompt: 'Check maintenance and exit cost', materiality: 'REQUIRED' }],
    evidenceRequirements: [
      {
        role,
        description: role === 'CHALLENGE' ? 'Check contradictory maintenance records' : 'Use primary maintenance records',
        acceptableSourceKindIds: ['WEB'],
        minIndependentGroups: 1,
        requiresObjectiveObservation: false,
      },
    ],
    applicability: {
      summary: 'Production dependency choices',
      activities: ['software design'],
      objects: ['dependencies'],
      toolsTechnologies: [],
      environments: ['production'],
      audiences: [],
    },
    recommendedObservation: 'Review the latest two release cycles',
  };
}

export function createJudgmentStandardCorpus(core: RunningCore, count: number, historicalRevisions: number, includeFeedback = true) {
  const gaps = new SqliteCognitionEvidenceGapStore(core.stack.db);
  const revisions: string[] = [];
  const cognitions: string[] = [];
  const normativeTexts: string[] = [];
  const expiredAtMs = Date.now() - 86_400_000;
  for (let index = 0; index < count; index += 1) {
    const trial = index % 5 === 0;
    const expired = index % 5 === 1;
    const wording = trial ? 'For now, I' : 'I';
    const common = {
      payload: standardPayload(index),
      temporalValidity: expired ? { kind: 'EXPIRES_AT' as const, expiresAtMs: expiredAtMs } : { kind: 'STANDING' as const },
      materialApplicabilityCovered: true,
      expectedP5Revision: 1,
      expectedJudgmentStandardFormationRevision: 1,
      expectedRestoreEpoch: 0,
    };
    let standard = core.stack.judgmentStandards.create({
      ...common,
      commandId: randomUUID(),
      normativeText: `${wording} check maintenance history and exit cost before choosing production dependency ${index}.`,
    }).standard;
    for (let revision = 1; revision <= historicalRevisions; revision += 1) {
      standard = core.stack.judgmentStandards.correct({
        ...common,
        commandId: randomUUID(),
        cognitionId: standard.cognitionId,
        expectedRevisionId: standard.revisionId,
        relation: 'REFINES',
        normativeText: `${wording} check maintenance history and exit cost before choosing production dependency ${index}, revision ${revision}.`,
      }).standard;
    }
    revisions.push(standard.revisionId);
    cognitions.push(standard.cognitionId);
    normativeTexts.push(standard.normativeText);
    const gap = standard.gaps[0];
    if (gap === undefined) throw new Error(`P5 standard ${index} has no current requirement gap`);
    const state = (['OPEN', 'PARTIALLY_ADDRESSED', 'ADDRESSED', 'CLOSED_UNRESOLVED', 'INVALIDATED'] as const)[Math.floor(index / 5) % 5]!;
    if (state !== 'OPEN') {
      gaps.transition({
        gapId: gap.gapId,
        expectedGeneration: gap.generation,
        state,
        sourceCutDigest: createHash('sha256').update(`${gap.sourceCutDigest}:${index}:${state}`).digest('hex'),
        updatedAtMs: Date.now(),
      });
    }
  }
  if (!includeFeedback) return { revisions, cognitions };
  const connection = core.stack.userControl.getPrimaryAgentConnection(CODEX_AGENT_TYPE);
  if (connection === null) throw new Error('P5 corpus requires the isolated Codex registration');
  const run = core.stack.agentRuntime.ensureNativeRun({
    turnId: 'p5-judgment-corpus-feedback',
    agentRegistrationId: connection.agentRegistrationId,
    connectorInstallationId: 'p5-judgment-corpus',
    agentSessionGeneration: 1,
    nativeSessionId: 'p5-judgment-corpus',
    nativeTurnId: 'p5-judgment-corpus-feedback',
  }).record;
  for (let index = 0; index < Math.min(500, count); index += 1) {
    const counterexample = index < Math.min(200, count);
    const result = core.stack.runFeedback.record({
      userId: core.stack.userControl.getState().userId,
      runId: run.runId,
      exposureId: null,
      commandId: randomUUID(),
      text: `“${normativeTexts[index]}”${counterexample ? '这里有反例' : '这条规则有用'}`,
    });
    if (result.judgmentAttribution?.kind !== (counterexample ? 'PROVIDES_COUNTEREXAMPLE' : 'AFFIRMS_STANDARD')) {
      throw new Error(`P5 canonical corpus signal ${index} was not attributed`);
    }
  }
  for (let index = 0; index < Math.min(500, count); index += 1) {
    const turnId = `p5-judgment-corpus-outcome-${index}`;
    const outcomeRun = core.stack.agentRuntime.ensureNativeRun({
      turnId,
      agentRegistrationId: connection.agentRegistrationId,
      connectorInstallationId: 'p5-judgment-corpus',
      agentSessionGeneration: 1,
      nativeSessionId: turnId,
      nativeTurnId: turnId,
    }).record;
    const saved = core.stack.runFeedback.record({
      userId: core.stack.userControl.getState().userId,
      runId: outcomeRun.runId,
      commandId: randomUUID(),
      expectedFeedbackRevision: 0,
      feedback: {
        kind: 'TaskOutcomeFeedbackV1',
        feedbackId: randomUUID(),
        runIds: [outcomeRun.runId],
        primaryExposureId: null,
        contextHelpfulness: null,
        taskOutcome: index % 2 === 0 ? 'ACHIEVED' : 'PARTIAL',
        reasonCodes: [],
        itemJudgments: [],
        note: `Synthetic task ${index} ${index % 2 === 0 ? 'completed' : 'partially completed'}.`,
        reportedBy: 'USER',
      },
    });
    if (index % 2 === 0) {
      const ended = core.stack.agentRuntime.controls.end({
        runId: outcomeRun.runId,
        commandId: randomUUID(),
        expectedRevision: saved.runRevision,
        endedAtMs: Date.now(),
      });
      if (typeof ended === 'string' || ended.record.state !== 'ENDED') throw new Error(`P5 canonical corpus Run ${index} did not close`);
    }
  }
  return { revisions, cognitions };
}
