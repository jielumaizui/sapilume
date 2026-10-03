import { capabilityRuntimePlatformSupported } from '../../adapters/capability-runtime/quickjs-runtime.js';
import { randomUUID } from 'node:crypto';
import { rmSync } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import { SqliteConfigurationRepository } from '../../adapters/sqlite/configuration-repository.js';
import { SqliteEvolutionRepository } from '../../adapters/sqlite/evolution-repository.js';
import type { RunningCore } from '../../composition/root.js';
import { startCapabilityLearningHttpFixture } from '../../test-support/capability-learning-http-fixture.js';
import { exactDataUseScope } from '../data-lifecycle/data-lifecycle-contract.js';
import { AUTONOMY_RECOMMENDED_BUDGET, type AutonomyEnvelope } from '../user-control/autonomy-envelope.js';
import { AutonomyPolicy } from '../user-control/autonomy-policy.js';
import { EvolutionConfiguration } from './evolution-configuration.js';

const roots: string[] = [],
  cores: RunningCore[] = [];
afterEach(async () => {
  for (const core of cores.splice(0).reverse()) await core.close();
  for (const root of roots.splice(0).reverse()) rmSync(root, { recursive: true, force: true });
});

async function history(sharedSource = false) {
  const f = await startCapabilityLearningHttpFixture(roots, cores),
    commands = f.core.stack.capabilityCommands,
    core = f.core;
  core.stack.dataLifecycle.grantUse({
    useKind: 'MODEL_PROCESSING',
    userId: core.stack.userControl.getState().userId,
    scope: exactDataUseScope({
      processingLocation: 'REMOTE',
      provider: f.active.profileId,
      profileGeneration: f.active.generation,
      modelRole: 'LLM',
      modelPurpose: 'PROBLEM_ANALYSIS',
      destinationFingerprint: f.active.destinationFingerprint,
    }),
  });
  const items: { problemId: string; executionId: string; episodeId: string }[] = [];
  let firstData: ReturnType<typeof commands.createProblem> | null = null;
  for (let ordinal = 0; ordinal < 3; ordinal += 1) {
    const data: ReturnType<typeof commands.createProblem> =
      sharedSource && firstData !== null
        ? firstData
        : commands.createProblem('WORKSHOP', {
            requestId: randomUUID(),
            question: `Synthetic observations for independent group ${ordinal}: values 7 and 5.`,
            sourceRefs: [],
          });
    firstData ??= data;
    const ref = { sourceId: data.goalSourceId!, sourceRevisionId: data.goalSourceRevisionId!, evidenceSpanId: data.goalEvidenceSpanId! };
    const problem = await f.create([ref], 'CHANGE_EXPLANATION_V1');
    const task = commands.acceptTask('WORKSHOP', { requestId: randomUUID(), problemId: problem.problemId, inputRefs: [ref], method: 'BASELINE' });
    for (let quantum = 0; quantum < 6; quantum += 1) await core.stack.durableWorkRunner.runDueNow({ lanes: ['MAINTENANCE', 'MODEL'] });
    const current = commands.readProblem(problem.problemId)!;
    commands.reportOutcome('WORKSHOP', problem.problemId, {
      requestId: randomUUID(),
      episodeId: current.latestEpisodeId!,
      executionId: task.executionId,
      expectedProblemRevision: current.revision,
      answer: { kind: 'USER_TEXT', text: '问题没有解决' },
    });
    items.push({ problemId: problem.problemId, executionId: task.executionId, episodeId: current.latestEpisodeId! });
  }
  const programmeId = core.stack.db.get<{ programme_id: string }>('SELECT programme_id FROM ev_programme')!.programme_id;
  core.stack.dataLifecycle.grantUse({
    useKind: 'EVOLUTION_ANALYSIS',
    userId: core.stack.userControl.getState().userId,
    scope: exactDataUseScope({ operation: programmeId }),
  });
  core.stack.evolution.scanFeedback(Date.now(), false);
  const repository = new SqliteEvolutionRepository(
    core.stack.db,
    new EvolutionConfiguration(new SqliteConfigurationRepository(core.stack.db)),
    core.stack.sourceEvidence,
  );
  return { ...f, repository, items, programmeId };
}

describe.runIf(capabilityRuntimePlatformSupported)('diagnosed gap to the original learning entrance', () => {
  const selectAutomatic = (f: Awaited<ReturnType<typeof history>>, scope: AutonomyEnvelope['sourceScope'] = { kind: 'ALL_CURRENT_AND_FUTURE' }) => {
    const policy = new AutonomyPolicy(new SqliteConfigurationRepository(f.core.stack.db));
    policy.configure({
      mode: 'BOUNDED_AUTO',
      expectedRevision: policy.readEffective().revision,
      envelope: {
        version: 'autonomy-envelope-v1',
        sourceScope: scope,
        agentRegistrationIds: [],
        models: [{ role: 'LLM', profileId: f.active.profileId, generation: f.active.generation, purposes: ['CAPABILITY_BUILD', 'PROBLEM_ANALYSIS'] }],
        capabilityLearning: true,
        useQualifiedCapabilities: true,
        automaticActivation: false,
        publicSearchAuthorization: null,
        ...AUTONOMY_RECOMMENDED_BUDGET,
      },
    });
  };
  it('starts one attributed automatic attempt from an independently diagnosed gap and uses the same real builder and Action', async () => {
    const f = await history();
    selectAutomatic(f);
    f.core.stack.evolution.scanFeedback(Date.now());
    const db = f.core.stack.db;
    expect(db.get('SELECT caller_key,state FROM ev_learning_attempts')).toEqual({ caller_key: 'AUTONOMY', state: 'BUILDING' });
    expect(f.requests).toHaveLength(0);
    f.core.stack.evolution.scanFeedback(Date.now());
    expect(db.get('SELECT COUNT(*) AS count FROM ev_learning_attempts')).toEqual({ count: 1 });
    await f.generate();
    await f.train();
    expect(db.get('SELECT state FROM ev_learning_attempts')).toEqual({ state: 'PREVIEW_READY' });
    expect(f.requests).toHaveLength(1);
    expect(db.get('SELECT COUNT(*) AS count FROM uc_behavior_approvals')).toEqual({ count: 0 });
    expect(db.get('SELECT COUNT(*) AS count FROM uc_behavior_activation_authorizations')).toEqual({ count: 0 });
    expect(db.all('PRAGMA foreign_key_check')).toEqual([]);
  });
  it('intersects selected Sources with existing broader grants and never starts a new attempt while paused', async () => {
    const f = await history(),
      gap = f.repository.automaticCapabilityGap(f.core.stack.userControl.getState().userId)!;
    selectAutomatic(f, { kind: 'SOURCE_SET', sourceIds: [gap.goalEvidenceRefs[0]!.sourceId] });
    f.core.stack.evolution.scanFeedback(Date.now());
    expect(f.core.stack.db.get('SELECT COUNT(*) AS count FROM ev_learning_attempts')).toEqual({ count: 0 });
    selectAutomatic(f);
    f.core.stack.evolution.configure({
      commandId: randomUUID(),
      expectedRevision: f.core.stack.evolution.summary().revision,
      mode: 'LEARNING_PAUSED',
      remoteAttemptBudget: 8,
    });
    f.core.stack.evolution.scanFeedback(Date.now() + 86400000);
    expect(f.core.stack.db.get('SELECT COUNT(*) AS count FROM ev_learning_attempts')).toEqual({ count: 0 });
    expect(f.requests).toHaveLength(0);
  });
  it('accepts exact GAP_REF, preserves command replay, and rejects stale episode support before fees or partial grants', async () => {
    const f = await history(),
      core = f.core,
      db = core.stack.db;
    const gap = f.repository.automaticCapabilityGap(core.stack.userControl.getState().userId)!;
    expect(gap).toMatchObject({ state: 'READY', nextStep: 'BUILD_METHOD', candidateCount: 0, priority: { independentGroups: 3 } });
    const command = { requestId: randomUUID(), target: { kind: 'GAP_REF', gapId: gap.gapId, expectedRevision: gap.revision } };
    const response = await f.post('/api/v1/improvements/capability-learning-attempts', command);
    expect(response.status).toBe(202);
    const attempt = JSON.parse(response.body) as { learningAttemptId: string; problemId: string };
    expect(JSON.parse((await f.post('/api/v1/improvements/capability-learning-attempts', command)).body)).toEqual(JSON.parse(response.body));
    expect(db.get("SELECT count(*) AS count FROM ev_dependencies WHERE owner = 'CG' AND ref_kind = 'EPISODE'")).toEqual({ count: 3 });
    expect(db.get('SELECT count(*) AS count FROM ev_learning_source_refs')).toEqual({ count: 9 });
    const support = f.items.find((item) => item.problemId !== attempt.problemId)!;
    const current = core.stack.capabilityCommands.readProblem(support.problemId)!;
    core.stack.capabilityCommands.reportOutcome('WORKSHOP', support.problemId, {
      requestId: randomUUID(),
      episodeId: support.episodeId,
      executionId: support.executionId,
      expectedProblemRevision: current.revision,
      answer: { kind: 'USER_TEXT', text: '问题已解决' },
    });
    expect(db.get('SELECT state FROM ev_evaluations')).toEqual({ state: 'INVALIDATED' });
    expect(core.stack.capabilityLearning.claimDue(Date.now(), 1)).toEqual([]);
    expect(await f.read(attempt.learningAttemptId)).toMatchObject({ state: 'INVALIDATED', reasonCode: 'CAPABILITY_EPISODE_CHANGED' });
    const grants = db.get('SELECT count(*) AS count FROM dl_data_use_grants');
    expect((await f.post('/api/v1/improvements/capability-learning-attempts', { ...command, requestId: randomUUID() })).status).toBe(409);
    expect(db.get('SELECT count(*) AS count FROM dl_data_use_grants')).toEqual(grants);
    expect(db.get('SELECT count(*) AS count FROM ev_model_attempts')).toEqual({ count: 0 });
    expect(f.requests).toHaveLength(0);
  });

  it('invalidates a generated body when another diagnostic episode loses its USER outcome Source', async () => {
    const f = await history(),
      core = f.core,
      db = core.stack.db;
    const gap = f.repository.automaticCapabilityGap(core.stack.userControl.getState().userId)!;
    const response = await f.post('/api/v1/improvements/capability-learning-attempts', {
      requestId: randomUUID(),
      target: { kind: 'GAP_REF', gapId: gap.gapId, expectedRevision: gap.revision },
    });
    expect(response.status).toBe(202);
    const attempt = JSON.parse(response.body) as { learningAttemptId: string; problemId: string };
    await f.generate();
    await f.train();
    const support = f.items.find((item) => item.problemId !== attempt.problemId)!;
    const source = db.get<{ source_id: string }>(
      `SELECT revision.source_id FROM cg_problem_outcomes AS outcome JOIN se_source_revisions AS revision
      ON revision.source_revision_id = outcome.evidence_source_revision_id WHERE outcome.episode_id = ?`,
      support.episodeId,
    )!;
    core.stack.sourceDeletionCommands.request({ sourceId: source.source_id, expectedSourceGeneration: 1 });
    expect(await f.read(attempt.learningAttemptId)).toMatchObject({ preview: null });
    for (let quantum = 0; quantum < 8; quantum += 1) await core.stack.durableWorkRunner.runDueNow({ lanes: ['MAINTENANCE'] });
    expect(f.repository.capabilityGap(core.stack.userControl.getState().userId, gap.gapId)!.state).toBe('INVALIDATED');
    expect(db.get('SELECT content_state,manifest_json FROM ev_capability_bodies')).toEqual({ content_state: 'CLEARED', manifest_json: null });
    expect(db.get("SELECT count(*) AS count FROM ev_capability_cases WHERE content_state = 'AVAILABLE'")).toEqual({ count: 0 });
    expect(f.requests).toHaveLength(1);
    expect(db.all('PRAGMA foreign_key_check')).toEqual([]);
  });

  it('does not count different problems sharing the same underlying observations as independent episodes', async () => {
    const f = await history(true);
    expect(f.core.stack.db.get('SELECT count(*) AS count FROM cg_problem_episodes')).toEqual({ count: 3 });
    expect(f.repository.automaticCapabilityGap(f.core.stack.userControl.getState().userId)).toBeNull();
    expect(f.requests).toHaveLength(0);
  });

  it('withdraws an unbuilt diagnosis when corrected USER outcomes remove the recurrent insufficiency', async () => {
    const f = await history(),
      core = f.core;
    const gap = f.repository.automaticCapabilityGap(core.stack.userControl.getState().userId)!;
    for (const item of f.items.slice(0, 2)) {
      const current = core.stack.capabilityCommands.readProblem(item.problemId)!;
      core.stack.capabilityCommands.reportOutcome('WORKSHOP', item.problemId, {
        requestId: randomUUID(),
        episodeId: item.episodeId,
        executionId: item.executionId,
        expectedProblemRevision: current.revision,
        answer: { kind: 'USER_TEXT', text: '问题已解决' },
      });
    }
    core.stack.evolution.scanFeedback(Date.now(), false);
    expect(f.repository.capabilityGap(gap.userId, gap.gapId)).toMatchObject({
      state: 'INVALIDATED',
      nextStep: 'HOLD',
      candidateCount: 0,
      causes: [{ reasonCode: 'DIAGNOSIS_SUPPORT_CHANGED' }],
    });
    expect(
      (
        await f.post('/api/v1/improvements/capability-learning-attempts', {
          requestId: randomUUID(),
          target: { kind: 'GAP_REF', gapId: gap.gapId, expectedRevision: gap.revision },
        })
      ).status,
    ).toBe(409);
    expect(f.requests).toHaveLength(0);
    const plan = core.stack.db.all<{ detail: string }>('EXPLAIN QUERY PLAN SELECT gap_id FROM ev_capability_gap_sources WHERE source_hash = ?', 'a'.repeat(64));
    expect(plan.some((row) => row.detail.includes('ev_capability_gap_source_reverse'))).toBe(true);
  });
});
