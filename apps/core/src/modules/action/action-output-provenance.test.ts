import { randomUUID } from 'node:crypto';
import { rmSync } from 'node:fs';
import { afterEach, expect, it, vi } from 'vitest';
import { CapabilityStatusSchema } from '../../adapters/loopback-http/contracts/capability.js';
import { SqliteActionExecutionStore } from '../../adapters/sqlite/action-execution-store.js';
import type { RunningCore } from '../../composition/root.js';
import { ReadModelStore } from '../../support/read-models/read-model-store.js';
import { startCapabilityLearningHttpFixture, syntheticCapabilityBuild } from '../../test-support/capability-learning-http-fixture.js';
import { loopbackHttp } from '../../test-support/core-start-fixture.js';
import { exactDataUseScope } from '../data-lifecycle/data-lifecycle-contract.js';
import { CapabilityRevisionSchema } from '../evolution/capability-revision.js';
import { AnalysisResultSchema, methodAnalysisResult, readAnalysisResult, renderAgentAnalysis } from './analysis-result.js';

const roots: string[] = [],
  cores: RunningCore[] = [];
const { SourceCapabilityOutput: ProductionOutput } = await import('../../../dist/modules/source-evidence/source-capability-output.js');
const { QuickJsCapabilityRuntime: ProductionRuntime } = await import('../../../dist/adapters/capability-runtime/quickjs-runtime.js');
afterEach(async () => {
  vi.restoreAllMocks();
  for (const core of cores.splice(0).reverse()) await core.close();
  for (const root of roots.splice(0).reverse()) rmSync(root, { recursive: true, force: true });
});

async function fixture(kinds: readonly ('infer' | 'compute' | 'select_context')[], path: 'chain' | 'unrelated' | 'skipped' = 'chain') {
  const f = await startCapabilityLearningHttpFixture(
    roots,
    cores,
    async () => {
      const base = syntheticCapabilityBuild(
        `function transform(input) {
          if (input.evidence) return {count:input.evidence.length,aliases:input.evidence.map(item=>item.alias)};
          return input.count === undefined ? {count:0,aliases:[]} : input;
        }`,
      );
      return {
        ...base,
        specification: {
          ...base.specification,
          programs: kinds.includes('compute') ? base.specification.programs : [],
          workflow: [
            { nodeId: 1, kind: 'read_evidence', next: 2 },
            ...kinds.map((kind, index) => ({
              nodeId: index + 2,
              kind,
              input: { nodeId: index + 1 },
              ...(kind === 'select_context'
                ? {}
                : {
                    outputSchemaJson: base.specification.outputSchemaJson,
                    ...(kind === 'compute' ? { programId: 'count_evidence' } : { instruction: 'Return a synthetic unverified count hypothesis.' }),
                  }),
              next: index + 3,
              ...(path === 'skipped' && index === 0 ? { branch: { path: '/count', equals: 1, next: 4 } } : {}),
            })),
            { nodeId: kinds.length + 2, kind: 'emit_result', input: { nodeId: path === 'chain' ? kinds.length + 1 : 2 }, next: null },
          ],
        },
      };
    },
    undefined,
    undefined,
    async (request) => {
      const input = JSON.parse(request.inputJson) as { evidence?: { alias: string }[]; count?: number; aliases?: string[] };
      return input.evidence === undefined ? input : { count: input.evidence.length, aliases: input.evidence.map((item) => item.alias) };
    },
  );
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
  const { attempt } = await f.learn(await f.create(), randomUUID(), 90);
  await f.generate();
  await f.train();
  const db = f.core.stack.db;
  const row = db.get<{ candidate_id: string; evaluation_id: string }>(
    'SELECT candidate_id,evaluation_id FROM ev_learning_attempts WHERE learning_attempt_id = ?',
    attempt.learningAttemptId,
  )!;
  // Qualification is an engineering fixture, not evidence of natural model quality or task success.
  db.run(
    "UPDATE ev_evaluations SET state = 'PASS',result_json = ? WHERE evaluation_id = ?",
    JSON.stringify({ state: 'QUALIFIED', reasonCode: 'SYNTHETIC_ACTION_OUTPUT_PROVENANCE' }),
    row.evaluation_id,
  );
  const activation = await f.post(`/api/v1/improvements/capabilities/${row.candidate_id}/activate`, {
    commandId: randomUUID(),
    evaluationId: row.evaluation_id,
    expectedSlotRevision: 0,
    expectedUcChoiceRevision: 0,
  });
  expect(activation.status, activation.body).toBe(200);
  const problem = await f.create();
  const accepted = await f.post('/api/v1/capability-executions', {
    requestId: randomUUID(),
    problemId: problem.problemId,
    inputRefs: [],
    method: JSON.parse(activation.body).capabilityId,
  });
  expect(accepted.status, accepted.body).toBe(202);
  const executionId = (JSON.parse(accepted.body) as { executionId: string }).executionId;
  const step = async () => {
    for (const lane of ['MAINTENANCE', 'MODEL'] as const) {
      const work = f.core.stack.action.work(lane),
        claim = work.claimDue(Date.now(), 1)[0];
      if (claim === undefined) continue;
      expect(claim.workId).toBe(executionId);
      await work.executeClaim(claim, new AbortController().signal);
      return;
    }
    throw new Error('Missing output provenance claim');
  };
  return { ...f, db, executionId, step, status: () => CapabilityStatusSchema.parse(f.core.stack.capabilityCommands.readStatus('WORKSHOP', executionId)) };
}

it.each([['infer'], ['compute'], ['compute', 'infer'], ['infer', 'compute']] as const)(
  'persists the actual terminal producer for %j through Source, status and Agent rendering',
  async (...kinds) => {
    const f = await fixture(kinds);
    for (let index = 0; index < kinds.length + 2; index += 1) await f.step();
    const status = f.status();
    expect(status).toMatchObject({ state: 'SUCCEEDED', outcomeState: 'UNKNOWN', output: { role: 'AGENT_GENERATED' } });
    expect(status.steps.map((step) => step.kind)).toEqual(['read_evidence', ...kinds, 'emit_result']);
    const expectedKind = kinds.at(-1) === 'infer' ? 'HYPOTHESIS' : 'COMPUTED';
    expect(status.analysisResult!.claims[0]).toMatchObject({
      kind: expectedKind,
      computationStepRef: expectedKind === 'COMPUTED' ? `${f.executionId}:${kinds.length + 1}:1` : null,
    });
    const source = f.core.stack.sourceEvidence.read({ mode: 'EXACT_SPANS', purpose: 'USER_INSPECTION', evidenceSpanIds: [status.output!.evidenceSpanId] });
    expect(readAnalysisResult(source.spans[0]!.quote)).toEqual(status.analysisResult);
    const result = status.analysisResult!;
    expect(result.claims[0]!.text).toContain('not independently verified');
    expect(result.claims[0]!.conditions).toContain('Synthetic mechanism validation');
    expect(result.limits).toContain('Production qualification');
    if (kinds[0] === 'infer' && expectedKind === 'COMPUTED') {
      expect(result.claims[0]!.conditions.join(' ')).toContain('unverified inference');
      expect(result.limits.join(' ')).toContain('unverified inference');
    }
    expect(renderAgentAnalysis(result).text).toContain(`${expectedKind}:`);
    expect(f.db.get('SELECT COUNT(*) AS n FROM se_capability_output_receipts WHERE execution_id = ?', f.executionId)).toEqual({ n: 1 });
    expect(f.db.get('SELECT COUNT(*) AS n FROM ac_model_attempts WHERE execution_id = ?', f.executionId)).toEqual({
      n: kinds.filter((kind) => kind === 'infer').length,
    });
    expect(f.db.all('PRAGMA foreign_key_check')).toEqual([]);
  },
  30_000,
);

it('validates constructed learned output before it can leave the producer', async () => {
  const f = await fixture(['compute']);
  const store = new SqliteActionExecutionStore(f.db, new ReadModelStore(f.db));
  const frozen = store.frozen(f.executionId)!;
  const body = f.db.get<{ manifest_json: string }>('SELECT manifest_json FROM ev_capability_bodies WHERE candidate_id = ?', frozen.capabilityRevisionId)!;
  const revision = CapabilityRevisionSchema.parse(JSON.parse(body.manifest_json));
  const provenance = { kind: 'COMPUTED', computationStepRef: `${f.executionId}:2:1`, unverifiedInferenceInput: false } as const;
  const output = { count: 1, aliases: ['e0'] };
  const constructed = methodAnalysisResult(output, revision, frozen, provenance);
  expect(AnalysisResultSchema.parse(constructed)).toEqual(constructed);
  expect(() => methodAnalysisResult(output, revision, { ...frozen, executionId: 'invalid-id' }, provenance)).toThrow();
  expect(() => methodAnalysisResult(output, revision, frozen, { ...provenance, computationStepRef: 'x'.repeat(161) })).toThrow();
  const currentRefs = Array.from({ length: 23 }, () => ({
    ...frozen.currentRefs[0]!,
    sourceId: randomUUID(),
    sourceRevisionId: randomUUID(),
    evidenceSpanId: randomUUID(),
  }));
  expect(() => methodAnalysisResult(output, revision, { ...frozen, currentRefs }, provenance)).toThrow();
  expect(f.db.all('PRAGMA foreign_key_check')).toEqual([]);
});

it('checks the frozen digest against the verified historical body before displaying its learned output', async () => {
  const f = await fixture(['compute']);
  for (let index = 0; index < 3; index += 1) await f.step();
  const original = f.status();
  expect(original.output).not.toBeNull();
  const stored = f.db.get<{ method_digest: string; capability_revision_id: string }>(
    'SELECT method_digest, capability_revision_id FROM ac_executions WHERE execution_id=?',
    f.executionId,
  )!;
  const bodies = f.db.all('SELECT candidate_id,manifest_json,manifest_digest FROM ev_capability_bodies ORDER BY candidate_id');
  // Corrupt only this synthetic completed execution's frozen reference, leaving the valid immutable body intact.
  f.db.run('UPDATE ac_executions SET method_digest=? WHERE execution_id=?', '0'.repeat(64), f.executionId);
  try {
    expect(f.status()).toMatchObject({ state: 'SUCCEEDED', output: null, analysisResult: null });
  } finally {
    f.db.run('UPDATE ac_executions SET method_digest=? WHERE execution_id=?', stored.method_digest, f.executionId);
  }
  expect(f.status()).toEqual(original);
  const body = f.db.get<{ manifest_json: string }>('SELECT manifest_json FROM ev_capability_bodies WHERE candidate_id=?', stored.capability_revision_id)!;
  const revision = JSON.parse(body.manifest_json) as { createdAtMs: number };
  const corruptedBody = JSON.stringify({ ...revision, createdAtMs: revision.createdAtMs + 1 });
  expect(() => f.db.run('UPDATE ev_capability_bodies SET manifest_json=? WHERE candidate_id=?', corruptedBody, stored.capability_revision_id)).toThrow(
    'CAPABILITY_REVISION_IMMUTABLE',
  );
  const originalGet = f.db.get.bind(f.db);
  let corruptReads = 0;
  // Inject corruption at the one body read; never disable the immutable-row trigger.
  const read = vi.spyOn(f.db, 'get').mockImplementation(<T>(...parameters: Parameters<typeof f.db.get>): T | undefined => {
    const row = originalGet<T>(...parameters);
    if (
      parameters[0] === "SELECT manifest_json, manifest_digest FROM ev_capability_bodies WHERE candidate_id = ? AND content_state = 'AVAILABLE'" &&
      parameters[1] === stored.capability_revision_id &&
      row !== undefined
    ) {
      corruptReads += 1;
      return { ...row, manifest_json: corruptedBody };
    }
    return row;
  });
  try {
    const unverified = f.status();
    expect(unverified.output).not.toBeNull();
    expect(unverified.analysisResult!.claims[0]).toMatchObject({ kind: 'UNKNOWN', computationStepRef: null });
    expect(corruptReads).toBe(1);
  } finally {
    read.mockRestore();
  }
  expect(f.status()).toEqual(original);
  expect(f.db.all('SELECT candidate_id,manifest_json,manifest_digest FROM ev_capability_bodies ORDER BY candidate_id')).toEqual(bodies);
});

it.each(['missing input receipt', 'foreign input receipt', 'missing computation receipt', 'missing inference receipt'] as const)(
  'keeps a valid final output UNKNOWN with %s',
  async (fault) => {
    const f = await fixture(fault === 'missing inference receipt' ? ['infer', 'compute'] : ['compute']);
    const steps = fault === 'missing inference receipt' ? 3 : 2;
    for (let index = 0; index < steps; index += 1) await f.step();
    if (fault === 'missing input receipt') f.db.run('DELETE FROM ac_execution_steps WHERE execution_id = ? AND node_id = 1', f.executionId);
    if (fault === 'foreign input receipt')
      f.db.run("UPDATE ac_execution_steps SET result_ref = 'foreign:1:1' WHERE execution_id = ? AND node_id = 1", f.executionId);
    if (fault === 'missing computation receipt')
      f.db.run('UPDATE ac_execution_steps SET compute_elapsed_ms = NULL WHERE execution_id = ? AND node_id = 2', f.executionId);
    if (fault === 'missing inference receipt')
      f.db.run('UPDATE ac_execution_steps SET effect_ref = NULL WHERE execution_id = ? AND node_id = 2', f.executionId);
    const charged = () =>
      f.db.get<{ ms: number }>(
        `SELECT SUM(COALESCE(compute_elapsed_ms,reserved_compute_ms,0)+guard_charged_compute_ms+
         COALESCE(guard_reserved_compute_ms,0)) AS ms FROM ac_execution_steps WHERE execution_id=?`,
        f.executionId,
      )!.ms;
    const beforeEmit = charged();
    if (fault === 'missing computation receipt') expect(beforeEmit).toBe(10_000);
    const runtime = vi.spyOn(ProductionRuntime.prototype, 'execute');
    await f.step();
    if (fault === 'missing input receipt') {
      expect(runtime.mock.calls.map(([request]) => request.purpose)).toEqual(['GUARD']);
      expect(charged()).toBeGreaterThan(beforeEmit);
    } else {
      expect(runtime).not.toHaveBeenCalled();
      expect(charged()).toBe(beforeEmit);
    }
    const status = f.status();
    expect(status.state).toBe('SUCCEEDED');
    expect(status.analysisResult!.claims[0]).toMatchObject({ kind: 'UNKNOWN', computationStepRef: null });
    expect(status.analysisResult!.limits.join(' ')).toContain('cannot be reconstructed');
    const source = f.core.stack.sourceEvidence.read({ mode: 'EXACT_SPANS', purpose: 'USER_INSPECTION', evidenceSpanIds: [status.output!.evidenceSpanId] });
    expect(readAnalysisResult(source.spans[0]!.quote)).toEqual(status.analysisResult);
    expect(f.db.all('PRAGMA foreign_key_check')).toEqual([]);
  },
  30_000,
);

it('rejects a missing guard PASS at the computation limit before running or publishing output', async () => {
  const f = await fixture(['compute']);
  await f.step();
  await f.step();
  f.db.run('DELETE FROM ac_execution_steps WHERE execution_id = ? AND node_id = 1', f.executionId);
  f.db.run('UPDATE ac_execution_steps SET compute_elapsed_ms = 10000 WHERE execution_id = ? AND node_id = 2', f.executionId);
  const runtime = vi.spyOn(ProductionRuntime.prototype, 'execute');
  await f.core.stack.durableWorkRunner.runDueNow({ lanes: ['MAINTENANCE'] });
  expect(runtime).not.toHaveBeenCalled();
  expect(f.status()).toMatchObject({ state: 'FAILED', failureCode: 'ACTION_COMPUTATION_BUDGET_EXHAUSTED', output: null, analysisResult: null });
  expect(f.db.get('SELECT COUNT(*) AS n FROM se_capability_output_receipts WHERE execution_id = ?', f.executionId)).toEqual({ n: 0 });
  expect(f.db.all('PRAGMA foreign_key_check')).toEqual([]);
}, 30_000);

it.each(['result_json = NULL', 'result_ref = NULL', `result_json = '{}'`, `result_json = '{"count":1,"aliases":["foreign"]}'`])(
  'retains the original terminal failure for invalid direct output: %s',
  async (assignment) => {
    const f = await fixture(['compute']);
    await f.step();
    await f.step();
    f.db.run(`UPDATE ac_execution_steps SET ${assignment} WHERE execution_id = ? AND node_id = 2`, f.executionId);
    await f.core.stack.durableWorkRunner.runDueNow({ lanes: ['MAINTENANCE'] });
    expect(f.status()).toMatchObject({ state: 'FAILED', failureCode: 'ACTION_METHOD_OUTPUT_INVALID', output: null, analysisResult: null });
    expect(f.db.get('SELECT COUNT(*) AS n FROM se_capability_output_receipts WHERE execution_id = ?', f.executionId)).toEqual({ n: 0 });
  },
  30_000,
);

it('binds computation to the successful retry without treating the failed attempt as its producer', async () => {
  const f = await fixture(['compute']);
  await f.step();
  const compute = vi.spyOn(ProductionRuntime.prototype, 'execute').mockResolvedValueOnce({ status: 'FAILED', code: 'CHILD_FAILED', elapsedMs: 1 });
  await f.step();
  await f.step();
  await f.step();
  expect(compute).toHaveBeenCalledTimes(2);
  expect(f.status().analysisResult!.claims[0]).toMatchObject({ kind: 'COMPUTED', computationStepRef: `${f.executionId}:2:2` });
  expect(f.db.all('SELECT attempt_no,state FROM ac_execution_steps WHERE execution_id = ? AND node_id = 2 ORDER BY attempt_no', f.executionId)).toEqual([
    { attempt_no: 1, state: 'FAILED' },
    { attempt_no: 2, state: 'RESULT_COMMITTED' },
  ]);
}, 30_000);

it.each(['unrelated', 'skipped'] as const)(
  'follows the emitted input rather than the highest or %s inference node',
  async (path) => {
    const f = await fixture(['compute', 'infer'], path);
    for (let index = 0; index < (path === 'skipped' ? 3 : 4); index += 1) await f.step();
    const result = f.status().analysisResult!;
    expect(result.claims[0]).toMatchObject({ kind: 'COMPUTED', computationStepRef: `${f.executionId}:2:1` });
    expect(result.claims[0]!.conditions.join(' ')).not.toContain('unverified inference');
    expect(f.db.get('SELECT COUNT(*) AS n FROM ac_model_attempts WHERE execution_id = ?', f.executionId)).toEqual({ n: path === 'skipped' ? 0 : 1 });
  },
  30_000,
);

it('does not treat an inference used to request fresh Context as the data input of a later computation', async () => {
  const f = await fixture(['infer', 'select_context', 'compute']);
  for (let index = 0; index < 5; index += 1) await f.step();
  const result = f.status().analysisResult!;
  expect(result.claims[0]).toMatchObject({ kind: 'COMPUTED', computationStepRef: `${f.executionId}:4:1` });
  expect(result.claims[0]!.conditions.join(' ')).not.toContain('unverified inference');
  expect(result.methodResult!.output).toEqual({ count: 0, aliases: [] });
}, 30_000);

it('reads learned producer receipts with the existing bounded step presentation instead of querying each dependency again', async () => {
  const f = await fixture(['infer', 'compute']);
  for (let index = 0; index < 4; index += 1) await f.step();
  const get = vi.spyOn(f.db, 'get'),
    all = vi.spyOn(f.db, 'all');
  const result = f.status().analysisResult!;
  expect(result.claims[0]).toMatchObject({ kind: 'COMPUTED', computationStepRef: `${f.executionId}:3:1` });
  expect(result.claims[0]!.conditions.join(' ')).toContain('unverified inference');
  const perNodeReads = get.mock.calls.filter(([sql]) => sql.includes('FROM ac_execution_steps AS step') && sql.includes('inference_committed'));
  expect(perNodeReads).toHaveLength(0);
  expect(all.mock.calls.filter(([sql]) => sql.includes('FROM ac_execution_steps'))).toHaveLength(1);
}, 30_000);

it('interprets an immutable historical infer body in status and HTTP without rewriting its Source or hash', async () => {
  const f = await fixture(['infer']);
  await f.step();
  await f.step();
  const record = ProductionOutput.prototype.record;
  // Seed the exact pre-repair persisted format through its real Source owner, only in this isolated fixture.
  vi.spyOn(ProductionOutput.prototype, 'record').mockImplementationOnce(function (this: InstanceType<typeof ProductionOutput>, input) {
    const legacy = readAnalysisResult(input.text)!;
    legacy.claims[0]!.kind = 'COMPUTED';
    legacy.claims[0]!.computationStepRef = `${f.executionId}:2`;
    return record.call(this, { ...input, text: JSON.stringify(legacy) });
  });
  await f.step();
  const status = f.status();
  const read = () => f.core.stack.sourceEvidence.read({ mode: 'EXACT_SPANS', purpose: 'USER_INSPECTION', evidenceSpanIds: [status.output!.evidenceSpanId] });
  const before = read();
  expect(readAnalysisResult(before.spans[0]!.quote)!.claims[0]).toMatchObject({ kind: 'COMPUTED', computationStepRef: `${f.executionId}:2` });
  expect(status.analysisResult!.claims[0]).toMatchObject({ kind: 'HYPOTHESIS', computationStepRef: null });
  const response = await loopbackHttp({ port: f.core.port, path: `/api/v1/capability-executions/${f.executionId}`, headers: f.readHeaders });
  expect(response.status, response.body).toBe(200);
  expect(CapabilityStatusSchema.parse(JSON.parse(response.body)).analysisResult).toEqual(status.analysisResult);
  f.db.run('UPDATE ac_execution_steps SET effect_ref = NULL WHERE execution_id = ? AND node_id = 2', f.executionId);
  expect(f.status().analysisResult!.claims[0]).toMatchObject({ kind: 'UNKNOWN', computationStepRef: null });
  expect(read()).toEqual(before);
}, 30_000);
