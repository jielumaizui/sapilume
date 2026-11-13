import { randomUUID } from 'node:crypto';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { capabilityRuntimePlatformSupported } from '../../adapters/capability-runtime/quickjs-runtime.js';
import { SqliteConfigurationRepository } from '../../adapters/sqlite/configuration-repository.js';
import { SqliteEvolutionRepository } from '../../adapters/sqlite/evolution-repository.js';
import type { RunningCore, startCore } from '../../composition/root.js';
import { readyProblemResult, startCapabilityHttpFixture } from '../../test-support/capability-http-fixture.js';
import { freePort } from '../../test-support/core-start-fixture.js';
import { ISOLATED_AGENT_PROBES } from '../../test-support/isolated-agent-probes.mjs';
import type { ProblemAnalysisRequest, ProblemAnalysisResult } from '../action/problem-analysis-model.js';
import { exactDataUseScope } from '../data-lifecycle/data-lifecycle-contract.js';
import { CapabilityGapDiscovery } from './capability-gap-discovery.js';
import { EvolutionConfiguration } from './evolution-configuration.js';

const productionStart = (await import('../../../dist/composition/root.js')).startCore as unknown as typeof startCore;
const productionRuntimeFingerprint = (await import('../../../dist/adapters/capability-runtime/quickjs-runtime.js')).capabilityRuntimeFingerprint;
const roots: string[] = [],
  cores: RunningCore[] = [];
afterEach(async () => {
  for (const core of cores.splice(0).reverse()) await core.close();
  for (const root of roots.splice(0).reverse()) rmSync(root, { recursive: true, force: true });
});

async function history(
  count: number,
  sameProblem = false,
  analyze?: (input: ProblemAnalysisRequest) => Promise<ProblemAnalysisResult>,
  problemClass: 'GENERAL' | 'CHANGE_EXPLANATION_V1' = 'CHANGE_EXPLANATION_V1',
) {
  const f = await startCapabilityHttpFixture(roots, cores, analyze);
  const programmes = f.core.stack.evolution;
  programmes.configure({ commandId: randomUUID(), expectedRevision: programmes.summary().revision, mode: 'BOUNDED_AUTO', remoteAttemptBudget: 8 });
  const first = await f.create(undefined, problemClass);
  for (let ordinal = 0; ordinal < count; ordinal += 1) {
    const problem = ordinal === 0 || sameProblem ? first : await f.create(undefined, problemClass);
    const task = await f.accept(problem.problemId);
    await f.run();
    const current = f.core.stack.capabilityCommands.readProblem(problem.problemId)!;
    f.core.stack.capabilityCommands.reportOutcome('WORKSHOP', problem.problemId, {
      requestId: randomUUID(),
      episodeId: current.latestEpisodeId!,
      executionId: task.executionId,
      expectedProblemRevision: current.revision,
      answer: { kind: 'USER_TEXT', text: '问题没有解决' },
    });
  }
  const programmeId = f.core.stack.db.get<{ programme_id: string }>('SELECT programme_id FROM ev_programme')!.programme_id;
  f.core.stack.dataLifecycle.grantUse({
    useKind: 'EVOLUTION_ANALYSIS',
    userId: f.core.stack.userControl.getState().userId,
    scope: exactDataUseScope({ operation: programmeId }),
  });
  const repository = new SqliteEvolutionRepository(
    f.core.stack.db,
    new EvolutionConfiguration(new SqliteConfigurationRepository(f.core.stack.db)),
    f.core.stack.sourceEvidence,
  );
  return { ...f, programmeId, repository };
}

describe.runIf(capabilityRuntimePlatformSupported)('durable CG/Action revision discovery', () => {
  it('keeps three independent GENERAL failures outside the supported change-analysis learning denominator', async () => {
    const f = await history(3, false, undefined, 'GENERAL');
    expect(f.repository.capabilityEpisodeFacts(f.core.stack.userControl.getState().userId)).toHaveLength(3);
    expect(f.repository.capabilityEpisodeFacts(f.core.stack.userControl.getState().userId, 'CHANGE_EXPLANATION_V1')).toEqual([]);
    f.core.stack.evolution.scanFeedback(Date.now(), false);
    expect(f.core.stack.db.get('SELECT COUNT(*) AS n FROM ev_capability_gaps')).toEqual({ n: 0 });
    expect(f.core.stack.db.get('SELECT COUNT(*) AS n FROM ev_learning_attempts')).toEqual({ n: 0 });
    expect(f.requests).toHaveLength(3);
  });
  it('discovers missed notifications after actual Core reopen without inferring missing observations from Source count', async () => {
    const f = await history(3);
    expect(f.core.stack.db.get('SELECT count(*) AS count FROM ev_capability_gaps')).toEqual({ count: 0 });
    const root = roots.at(-1)!;
    await f.core.close();
    cores.splice(cores.indexOf(f.core), 1);
    const core = await productionStart({
      dataDir: join(root, 'data'),
      uiDir: join(root, 'ui'),
      platform: f.platform,
      port: await freePort(),
      autoOpen: false,
      modelTransport: f.transport,
      ...ISOLATED_AGENT_PROBES,
    });
    cores.push(core);
    await core.stack.stopBackgroundWork();
    expect(core.stack.evolution.scanFeedback(Date.now(), false).state).toBe('SCANNED');
    const db = core.stack.db;
    const gap = db.get<{ diagnosis_json: string }>('SELECT diagnosis_json FROM ev_capability_gaps')!;
    expect(JSON.parse(gap.diagnosis_json)).toMatchObject({
      trigger: 'EPISODE_FACTS',
      state: 'READY',
      nextStep: 'BUILD_METHOD',
      candidateCount: 0,
      priority: { independentGroups: 3 },
    });
    expect(JSON.parse(gap.diagnosis_json).episodes).toHaveLength(3);
    const before = db.get('SELECT revision,diagnosis_json FROM ev_capability_gaps');
    core.stack.evolution.scanFeedback(Date.now(), false);
    expect(db.get('SELECT revision,diagnosis_json FROM ev_capability_gaps')).toEqual(before);
    expect(db.get('SELECT count(*) AS count FROM ev_learning_attempts')).toEqual({ count: 0 });
    expect(db.all('PRAGMA foreign_key_check')).toEqual([]);
  });

  it('requests evidence when a supporting TASK actually waits for an observation', async () => {
    const f = await history(2, false, async (input) =>
      input.question === 'Need an observation'
        ? { ...readyProblemResult, kind: 'NEEDS_OBSERVATION', question: 'What was the observed value?' }
        : readyProblemResult,
    );
    const problem = await f.create('Need an observation', 'CHANGE_EXPLANATION_V1');
    const task = await f.accept(problem.problemId);
    await f.run();
    expect(f.core.stack.capabilityCommands.readStatus('WORKSHOP', task.executionId)?.state).toBe('WAITING_OBSERVATION');
    f.core.stack.evolution.scanFeedback(Date.now(), false);
    const gap = f.core.stack.db.get<{ diagnosis_json: string }>('SELECT diagnosis_json FROM ev_capability_gaps')!;
    expect(JSON.parse(gap.diagnosis_json)).toMatchObject({ state: 'BLOCKED', nextStep: 'REQUEST_EVIDENCE', candidateCount: 0 });
    expect(f.core.stack.db.all('PRAGMA foreign_key_check')).toEqual([]);
  });

  it('keeps repeated runs and corrected outcomes of one problem in a single independent group', async () => {
    const f = await history(3, true);
    f.core.stack.evolution.scanFeedback(Date.now(), false);
    expect(f.core.stack.db.get('SELECT count(*) AS count FROM cg_problem_episodes')).toEqual({ count: 3 });
    expect(f.core.stack.db.get('SELECT count(*) AS count FROM ev_capability_gaps')).toEqual({ count: 0 });
    const cursor = f.repository.capabilityRevisionCursor(f.programmeId);
    expect(f.repository.capabilityRevisionChanges(f.core.stack.userControl.getState().userId, cursor).changed).toBe(false);
  });

  it('reconsiders the same durable episodes after exact source authority changes without inventing a new task or model call', async () => {
    const f = await history(3),
      { dataLifecycle, evolution, userControl, db } = f.core.stack,
      userId = userControl.getState().userId;
    for (const grant of dataLifecycle.listCurrentGrantedGrants('EVOLUTION_ANALYSIS', userId)) dataLifecycle.revokeGrant(grant.permissionId);
    const facts = f.repository.capabilityEpisodeFacts(userId, 'CHANGE_EXPLANATION_V1');
    const partial = dataLifecycle.grantUse({
      useKind: 'EVOLUTION_ANALYSIS',
      userId,
      scope: exactDataUseScope({ operation: f.programmeId, source: facts[0]!.goal.sourceId }),
    });
    evolution.scanFeedback(Date.now(), false);
    const blocked = f.repository.automaticCapabilityGap(userId)!;
    expect(blocked).toMatchObject({ state: 'BLOCKED', nextStep: 'VERIFY_PERMISSION', candidateCount: 0 });
    const cursor = f.repository.capabilityRevisionCursor(f.programmeId);
    expect(f.repository.capabilityRevisionChanges(userId, cursor).changed).toBe(false);
    const before = {
      requests: f.requests.length,
      tasks: db.get('SELECT count(*) AS count FROM ac_executions'),
      episodes: db.get('SELECT count(*) AS count FROM cg_problem_episodes'),
    };
    const complete = dataLifecycle.grantUse({ useKind: 'EVOLUTION_ANALYSIS', userId, scope: exactDataUseScope({ operation: f.programmeId }) });
    evolution.scanFeedback(Date.now(), false);
    const ready = f.repository.automaticCapabilityGap(userId)!;
    expect(ready).toMatchObject({ gapId: blocked.gapId, generation: blocked.generation, state: 'READY', nextStep: 'BUILD_METHOD', candidateCount: 0 });
    expect(ready.episodes).toHaveLength(3);
    evolution.scanFeedback(Date.now(), false);
    expect(f.repository.automaticCapabilityGap(userId)).toEqual(ready);
    dataLifecycle.revokeGrant(complete.permissionId);
    evolution.scanFeedback(Date.now(), false);
    expect(f.repository.automaticCapabilityGap(userId)).toMatchObject({ gapId: blocked.gapId, state: 'BLOCKED', nextStep: 'VERIFY_PERMISSION' });
    dataLifecycle.revokeGrant(partial.permissionId);
    expect(evolution.scanFeedback(Date.now(), false).state).toBe('PERMISSION_REQUIRED');
    expect({
      requests: f.requests.length,
      tasks: db.get('SELECT count(*) AS count FROM ac_executions'),
      episodes: db.get('SELECT count(*) AS count FROM cg_problem_episodes'),
    }).toEqual(before);
    expect(db.get('SELECT count(*) AS count FROM ev_learning_attempts')).toEqual({ count: 0 });
    expect(db.all('PRAGMA foreign_key_check')).toEqual([]);
  });

  it('advances at most 25 durable rows per owner and rolls a failed scan back with its diagnosis', async () => {
    const f = await history(3);
    for (let ordinal = 0; ordinal < 28; ordinal += 1) await f.create();
    const db = f.core.stack.db,
      userId = f.core.stack.userControl.getState().userId;
    const previous = f.repository.capabilityRevisionCursor(f.programmeId);
    const changes = f.repository.capabilityRevisionChanges(userId, previous);
    expect(changes.more).toBe(true);
    expect(
      db.get<{ count: number }>(
        'SELECT count(*) AS count FROM cg_problem_threads WHERE (change_seq,problem_id) <= (?,?)',
        changes.cursor.problemSeq,
        changes.cursor.problemId,
      )!.count,
    ).toBe(25);
    db.exec(
      `CREATE TRIGGER fail_capability_scan BEFORE UPDATE OF capability_problem_seq ON ev_programme BEGIN SELECT RAISE(ABORT,'FORCED_CURSOR_FAILURE'); END`,
    );
    expect(() => f.core.stack.evolution.scanFeedback(Date.now(), false)).toThrow('FORCED_CURSOR_FAILURE');
    expect(f.repository.capabilityRevisionCursor(f.programmeId)).toEqual(previous);
    expect(db.get('SELECT count(*) AS count FROM ev_capability_gaps')).toEqual({ count: 0 });
    db.exec('DROP TRIGGER fail_capability_scan');
    expect(f.core.stack.evolution.scanFeedback(Date.now(), false)).toMatchObject({ state: 'SCANNED', more: true });
    expect(f.repository.capabilityRevisionChanges(userId, f.repository.capabilityRevisionCursor(f.programmeId)).more).toBe(false);
    f.core.stack.evolution.scanFeedback(Date.now(), false);
    expect(f.repository.capabilityRevisionChanges(userId, f.repository.capabilityRevisionCursor(f.programmeId)).changed).toBe(false);
  });

  it('retains a bounded blocked diagnosis when native session lineage exceeds its representable scope', async () => {
    const f = await history(3),
      core = f.core;
    const scanner = new CapabilityGapDiscovery({
      repository: f.repository,
      sourceEvidence: core.stack.sourceEvidence,
      dataLifecycle: core.stack.dataLifecycle,
      userId: core.stack.userControl.getState().userId,
      runtimeFingerprint: () => productionRuntimeFingerprint(),
      candidateCurrent: (frame, capabilityId, revisionId) =>
        core.stack.evolution.selectTaskCapabilityCandidate(frame, capabilityId)?.revision.revisionId === revisionId,
      nativeSessions: (sourceId) => Array.from({ length: 80 }, (_, ordinal) => `${sourceId}:${ordinal}`),
    });
    f.repository.transact(() => scanner.scan(f.programmeId, Date.now()));
    const gap = f.repository.automaticCapabilityGap(core.stack.userControl.getState().userId)!;
    expect(gap).toMatchObject({
      state: 'BLOCKED',
      nextStep: 'HOLD',
      candidateCount: 0,
      priority: { verifiable: false, independentGroups: 3 },
      causes: [{ reasonCode: 'DIAGNOSIS_CAPACITY_EXCEEDED' }],
    });
    expect(Buffer.byteLength(JSON.stringify(gap))).toBeLessThanOrEqual(32768);
    expect(core.stack.db.get('SELECT count(*) AS count FROM ev_learning_attempts')).toEqual({ count: 0 });
    expect(core.stack.db.all('PRAGMA foreign_key_check')).toEqual([]);
  });
});
