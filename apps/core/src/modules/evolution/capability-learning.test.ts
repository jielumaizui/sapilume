import { randomUUID } from 'node:crypto';
import { rmSync } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import { capabilityRuntimePlatformSupported } from '../../adapters/capability-runtime/quickjs-runtime.js';
import { SqliteActionExecutionStore } from '../../adapters/sqlite/action-execution-store.js';
import { SqliteCapabilityLearningStore } from '../../adapters/sqlite/capability-learning-store.js';
import { SqliteConfigurationRepository } from '../../adapters/sqlite/configuration-repository.js';
import { SqliteEvolutionRepository } from '../../adapters/sqlite/evolution-repository.js';
import { SqliteSourceEvidenceRepository } from '../../adapters/sqlite/source-evidence-repository.js';
import type { RunningCore } from '../../composition/root.js';
import { canonicalJson } from '../../support/canonical-json.js';
import { ReadModelStore } from '../../support/read-models/read-model-store.js';
import { capabilitySpecificationBusinessProjection, syntheticFullCapacityBuild } from '../../test-support/capability-capacity-fixture.js';
import { startCapabilityLearningHttpFixture, syntheticCapabilityBuild } from '../../test-support/capability-learning-http-fixture.js';
import { seedGuardlessHistoricalCapability } from '../../test-support/historical-capability-fixture.js';
import { exactDataUseScope } from '../data-lifecycle/data-lifecycle-contract.js';
import { AUTONOMY_RECOMMENDED_BUDGET, type AutonomyEnvelope } from '../user-control/autonomy-envelope.js';
import { CAPABILITY_BUILD_PROMPT_VERSION, parseCapabilityBuildResult } from './capability-build-model.js';
import { CapabilityRevisionSchema } from './capability-revision.js';
import { EvolutionConfiguration } from './evolution-configuration.js';

const roots: string[] = [];
const cores: RunningCore[] = [];
afterEach(async () => {
  for (const core of cores.splice(0).reverse()) await core.close();
  for (const root of roots.splice(0).reverse()) rmSync(root, { recursive: true, force: true });
});

describe.runIf(capabilityRuntimePlatformSupported)('P6-02A synthetic provider and actual Action/QuickJS training', () => {
  it('publishes and trains full business capacity plus the separate guard increment through the actual builder and immutable store', async () => {
    const built = syntheticFullCapacityBuild();
    const parsed = parseCapabilityBuildResult(built);
    if (parsed.kind !== 'BUILT') throw new Error('Expected full capacity fixture');
    const businessBytes = () => Buffer.byteLength(canonicalJson(capabilitySpecificationBusinessProjection(parsed.specification)));
    expect(businessBytes()).toBe(256 * 1024);
    expect(Buffer.byteLength(canonicalJson(parsed.specification)) - businessBytes()).toBe(32 * 1024);
    const f = await startCapabilityLearningHttpFixture(roots, cores, async () => built);
    const { attempt } = await f.learn(await f.create());
    await f.generate();
    const row = f.core.stack.db.get<{ manifest_json: string; manifest_digest: string }>('SELECT manifest_json,manifest_digest FROM ev_capability_bodies')!;
    expect(Buffer.byteLength(row.manifest_json)).toBeGreaterThan(288 * 1024);
    expect(Buffer.byteLength(row.manifest_json)).toBeLessThanOrEqual(296 * 1024);
    expect(CapabilityRevisionSchema.safeParse(JSON.parse(row.manifest_json)).success).toBe(true);
    await f.train();
    expect(await f.read(attempt.learningAttemptId)).toMatchObject({ state: 'PREVIEW_READY', preview: { output: { count: 1, aliases: ['e0'] } } });
    expect(f.core.stack.db.get('SELECT manifest_json,manifest_digest FROM ev_capability_bodies')).toEqual(row);
    expect(f.core.stack.db.all('PRAGMA foreign_key_check')).toEqual([]);
  }, 30_000);

  it('reads an old guardless training preview without rewriting its body or admitting it to current execution', async () => {
    const f = await startCapabilityLearningHttpFixture(roots, cores);
    const { attempt } = await f.learn(await f.create());
    await f.generate();
    await f.train();
    const db = f.core.stack.db;
    const candidate = db.get<{ candidate_id: string }>(
      'SELECT candidate_id FROM ev_learning_attempts WHERE learning_attempt_id=?',
      attempt.learningAttemptId,
    )!.candidate_id;
    const historical = seedGuardlessHistoricalCapability(db, candidate);
    const store = new SqliteCapabilityLearningStore(
      db,
      new SqliteEvolutionRepository(db, new EvolutionConfiguration(new SqliteConfigurationRepository(db)), f.core.stack.sourceEvidence),
      new SqliteActionExecutionStore(db, new ReadModelStore(db)),
    );
    const fees = db.all('SELECT * FROM ev_model_attempts ORDER BY attempt_id');
    const steps = db.all('SELECT * FROM ac_execution_steps ORDER BY execution_id,node_id,attempt_no');
    expect(CapabilityRevisionSchema.safeParse(historical.revision).success).toBe(false);
    expect(store.storedRevision(candidate)).toBeNull();
    expect(store.historicalRevision(candidate)).toEqual({ revision: historical.revision, digest: historical.digest });
    const permit = db.get<{ permit_id: string }>('SELECT permit_id FROM ev_training_permits WHERE capability_revision_id=?', candidate)!;
    expect(store.permit(permit.permit_id)?.revision).toBeNull();
    expect(await f.read(attempt.learningAttemptId)).toMatchObject({
      state: 'PREVIEW_READY',
      preview: {
        capabilityRevisionId: candidate,
        title: historical.revision.specification.title,
        output: { count: 1, aliases: ['e0'] },
      },
    });
    expect(db.get('SELECT manifest_json,manifest_digest FROM ev_capability_bodies WHERE candidate_id=?', candidate)).toEqual({
      manifest_json: historical.manifest,
      manifest_digest: historical.digest,
    });
    expect(() => db.run('UPDATE ev_capability_bodies SET manifest_json=? WHERE candidate_id=?', historical.manifest, candidate)).toThrow(
      'CAPABILITY_REVISION_IMMUTABLE',
    );
    expect(db.all('SELECT * FROM ev_model_attempts ORDER BY attempt_id')).toEqual(fees);
    expect(db.all('SELECT * FROM ac_execution_steps ORDER BY execution_id,node_id,attempt_no')).toEqual(steps);
    expect(db.all('PRAGMA foreign_key_check')).toEqual([]);
  });

  it('builds and trains from the exact selected Source without requiring or preserving its old global model grant', async () => {
    const f = await startCapabilityLearningHttpFixture(roots, cores);
    const problem = await f.create();
    const view = f.core.stack.autonomySetup.read();
    const envelope: AutonomyEnvelope = {
      version: 'autonomy-envelope-v1',
      sourceScope: { kind: 'SOURCE_SET', sourceIds: [problem.goalSourceId!] },
      agentRegistrationIds: [],
      models: [{ role: 'LLM', profileId: f.active.profileId, generation: f.active.generation, purposes: ['CAPABILITY_BUILD'] }],
      capabilityLearning: true,
      useQualifiedCapabilities: true,
      automaticActivation: false,
      publicSearchAuthorization: null,
      ...AUTONOMY_RECOMMENDED_BUDGET,
    };
    f.core.stack.autonomySetup.configure({
      commandId: randomUUID(),
      expectedRevision: view.revision,
      expectedProgrammeRevision: view.programmeRevision,
      mode: 'BOUNDED_AUTO',
      envelope,
    });
    expect(f.core.stack.dataLifecycle.dataUseGrant(f.remoteGrant.permissionId)?.state).toBe('revoked');
    const { attempt } = await f.learn(problem);
    await f.generate();
    await f.train();
    expect(f.requests).toHaveLength(1);
    expect(await f.read(attempt.learningAttemptId)).toMatchObject({ state: 'PREVIEW_READY' });
    const fee = f.core.stack.db.get<{ permission_id: string; permission_generation: number }>(
      'SELECT model_permission_id AS permission_id,model_permission_generation AS permission_generation FROM ev_learning_attempts',
    )!;
    expect(f.core.stack.dataLifecycle.dataUseGrant(fee.permission_id)).toMatchObject({
      state: 'granted',
      generation: fee.permission_generation,
      scope: { source: { mode: 'EXACT', value: problem.goalSourceId } },
    });
    expect(JSON.stringify(f.requests[0])).not.toContain('sourceIds');
  });

  it('runs HTTP→typed model→immutable revision→same Action→real child→read-only preview without production effects', async () => {
    const f = await startCapabilityLearningHttpFixture(roots, cores);
    const problem = await f.create();
    const { command, attempt } = await f.learn(problem);
    expect(JSON.parse((await f.post('/api/v1/improvements/capability-learning-attempts', command)).body).learningAttemptId).toBe(attempt.learningAttemptId);
    expect((await f.post('/api/v1/improvements/capability-learning-attempts', { ...command, requestId: randomUUID() })).status).toBe(409);
    expect((await f.post('/api/v1/improvements/capability-learning-attempts', { ...command, target: { ...command.target, kind: 'GAP_REF' } })).status).toBe(
      400,
    );
    expect((await f.post('/api/v1/improvements/capability-learning-attempts', { ...command, purpose: 'TRAIN' })).status).toBe(400);
    const db = f.core.stack.db;
    const protocol = db.get<{ evaluation_id: string; protocol_json: string }>('SELECT evaluation_id, protocol_json FROM ev_capability_protocols')!;
    expect(db.get('SELECT state, candidate_id FROM ev_evaluations')).toEqual({ state: 'PROPOSING', candidate_id: null });
    expect(db.get('SELECT gap_id, evaluation_id FROM ev_learning_attempts')).toMatchObject({ evaluation_id: protocol.evaluation_id });
    expect(db.get('SELECT count(*) AS count FROM ev_capability_cases')).toEqual({ count: 38 });
    expect(JSON.parse(protocol.protocol_json).budget).toMatchObject({ maxModelCalls: 181, dailyModelCalls: 8, minimumDays: 23 });
    await f.generate();
    expect(db.get('SELECT state, candidate_id FROM ev_evaluations')).toMatchObject({ state: 'QUEUED', candidate_id: expect.any(String) });
    const request = JSON.stringify(f.requests[0]);
    expect(f.requests[0]!.trainingExamples).toHaveLength(8);
    for (const hidden of db.all<{ case_id: string; input_json: string }>("SELECT case_id, input_json FROM ev_capability_cases WHERE split != 'TRAINING'")) {
      expect(request).not.toContain(hidden.case_id);
      expect(f.requests[0]!.trainingExamples.some((example) => example.inputJson === hidden.input_json)).toBe(false);
    }
    expect(request).not.toContain('generatorSeed');
    expect(request).not.toContain('bootstrapSeed');
    const action = db.get<{ execution_id: string }>("SELECT execution_id FROM ac_executions WHERE purpose = 'TRAIN'")!;
    expect(db.get('SELECT budget_attempts FROM ev_programme')).toEqual({ budget_attempts: 1 });
    expect(db.get('SELECT state, call_kind, input_tokens, output_tokens FROM ev_model_attempts')).toMatchObject({
      state: 'COMPLETED',
      call_kind: 'CAPABILITY_BUILD',
      input_tokens: 100,
      output_tokens: 40,
    });
    expect(() => db.run("UPDATE ev_capability_bodies SET manifest_json = '{}' WHERE content_state = 'AVAILABLE'")).toThrow();
    expect(f.requests[0]).toMatchObject({
      promptVersion: CAPABILITY_BUILD_PROMPT_VERSION,
      question: problem.question,
      evidence: [{ role: 'USER', quote: problem.question }],
    });
    await f.train();
    const detail = await f.read(attempt.learningAttemptId);
    expect(detail).toMatchObject({ state: 'PREVIEW_READY', qualification: 'UNQUALIFIED', preview: { output: { count: 1, aliases: ['e0'] } } });
    expect(db.get('SELECT state, purpose, output_source_id, outcome_state FROM ac_executions WHERE execution_id = ?', action.execution_id)).toEqual({
      state: 'SUCCEEDED',
      purpose: 'TRAIN',
      output_source_id: null,
      outcome_state: 'UNKNOWN',
    });
    expect(db.get('SELECT count(*) AS count FROM cg_problem_episodes')).toEqual({ count: 0 });
    expect(db.get("SELECT count(*) AS count FROM se_sources WHERE source_kind = 'CAPABILITY_OUTPUT'")).toEqual({ count: 0 });
    expect(db.all('PRAGMA foreign_key_check')).toEqual([]);
    expect(db.get<{ output_json: string }>('SELECT output_json FROM ev_training_artifacts WHERE node_id = 1')!.output_json).not.toContain(problem.question);
    expect(
      db.get<{ samples: number }>("SELECT json_extract(measurements_json,'$.resources.samples') AS samples FROM ev_training_artifacts WHERE node_id = 2")
        ?.samples,
    ).toBeGreaterThan(0);
    expect(
      (await f.post('/api/v1/capability-executions', { requestId: randomUUID(), problemId: problem.problemId, inputRefs: [], method: 'BASELINE' })).status,
    ).toBe(202);
  });

  it.each(['INSUFFICIENT_INPUT', 'NO_NEW_CAPABILITY'] as const)('preserves a structured %s response without making a training execution', async (kind) => {
    const f = await startCapabilityLearningHttpFixture(roots, cores, async () =>
      kind === 'INSUFFICIENT_INPUT'
        ? { kind, reason: 'Missing independent observation.', question: 'Which observations should be used?' }
        : { kind, reason: 'The existing method already suffices.' },
    );
    const { attempt } = await f.learn(await f.create());
    await f.generate();
    expect(await f.read(attempt.learningAttemptId)).toMatchObject({ state: 'REJECTED', reasonCode: kind });
    expect(f.core.stack.db.get('SELECT state FROM ev_evaluations')).toEqual({ state: kind === 'NO_NEW_CAPABILITY' ? 'NO_CANDIDATE' : 'INSUFFICIENT' });
    expect(f.core.stack.db.get('SELECT count(*) AS count FROM ac_executions')).toEqual({ count: 0 });
  });

  it('rejects an incorrect exact goal and a conflicting request without granting or generating another subject', async () => {
    const f = await startCapabilityLearningHttpFixture(roots, cores);
    const { command } = await f.learn(await f.create());
    const before = f.core.stack.db.get('SELECT count(*) AS count FROM dl_data_use_grants');
    expect(
      (await f.post('/api/v1/improvements/capability-learning-attempts', { ...command, target: { ...command.target, goalEvidenceRefs: [] } })).status,
    ).toBe(400);
    expect(
      (await f.post('/api/v1/improvements/capability-learning-attempts', { ...command, target: { ...command.target, problemId: randomUUID() } })).status,
    ).toBe(409);
    expect(f.core.stack.db.get('SELECT count(*) AS count FROM dl_data_use_grants')).toEqual(before);
  });

  it('retains an already accepted build after local revoke without starting a new training step', async () => {
    let resolve!: (result: unknown) => void;
    let sent!: () => void;
    const sending = new Promise<void>((done) => {
      sent = done;
    });
    const f = await startCapabilityLearningHttpFixture(roots, cores, async () => {
      sent();
      return new Promise((done) => {
        resolve = done;
      });
    });
    const { attempt } = await f.learn(await f.create());
    const building = f.generate();
    await sending;
    const permission = f.core.stack.db.get<{ permission_id: string }>('SELECT permission_id FROM ev_learning_attempts')!;
    f.core.stack.dataLifecycle.revokeGrant(permission.permission_id);
    resolve(syntheticCapabilityBuild());
    await building;
    expect(await f.read(attempt.learningAttemptId)).toMatchObject({ state: 'FAILED', reasonCode: 'CAPABILITY_LEARNING_PERMISSION_REQUIRED' });
    expect(f.core.stack.db.get('SELECT state FROM ev_evaluations')).toEqual({ state: 'INVALIDATED' });
    expect(f.core.stack.db.get('SELECT count(*) AS count FROM ev_capability_bodies')).toEqual({ count: 1 });
    expect(f.core.stack.db.get('SELECT count(*) AS count FROM ac_executions')).toEqual({ count: 0 });
  });

  it('blocks a revoked remote purpose before send and keeps the shared billing count at zero', async () => {
    const f = await startCapabilityLearningHttpFixture(roots, cores);
    await f.learn(await f.create());
    f.core.stack.dataLifecycle.revokeGrant(f.remoteGrant.permissionId);
    await expect(f.generate()).rejects.toThrow('CAPABILITY_BUILD_PERMISSION_REQUIRED');
    expect(f.requests).toHaveLength(0);
    expect(f.core.stack.db.get('SELECT budget_attempts FROM ev_programme')).toEqual({ budget_attempts: 0 });
  });

  it('cancels by revision, makes replay idempotent, and prevents a late model response from publishing a body', async () => {
    let resolve!: (result: unknown) => void;
    let sent!: () => void;
    const sending = new Promise<void>((done) => {
      sent = done;
    });
    const f = await startCapabilityLearningHttpFixture(roots, cores, async () => {
      sent();
      return new Promise((done) => {
        resolve = done;
      });
    });
    const { attempt } = await f.learn(await f.create());
    const building = f.generate();
    await sending;
    const path = `/api/v1/improvements/capability-learning-attempts/${attempt.learningAttemptId}/cancel`;
    expect((await f.post(path, { expectedRevision: attempt.revision + 1 })).status).toBe(409);
    expect((await f.post(path, { expectedRevision: attempt.revision })).status).toBe(200);
    expect((await f.post(path, { expectedRevision: attempt.revision })).status).toBe(200);
    resolve(syntheticCapabilityBuild());
    await expect(building).rejects.toThrow('CAPABILITY_BUILD_CLAIM_STALE');
    expect(f.core.stack.db.get('SELECT count(*) AS count FROM ev_capability_bodies')).toEqual({ count: 0 });
    expect(f.core.stack.db.get('SELECT state, input_tokens, output_tokens FROM ev_model_attempts')).toEqual({
      state: 'UNKNOWN',
      input_tokens: 100,
      output_tokens: 40,
    });
    expect(await f.read(attempt.learningAttemptId)).toMatchObject({ state: 'CANCELLED', preview: null });
  });

  it('clears body/artifact and invalidates the Action reference when a training source is deleted', async () => {
    const f = await startCapabilityLearningHttpFixture(roots, cores);
    const problem = await f.create();
    const { attempt } = await f.learn(problem);
    await f.generate();
    await f.train();
    const repository = new SqliteSourceEvidenceRepository(f.core.stack.db, new ReadModelStore(f.core.stack.db));
    expect(repository.markSourceDeletePending(problem.goalSourceId!, 1)).toBe(true);
    expect(await f.read(attempt.learningAttemptId)).toMatchObject({ preview: null, explanation: null });
    expect(f.core.stack.capabilityLearning.applySourceDeletion({ sourceId: problem.goalSourceId! })).toBe(false);
    expect(f.core.stack.capabilityLearning.applySourceDeletion({ sourceId: problem.goalSourceId! })).toBe(true);
    expect(await f.read(attempt.learningAttemptId)).toMatchObject({ state: 'INVALIDATED', preview: null });
    expect(f.core.stack.db.get('SELECT manifest_json, content_state FROM ev_capability_bodies')).toEqual({ manifest_json: null, content_state: 'CLEARED' });
    expect(f.core.stack.db.get('SELECT count(*) AS count FROM ev_training_artifacts')).toEqual({ count: 0 });
    expect(f.core.stack.db.get('SELECT state, output_artifact_ref FROM ac_executions')).toEqual({ state: 'INVALIDATED', output_artifact_ref: null });
    expect(f.core.stack.db.all('PRAGMA foreign_key_check')).toEqual([]);
  });
  it('tracks actual generated Source ancestors and clears the trained body when an ancestor is deleted', async () => {
    const f = await startCapabilityLearningHttpFixture(roots, cores);
    const first = await f.create();
    f.core.stack.dataLifecycle.grantUse({
      useKind: 'MODEL_PROCESSING',
      userId: f.core.stack.userControl.getState().userId,
      scope: exactDataUseScope({
        processingLocation: 'REMOTE',
        provider: f.active.profileId,
        profileGeneration: f.active.generation,
        modelRole: 'LLM',
        modelPurpose: 'PROBLEM_ANALYSIS',
        destinationFingerprint: f.active.destinationFingerprint,
      }),
    });
    const accepted = await f.post('/api/v1/capability-executions', { requestId: randomUUID(), problemId: first.problemId, inputRefs: [], method: 'BASELINE' });
    expect(accepted.status).toBe(202);
    const executionId = JSON.parse(accepted.body).executionId as string;
    for (let pass = 0; pass < 6; pass += 1) await f.core.stack.durableWorkRunner.runDueNow({ lanes: ['MAINTENANCE', 'MODEL'] });
    const output = f.core.stack.capabilityCommands.readStatus('WORKSHOP', executionId)!.output!;
    const second = await f.create([{ sourceId: output.sourceId, sourceRevisionId: output.sourceRevisionId, evidenceSpanId: output.evidenceSpanId }]);
    const { attempt } = await f.learn(second);
    await f.generate();
    await f.train();
    expect(await f.read(attempt.learningAttemptId)).toMatchObject({ state: 'PREVIEW_READY' });
    expect(
      f.core.stack.db.get(
        'SELECT 1 AS linked FROM ev_learning_source_refs WHERE learning_attempt_id = ? AND source_id = ?',
        attempt.learningAttemptId,
        first.goalSourceId!,
      ),
    ).toEqual({ linked: 1 });
    f.core.stack.sourceDeletionCommands.request({ sourceId: first.goalSourceId!, expectedSourceGeneration: 1 });
    expect(await f.read(attempt.learningAttemptId)).toMatchObject({ preview: null });
    for (let pass = 0; pass < 20; pass += 1) await f.core.stack.durableWorkRunner.runDueNow({ lanes: ['MAINTENANCE'] });
    expect(await f.read(attempt.learningAttemptId)).toMatchObject({ state: 'INVALIDATED', preview: null, explanation: null });
    expect(f.core.stack.db.get('SELECT manifest_json, content_state FROM ev_capability_bodies')).toEqual({ manifest_json: null, content_state: 'CLEARED' });
    expect(f.core.stack.db.get('SELECT count(*) AS count FROM ev_training_artifacts')).toEqual({ count: 0 });
    expect(f.core.stack.db.all('PRAGMA foreign_key_check')).toEqual([]);
  });

  it('stops a running training child through the same cancellation owner and blocks its late artifact', async () => {
    const f = await startCapabilityLearningHttpFixture(roots, cores, async () => syntheticCapabilityBuild('function transform(input) { while (true) {} }'));
    const { attempt } = await f.learn(await f.create());
    await f.generate();
    const work = f.core.stack.action.work('MAINTENANCE');
    const first = work.claimDue(Date.now(), 1)[0]!;
    await work.executeClaim(first, new AbortController().signal);
    const compute = work.claimDue(Date.now(), 1)[0]!;
    const running = work.executeClaim(compute, new AbortController().signal);
    const interrupted = expect(running).rejects.toThrow('ACTION_CLAIM_STALE');
    await new Promise((resolve) => setTimeout(resolve, 50));
    f.core.stack.capabilityLearning.cancel(attempt.learningAttemptId, f.core.stack.capabilityLearning.read(attempt.learningAttemptId)!.revision);
    await interrupted;
    expect(await f.read(attempt.learningAttemptId)).toMatchObject({ state: 'CANCELLED', preview: null });
    expect(work.claimDue(Date.now(), 1)).toEqual([]);
    expect(f.core.stack.db.get('SELECT count(*) AS count FROM ev_training_artifacts WHERE node_id = 2')).toEqual({ count: 0 });
  });

  it('reclaims expired preview bodies through bounded existing owner work and immediately hides expired output', async () => {
    const f = await startCapabilityLearningHttpFixture(roots, cores);
    const { attempt } = await f.learn(await f.create());
    await f.generate();
    await f.train();
    f.core.stack.db.run('UPDATE ev_candidates SET proposal_expires_at_ms = created_at_ms + 1');
    expect(await f.read(attempt.learningAttemptId)).toMatchObject({ preview: null });
    expect(f.core.stack.capabilityLearning.claimDue(Date.now(), 1)).toEqual([]);
    expect(await f.read(attempt.learningAttemptId)).toMatchObject({ state: 'INVALIDATED', preview: null });
    expect(f.core.stack.db.get('SELECT content_state FROM ev_capability_bodies')).toEqual({ content_state: 'CLEARED' });
    expect(f.core.stack.db.get('SELECT count(*) AS count FROM ev_training_artifacts')).toEqual({ count: 0 });
    expect(f.core.stack.db.all('PRAGMA foreign_key_check')).toEqual([]);
  });
});
