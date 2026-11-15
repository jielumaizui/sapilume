import { randomUUID } from 'node:crypto';
import { afterEach, expect, it, vi } from 'vitest';
import type { RunningCore } from './root.js';
import { exactDataUseScope } from '../modules/data-lifecycle/data-lifecycle-contract.js';
import type { ContextSelectionPolicy } from '../modules/context/context-contract.js';
import { BASELINE_BEHAVIOR_BUNDLE, BehaviorPolicyBundleSchema, behaviorPolicyDigest, changesOnlyTarget } from '../modules/evolution/behavior-policy.js';
import { cleanupRemoteContextCores, recordNativeContextUnit, startRemoteContextCore } from '../test-support/evolution-context-remote-fixture.js';

afterEach(cleanupRemoteContextCores);

interface Evaluation {
  readonly evaluation_id: string;
  readonly candidate_id: string | null;
  readonly state: string;
  readonly revision: number;
  readonly validity_generation: number;
  readonly bundle_json: string | null;
  readonly payload_digest: string | null;
  readonly result_json: string | null;
}
function evaluation(core: RunningCore, id: string): Evaluation {
  const row = core.stack.db.get<Evaluation>(
    `SELECT evaluation.*, candidate.bundle_json, candidate.payload_digest FROM ev_evaluations AS evaluation
     LEFT JOIN ev_candidates AS candidate ON candidate.candidate_id = evaluation.candidate_id WHERE evaluation.evaluation_id = ?`,
    id,
  );
  if (row === undefined) throw new Error('evaluation missing');
  return row;
}
function freeze(core: RunningCore) {
  const overview = core.stack.evolution.overview();
  return core.stack.evolution.createContextEvaluation({
    commandId: randomUUID(),
    intent: 'NEW_CANDIDATE',
    component: 'CONTEXT_SELECTION_V1',
    inputScope: { kind: 'DISCOVERED' },
    expectedCommandGeneration: overview.commandGeneration,
    expectedBaselineRevision: overview.policy!.revision,
  });
}
function activate(core: RunningCore, id: string) {
  return core.stack.evolution.activateContext({
    commandId: randomUUID(),
    evaluationId: id,
    expectedProgrammeRevision: core.stack.evolution.summary().revision,
    expectedEvaluationRevision: evaluation(core, id).revision,
    expectedPolicyRevision: core.stack.evolution.overview().policy!.revision,
  });
}
async function qualifyFromVisibleContent(core: RunningCore, id: string, userId: string) {
  for (let pass = 0; pass < 120; pass += 1) {
    const state = evaluation(core, id).state;
    if (state === 'AWAITING_JUDGMENT') break;
    expect(['QUEUED', 'RUNNING', 'BUILDING']).toContain(state);
    expect(await core.stack.durableWorkRunner.runDueNow({ lanes: ['MODEL'] })).toBeGreaterThan(0);
  }
  expect(evaluation(core, id).state).toBe('AWAITING_JUDGMENT');
  const units = core.stack.db.all<{ unit_id: string; ordinal: number; refs_json: string }>(
    'SELECT unit_id, ordinal, refs_json FROM ev_evaluation_units WHERE evaluation_id = ? ORDER BY ordinal',
    id,
  );
  expect(units).toHaveLength(12);
  const choices: string[] = [];
  for (const unit of units) {
    const refs = JSON.parse(unit.refs_json) as { feedbackRefs?: Array<{ sourceRef: string }> };
    const neededIds = (refs.feedbackRefs ?? []).flatMap(
      (ref) =>
        core.stack.sourceEvidence
          .readEvolutionFeedback(ref.sourceRef)
          ?.itemJudgments.filter((judgment) => judgment.judgment === 'NEEDED_NOT_PROVIDED')
          .map((judgment) => judgment.cognitiveRevisionId) ?? [],
    );
    const statements = [...new Set(neededIds)].map(
      (revisionId) => core.stack.db.get<{ statement: string }>('SELECT statement FROM cg_revisions WHERE cognitive_revision_id = ?', revisionId)!.statement,
    );
    const visible = core.stack.evolution.evaluationDetail(id, unit.ordinal - 1, 1)!.units[0]!;
    expect(visible.candidateSide).toBeNull();
    const left = statements.filter((text) => visible.leftContent?.includes(text)).length;
    const right = statements.filter((text) => visible.rightContent?.includes(text)).length;
    const choice = left > right ? 'A' : right > left ? 'B' : 'TIE';
    choices.push(choice);
    const current = evaluation(core, id);
    core.stack.evolution.recordPairedJudgment({
      userId,
      commandId: randomUUID(),
      expectedEvaluationRevision: current.revision,
      expectedJudgmentRevision: 0,
      judgment: {
        kind: 'PairedComparisonJudgmentV1',
        judgmentId: randomUUID(),
        evaluationId: id,
        unitId: unit.unit_id,
        validityGeneration: current.validity_generation,
        choice,
        note: 'Synthetic USER prefers visible content retaining explicitly needed statements; otherwise tie. No candidate identity used.',
        reportedBy: 'USER',
      },
    });
  }
  return choices;
}
async function scenario(initialNeeded: boolean) {
  let failEmbedding = false;
  const fixture = await startRemoteContextCore(false, 'IMMUTABLE_REVISION', false, {
    embedding: (text) => {
      if (failEmbedding) return null;
      return text.includes('policy delta uses')
        ? [0, 1]
        : text.includes('policy bravo uses')
          ? [0.9, 0.1]
          : text.includes('policy cider uses')
            ? [0.8, 0.2]
            : [1, 0];
    },
    sourceText: (name, text) => {
      if (name === 'bravo') return `${text} Synthetic deployment policy. Synthetic deployment policy. Synthetic deployment policy.`;
      if (name === 'cider') return `${text} Synthetic deployment policy.`;
      if (name === 'delta') return `${text} Extra unrelated details describe the quiet orchard beside a distant river and an old bridge.`;
      return text;
    },
  });
  const { core, userId, connection, captureGrant, contextGrant, taskText } = fixture;
  failEmbedding = !initialNeeded;
  core.stack.contextConfiguration.configure('context.max_items', 1, 0);
  const record = (index: number, cohort: string, mode: 'TOO_LONG' | 'NEEDED_NOT_PROVIDED' | 'VECTOR_FAILURE') =>
    recordNativeContextUnit(
      {
        core,
        userId,
        agentRegistrationId: connection.agentRegistrationId,
        captureGeneration: captureGrant.generation,
        contextGeneration: contextGrant.generation,
        taskText,
      },
      index,
      cohort,
      true,
      mode,
    );
  for (let index = 0; index < 12; index += 1) await record(index, 'initial', initialNeeded ? 'NEEDED_NOT_PROVIDED' : 'TOO_LONG');
  failEmbedding = false;
  core.stack.evolution.configure({ commandId: randomUUID(), expectedRevision: 0, mode: 'BOUNDED_AUTO', remoteAttemptBudget: 20 });
  const programmeId = core.stack.evolution.summary().programmeId!;
  core.stack.dataLifecycle.grantUse({
    useKind: 'EVOLUTION_ANALYSIS',
    userId,
    scope: exactDataUseScope({ operation: programmeId, agent: connection.agentRegistrationId }),
  });
  return {
    ...fixture,
    record,
    setFailure: (failed: boolean) => {
      failEmbedding = failed;
    },
  };
}

it.each([false, true])(
  'preserves the original real Context lifecycle and single-leaf producer boundary: needed=%s',
  async (initialNeeded) => {
    const fixture = await scenario(initialNeeded);
    const { core, userId } = fixture;
    const first = freeze(core);
    const firstRow = evaluation(core, first.evaluationId);
    const firstBundle = BehaviorPolicyBundleSchema.parse(JSON.parse(firstRow.bundle_json!));
    expect(firstBundle.context).toMatchObject(
      initialNeeded ? { route: 'CURRENT', weightMode: 'VECTOR_HEAVY' } : { route: 'LEXICAL_ONLY', weightMode: 'EQUAL' },
    );
    expect(changesOnlyTarget(BASELINE_BEHAVIOR_BUNDLE, firstBundle, 'CONTEXT_SELECTION_V1')).toBe(true);
    const choices = await qualifyFromVisibleContent(core, first.evaluationId, userId);
    if (!initialNeeded) {
      expect(choices.every((choice) => choice === 'TIE')).toBe(true);
      expect(evaluation(core, first.evaluationId).state).toBe('FAIL');
      expect(() => activate(core, first.evaluationId)).toThrowError(expect.objectContaining({ code: 'EVOLUTION_COMMAND_CONFLICT' }));
      expect(core.stack.evolution.overview().policy!.revision).toBe(0);
    } else {
      expect(choices.filter((choice) => choice !== 'TIE').length).toBeGreaterThanOrEqual(4);
      expect(evaluation(core, first.evaluationId).state).toBe('PASS');
      // A historical illegal bundle fixture retains the genuinely computed PASS grade.
      const illegal = { ...firstBundle, context: { ...firstBundle.context, route: 'LEXICAL_ONLY' as const } };
      core.stack.db.run(
        'UPDATE ev_candidates SET bundle_json = ?, payload_digest = ? WHERE candidate_id = ?',
        JSON.stringify(illegal),
        behaviorPolicyDigest(illegal),
        firstRow.candidate_id,
      );
      expect(() => activate(core, first.evaluationId)).toThrowError(expect.objectContaining({ code: 'EVOLUTION_COMMAND_CONFLICT' }));
      expect(evaluation(core, first.evaluationId).state).toBe('PASS');
      expect(core.stack.evolution.overview().policy!.revision).toBe(0);
      core.stack.db.run(
        'UPDATE ev_candidates SET bundle_json = ?, payload_digest = ? WHERE candidate_id = ?',
        firstRow.bundle_json,
        firstRow.payload_digest,
        firstRow.candidate_id,
      );
      expect(() =>
        core.stack.evolution.activateContext({
          commandId: randomUUID(),
          evaluationId: first.evaluationId,
          expectedProgrammeRevision: core.stack.evolution.summary().revision,
          expectedEvaluationRevision: evaluation(core, first.evaluationId).revision,
          expectedPolicyRevision: 1,
        }),
      ).toThrowError(expect.objectContaining({ code: 'EVOLUTION_COMMAND_CONFLICT' }));
      expect(activate(core, first.evaluationId).policyRevision).toBe(1);
      vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 86_400_000);
      fixture.setFailure(true);
      for (let index = 0; index < 12; index += 1) await fixture.record(index, 'failure-after-heavy', 'VECTOR_FAILURE');
      fixture.setFailure(false);
      const next = freeze(core);
      const nextBundle = BehaviorPolicyBundleSchema.parse(JSON.parse(evaluation(core, next.evaluationId).bundle_json!));
      expect(nextBundle.context).toEqual({ ...firstBundle.context, route: 'LEXICAL_ONLY' });
      expect(changesOnlyTarget(firstBundle, nextBundle, 'CONTEXT_SELECTION_V1')).toBe(true);
      expect(await qualifyFromVisibleContent(core, next.evaluationId, userId)).toEqual(Array.from({ length: 12 }, () => 'TIE'));
      expect(evaluation(core, next.evaluationId).state).toBe('FAIL');
      expect(() => activate(core, next.evaluationId)).toThrowError(expect.objectContaining({ code: 'EVOLUTION_COMMAND_CONFLICT' }));
      expect(core.stack.evolution.overview().policy!.revision).toBe(1);
      const persisted = evaluation(core, next.evaluationId);
      const restarted = await fixture.restart();
      expect(evaluation(restarted, next.evaluationId)).toEqual(persisted);
      expect(restarted.stack.evolution.overview().policy!.revision).toBe(1);
      expect(restarted.stack.db.all('PRAGMA foreign_key_check')).toEqual([]);
      return;
    }
    expect(core.stack.db.all('PRAGMA foreign_key_check')).toEqual([]);
  },
  60_000,
);

it.each(['unchanged', 'two-leaves'] as const)(
  'does not persist a candidate or work for %s producer output',
  async (kind) => {
    const { core } = await scenario(true);
    const owner = core.stack.evolution as unknown as { remoteCandidate(): { context: ContextSelectionPolicy; reasonCode: string } };
    vi.spyOn(owner, 'remoteCandidate').mockReturnValue({
      context: { ...BASELINE_BEHAVIOR_BUNDLE.context, ...(kind === 'two-leaves' ? ({ route: 'LEXICAL_ONLY', weightMode: 'VECTOR_HEAVY' } as const) : {}) },
      reasonCode: 'SYNTHETIC_INVALID_PRODUCER',
    });
    const created = freeze(core);
    expect(evaluation(core, created.evaluationId)).toMatchObject({
      state: 'NO_CANDIDATE',
      candidate_id: null,
      bundle_json: null,
      result_json: JSON.stringify({ reasonCode: 'CONTEXT_PROPOSAL_NOT_SINGLE_LEAF' }),
    });
    expect(core.stack.db.get('SELECT count(*) AS count FROM ev_candidates WHERE training_evaluation_id = ?', created.evaluationId)).toEqual({ count: 0 });
    expect(core.stack.db.get('SELECT count(*) AS count FROM ev_work WHERE evaluation_id = ?', created.evaluationId)).toEqual({ count: 0 });
    expect(core.stack.evolution.overview().policy!.revision).toBe(0);
    expect(core.stack.db.all('PRAGMA foreign_key_check')).toEqual([]);
  },
  30_000,
);
