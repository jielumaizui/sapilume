import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { CapabilityStatusSchema } from '../../adapters/loopback-http/contracts/capability.js';
import { SqliteActionExecutionStore } from '../../adapters/sqlite/action-execution-store.js';
import { captureCurrentSecurityState, reconcileRestoredDatabase } from '../../adapters/sqlite/backup-restore-support.js';
import { openDatabase } from '../../adapters/sqlite/database.js';
import type { RunningCore, startCore } from '../../composition/root.js';
import { ReadModelStore } from '../../support/read-models/read-model-store.js';
import { readyProblemResult, startCapabilityHttpFixture } from '../../test-support/capability-http-fixture.js';
import { freePort } from '../../test-support/core-start-fixture.js';
import { ISOLATED_AGENT_PROBES } from '../../test-support/isolated-agent-probes.mjs';
import type { ActionModelSnapshot } from './problem-analysis-model.js';

const productionStart = (await import('../../../dist/composition/root.js')).startCore as unknown as typeof startCore;
const roots: string[] = [];
const cores: RunningCore[] = [];
afterEach(async () => {
  for (const core of cores.splice(0).reverse()) await core.close();
  for (const root of roots.splice(0).reverse()) rmSync(root, { recursive: true, force: true });
});

async function pendingModel() {
  let release!: () => void;
  let markSent!: () => void;
  const sent = new Promise<void>((resolve) => {
    markSent = resolve;
  });
  const result = new Promise<void>((resolve) => {
    release = resolve;
  });
  const fixture = await startCapabilityHttpFixture(roots, cores, async () => {
    markSent();
    await result;
    return readyProblemResult;
  });
  const problem = await fixture.create();
  const task = await fixture.accept(problem.problemId);
  await fixture.core.stack.durableWorkRunner.runDueNow({ lanes: ['MAINTENANCE'] });
  await fixture.core.stack.durableWorkRunner.runDueNow({ lanes: ['MAINTENANCE'] });
  const running = fixture.core.stack.durableWorkRunner.runDueNow({ lanes: ['MODEL'] });
  await sent;
  return { ...fixture, problem, task, release, running };
}

describe('Action lifecycle on production owners', () => {
  it.each(['CANCEL', 'DELETE'] as const)('rejects a late model result after %s while retaining the sent-call usage', async (kind) => {
    const fixture = await pendingModel();
    const { core, problem, task } = fixture;
    try {
      if (kind === 'CANCEL') {
        const current = core.stack.capabilityCommands.readStatus('WORKSHOP', task.executionId)!;
        core.stack.capabilityCommands.cancelTask('WORKSHOP', task.executionId, current.revision);
      } else {
        core.stack.sourceDeletionCommands.request({ sourceId: problem.goalSourceId!, expectedSourceGeneration: 1 });
      }
    } finally {
      fixture.release();
    }
    await fixture.running;
    await fixture.run();
    const status = core.stack.capabilityCommands.readStatus('WORKSHOP', task.executionId)!;
    expect(status.state).toBe(kind === 'CANCEL' ? 'CANCELLED' : 'INVALIDATED');
    expect(status.output).toBeNull();
    expect(fixture.requests).toHaveLength(1);
    expect(core.stack.db.get('SELECT COUNT(*) AS count FROM se_capability_output_receipts')).toEqual({ count: 0 });
    const attempt = core.stack.db.get<{ state: string; result_json: string | null; usage_json: string }>(
      'SELECT state, result_json, usage_json FROM ac_model_attempts',
    )!;
    expect(attempt).toMatchObject({ state: 'SENT_RESULT_UNKNOWN', result_json: null });
    expect(JSON.parse(attempt.usage_json)).toMatchObject({ inputTokens: 100, outputTokens: 40 });
    expect(core.stack.db.get('SELECT COUNT(*) AS count FROM ac_execution_steps WHERE claim_token IS NOT NULL')).toEqual({ count: 0 });
  });

  it('allows an accepted remote response to drain after remote-purpose revocation without deleting its Source', async () => {
    const fixture = await pendingModel();
    fixture.core.stack.dataLifecycle.revokeGrant(fixture.remoteGrant.permissionId);
    fixture.release();
    await fixture.running;
    await fixture.run();
    const status = fixture.core.stack.capabilityCommands.readStatus('WORKSHOP', fixture.task.executionId)!;
    expect(status.state).toBe('SUCCEEDED');
    expect(status.output?.role).toBe('AGENT_GENERATED');
    expect(fixture.requests).toHaveLength(1);
  });

  it('stops a new model effect when its exact local execution grant is revoked', async () => {
    const fixture = await startCapabilityHttpFixture(roots, cores);
    const problem = await fixture.create();
    const task = await fixture.accept(problem.problemId);
    const grant = fixture.core.stack.db.get<{ permission_id: string }>("SELECT permission_id FROM dl_data_use_grants WHERE use_kind = 'CAPABILITY_EXECUTION'")!;
    fixture.core.stack.dataLifecycle.revokeGrant(grant.permission_id);
    await fixture.run();
    const status = fixture.core.stack.capabilityCommands.readStatus('WORKSHOP', task.executionId)!;
    expect(status.state).toBe('FAILED');
    expect(status.failureCode).toBe('ACTION_INPUT_OR_PERMISSION_INVALIDATED');
    expect(fixture.requests).toHaveLength(0);
  });

  it('closes derived report reads immediately at the source deletion barrier, then removes the only report body', async () => {
    const fixture = await startCapabilityHttpFixture(roots, cores);
    const problem = await fixture.create();
    const task = await fixture.accept(problem.problemId);
    await fixture.run();
    const output = fixture.core.stack.capabilityCommands.readStatus('WORKSHOP', task.executionId)!.output!;
    fixture.core.stack.sourceDeletionCommands.request({ sourceId: problem.goalSourceId!, expectedSourceGeneration: 1 });
    expect(fixture.core.stack.capabilityCommands.readStatus('WORKSHOP', task.executionId)!.output).toBeNull();
    expect(fixture.core.stack.sourceEvidence.inspectSource(output.sourceId, { limit: 1 })).toBeNull();
    await fixture.run(8);
    expect(
      fixture.core.stack.db.get(
        'SELECT payload FROM se_content_objects WHERE content_id = (SELECT content_id FROM se_source_revisions WHERE source_revision_id = ?)',
        output.sourceRevisionId,
      ),
    ).toEqual({ payload: null });
    expect(fixture.core.stack.capabilityCommands.readProblem(problem.problemId)).toMatchObject({ question: null, status: 'CLOSED' });
  });

  it('keeps accepted source content after capture permission revocation', async () => {
    const fixture = await startCapabilityHttpFixture(roots, cores);
    const problem = await fixture.create();
    const task = await fixture.accept(problem.problemId);
    const grants = fixture.core.stack.dataLifecycle.listCurrentGrantedGrants('USER_COMMAND_CAPTURE', fixture.core.stack.userControl.getState().userId);
    for (const grant of grants) fixture.core.stack.dataLifecycle.revokeGrant(grant.permissionId);
    await fixture.run();
    expect(fixture.core.stack.capabilityCommands.readStatus('WORKSHOP', task.executionId)?.output).not.toBeNull();
    expect(fixture.core.stack.sourceEvidence.inspectSource(problem.goalSourceId!, { limit: 1 })?.spans[0]?.quote).toBe('What changed?');
  });

  it.each(['RESERVED', 'SENT'] as const)('recovers an actual Core restart at %s without replaying a possibly sent call', async (phase) => {
    const fixture = await startCapabilityHttpFixture(roots, cores);
    const problem = await fixture.create();
    const task = await fixture.accept(problem.problemId);
    await fixture.core.stack.durableWorkRunner.runDueNow({ lanes: ['MAINTENANCE'] });
    await fixture.core.stack.durableWorkRunner.runDueNow({ lanes: ['MAINTENANCE'] });
    const store = new SqliteActionExecutionStore(fixture.core.stack.db, new ReadModelStore(fixture.core.stack.db));
    const claim = fixture.core.stack.action.work('MODEL').claimDue(Date.now(), 1)[0]!;
    const snapshot = JSON.parse(
      fixture.core.stack.db.get<{ model_snapshot_json: string }>('SELECT model_snapshot_json FROM ac_executions')!.model_snapshot_json,
    ) as ActionModelSnapshot;
    const attempt = fixture.core.stack.db.transaction(() =>
      store.reserveModel(claim, {
        nodeId: 3,
        inputDigest: 'a'.repeat(64),
        profileId: snapshot.profileId,
        profileGeneration: snapshot.profileGeneration,
        permissionId: fixture.remoteGrant.permissionId,
        permissionGeneration: fixture.remoteGrant.generation,
      }),
    );
    if (phase === 'SENT') fixture.core.stack.db.transaction(() => store.sent(claim, attempt));
    await fixture.core.close();
    cores.splice(cores.indexOf(fixture.core), 1);
    const root = roots.at(-1)!;
    const restarted = await productionStart({
      dataDir: join(root, 'data'),
      uiDir: join(root, 'ui'),
      platform: fixture.platform,
      port: await freePort(),
      autoOpen: false,
      modelTransport: fixture.transport,
      ...ISOLATED_AGENT_PROBES,
    });
    cores.push(restarted);
    await restarted.stack.stopBackgroundWork();
    for (let pass = 0; pass < 6; pass += 1) await restarted.stack.durableWorkRunner.runDueNow({ lanes: ['MAINTENANCE', 'MODEL'] });
    const status = restarted.stack.capabilityCommands.readStatus('WORKSHOP', task.executionId)!;
    expect(status.state).toBe(phase === 'SENT' ? 'INTERRUPTED_UNKNOWN' : 'SUCCEEDED');
    expect(fixture.requests).toHaveLength(phase === 'SENT' ? 0 : 1);
    if (phase === 'SENT') expect(restarted.stack.db.get('SELECT state FROM ac_model_attempts')).toEqual({ state: 'SENT_RESULT_UNKNOWN' });
    expect(restarted.stack.db.all('PRAGMA foreign_key_check')).toEqual([]);
  });

  it('removes deleted natural-feedback support while preserving the successful analysis', async () => {
    const fixture = await startCapabilityHttpFixture(roots, cores);
    const problem = await fixture.create();
    const task = await fixture.accept(problem.problemId);
    await fixture.run();
    const current = fixture.core.stack.capabilityCommands.readProblem(problem.problemId)!;
    const outcome = fixture.core.stack.capabilityCommands.reportOutcome('WORKSHOP', problem.problemId, {
      requestId: 'natural-outcome-1',
      episodeId: current.latestEpisodeId!,
      executionId: task.executionId,
      expectedProblemRevision: current.revision,
      answer: { kind: 'USER_TEXT', text: '问题已经解决了' },
    });
    expect(outcome.outcomeState).toBe('SATISFIED');
    const feedback = fixture.core.stack.db.get<{ source_id: string }>(
      'SELECT source_id FROM se_source_revisions WHERE source_revision_id = (SELECT evidence_source_revision_id FROM cg_problem_outcomes)',
    )!;
    fixture.core.stack.sourceDeletionCommands.request({ sourceId: feedback.source_id, expectedSourceGeneration: 1 });
    expect(fixture.core.stack.capabilityCommands.readStatus('WORKSHOP', task.executionId)).toMatchObject({ state: 'SUCCEEDED', outcomeState: 'UNKNOWN' });
    expect(fixture.core.stack.capabilityCommands.readProblem(problem.problemId)?.status).toBe('OPEN');
    await fixture.run(8);
    expect(fixture.core.stack.capabilityCommands.readStatus('WORKSHOP', task.executionId)).toMatchObject({ state: 'SUCCEEDED', outcomeState: 'UNKNOWN' });
    expect(fixture.core.stack.capabilityCommands.readStatus('WORKSHOP', task.executionId)!.output).not.toBeNull();
    expect(fixture.core.stack.db.get('SELECT outcome_state, observability FROM cg_problem_episodes')).toEqual({
      outcome_state: 'UNKNOWN',
      observability: 'UNKNOWN',
    });
    expect(fixture.core.stack.capabilityCommands.readProblem(problem.problemId)?.status).toBe('OPEN');
  });

  it('rejects generated input lineage in the Context worker immediately after an ancestor deletion barrier', async () => {
    const fixture = await startCapabilityHttpFixture(roots, cores);
    const first = await fixture.create();
    const firstTask = await fixture.accept(first.problemId);
    await fixture.run();
    const output = fixture.core.stack.capabilityCommands.readStatus('WORKSHOP', firstTask.executionId)!.output!;
    const second = fixture.core.stack.capabilityCommands.createProblem('WORKSHOP', {
      requestId: 'derived-goal',
      question: 'Does this analysis explain the change?',
      sourceRefs: [{ sourceId: output.sourceId, sourceRevisionId: output.sourceRevisionId, evidenceSpanId: output.evidenceSpanId }],
    });
    const secondTask = fixture.core.stack.capabilityCommands.acceptTask('WORKSHOP', {
      requestId: 'derived-task',
      problemId: second.problemId,
      method: 'AUTO',
      inputRefs: [{ sourceId: output.sourceId, sourceRevisionId: output.sourceRevisionId, evidenceSpanId: output.evidenceSpanId }],
    });
    const store = new SqliteActionExecutionStore(fixture.core.stack.db, new ReadModelStore(fixture.core.stack.db));
    const frozen = store.frozen(secondTask.executionId)!;
    const request = {
      executionNodeId: 2,
      executionStepAttempt: 1,
      userId: frozen.userId,
      commandId: second.commandId,
      problemId: second.problemId,
      executionId: secondTask.executionId,
      inputCutDigest: frozen.inputCutDigest,
      permissionId: frozen.permissionId,
      permissionGeneration: frozen.permissionGeneration,
      goalSourceRevisionId: second.goalSourceRevisionId!,
      goalEvidenceSpanId: second.goalEvidenceSpanId!,
      inputEvidenceSpanIds: frozen.currentRefs.map((ref) => ref.evidenceSpanId),
      taskText: second.question!,
      maxItems: 12,
      outputBudgetChars: 2200,
      deadlineMs: performance.now() + 5000,
      signal: new AbortController().signal,
    };
    await fixture.core.stack.context.prepareWorkshop(request);
    const packs = fixture.core.stack.db.get('SELECT COUNT(*) AS count FROM ct_context_packs');
    fixture.core.stack.sourceEvidence.markSourceDeletePending(first.goalSourceId!, 1);
    expect(fixture.core.stack.db.get('SELECT lifecycle_state FROM se_sources WHERE source_id = ?', output.sourceId)).toEqual({ lifecycle_state: 'ACTIVE' });
    await expect(fixture.core.stack.context.prepareWorkshop({ ...request, deadlineMs: performance.now() + 5000 })).rejects.toThrow();
    expect(fixture.core.stack.db.get('SELECT COUNT(*) AS count FROM ct_context_packs')).toEqual(packs);
  });

  it('keeps newer observation state when feedback targets an earlier episode', async () => {
    let count = 0;
    const fixture = await startCapabilityHttpFixture(roots, cores, async () =>
      ++count === 1 ? readyProblemResult : { ...readyProblemResult, kind: 'NEEDS_OBSERVATION', question: 'Which input changed?' },
    );
    const problem = await fixture.create();
    const firstTask = await fixture.accept(problem.problemId);
    await fixture.run();
    const firstEpisode = fixture.core.stack.capabilityCommands.readProblem(problem.problemId)!.latestEpisodeId!;
    fixture.core.stack.capabilityCommands.acceptTask('WORKSHOP', { requestId: 'new-analysis', problemId: problem.problemId, method: 'AUTO', inputRefs: [] });
    await fixture.run();
    const current = fixture.core.stack.capabilityCommands.readProblem(problem.problemId)!;
    expect(current.status).toBe('WAITING_EVIDENCE');
    fixture.core.stack.capabilityCommands.reportOutcome('WORKSHOP', problem.problemId, {
      requestId: 'older-feedback',
      episodeId: firstEpisode,
      executionId: firstTask.executionId,
      expectedProblemRevision: current.revision,
      answer: { kind: 'USER_TEXT', text: '问题解决了' },
    });
    expect(fixture.core.stack.capabilityCommands.readProblem(problem.problemId)!.status).toBe('WAITING_EVIDENCE');
  });

  it('previews the same typed problem builder with synthetic content and exact model generation', async () => {
    const fixture = await startCapabilityHttpFixture(roots, cores);
    const profiles = fixture.core.stack.modelProfiles.modelRoleProfiles('LLM');
    const beforeGrants = fixture.core.stack.db.get('SELECT COUNT(*) AS count FROM dl_data_use_grants');
    const result = await fixture.core.stack.modelProfiles.previewModelPurpose({
      purpose: 'PROBLEM_ANALYSIS',
      profileId: fixture.active.profileId,
      expectedGeneration: fixture.active.generation,
    });
    expect(result.kind).toBe('READY_RESULT');
    expect(fixture.requests[0]).toMatchObject({ promptVersion: 'problem-analysis-v2', observationAllowed: false });
    expect(fixture.requests[0]!.evidence[0]!.quote).toContain('Synthetic total');
    expect(fixture.core.stack.modelProfiles.modelRoleProfiles('LLM')).toEqual(profiles);
    expect(fixture.core.stack.db.get('SELECT COUNT(*) AS count FROM dl_data_use_grants')).toEqual(beforeGrants);
    expect(fixture.core.stack.db.get('SELECT COUNT(*) AS count FROM ac_executions')).toEqual({ count: 0 });
    await expect(
      fixture.core.stack.modelProfiles.previewModelPurpose({
        purpose: 'PROBLEM_ANALYSIS',
        profileId: fixture.active.profileId,
        expectedGeneration: fixture.active.generation + 1,
      }),
    ).rejects.toThrow();
    expect(fixture.requests).toHaveLength(1);
  });

  it('invalidates restored unfinished execution and exact observation, without restoring live authority', async () => {
    const fixture = await startCapabilityHttpFixture(roots, cores, async () => ({
      ...readyProblemResult,
      kind: 'NEEDS_OBSERVATION',
      question: 'What changed in the count?',
    }));
    const problem = await fixture.create();
    const task = await fixture.accept(problem.problemId);
    await fixture.run();
    const waiting = fixture.core.stack.capabilityCommands.readStatus('WORKSHOP', task.executionId)!;
    expect(waiting.state).toBe('WAITING_OBSERVATION');
    const path = join(roots.at(-1)!, 'restore-copy.sqlite');
    await fixture.core.stack.db.backup(path);
    const staging = openDatabase(path, 5000);
    try {
      const installationId = staging.get<{ installation_id: string }>('SELECT installation_id FROM app_installations')!.installation_id;
      reconcileRestoredDatabase({ staging, current: captureCurrentSecurityState(fixture.core.stack.db), installationId, controlCenterPort: fixture.core.port });
      expect(staging.get('SELECT state, failure_code, observation_request_ref, claim_token FROM ac_executions')).toEqual({
        state: 'INVALIDATED',
        failure_code: 'RESTORED_EPOCH_CHANGED',
        observation_request_ref: null,
        claim_token: null,
      });
      expect(staging.get('SELECT state FROM cg_problem_observation_requests')).toEqual({ state: 'INVALIDATED' });
      expect(staging.get('SELECT status FROM cg_problem_threads')).toEqual({ status: 'PAUSED' });
      expect(staging.get("SELECT COUNT(*) AS count FROM dl_data_use_grants WHERE use_kind = 'CAPABILITY_EXECUTION'")).toEqual({ count: 0 });
      expect(staging.all('PRAGMA foreign_key_check')).toEqual([]);
    } finally {
      staging.close();
    }
    expect(CapabilityStatusSchema.parse(waiting).observation?.role).toBe('AGENT_GENERATED');
  });
});
