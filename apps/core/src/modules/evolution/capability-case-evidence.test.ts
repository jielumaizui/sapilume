import { capabilityRuntimePlatformSupported } from '../../adapters/capability-runtime/quickjs-runtime.js';
import { randomUUID } from 'node:crypto';
import { rmSync } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import type { RunningCore } from '../../composition/root.js';
import { startCapabilityLearningHttpFixture } from '../../test-support/capability-learning-http-fixture.js';
import { SqliteEvolutionRepository } from '../../adapters/sqlite/evolution-repository.js';
import { SqliteCapabilityLearningStore } from '../../adapters/sqlite/capability-learning-store.js';
import { SqliteActionExecutionStore } from '../../adapters/sqlite/action-execution-store.js';
import { SqliteConfigurationRepository } from '../../adapters/sqlite/configuration-repository.js';
import { EvolutionConfiguration } from './evolution-configuration.js';
import { CapabilityProtocolSchema, type CapabilityCase } from './capability-evaluation-protocol.js';
import { generateChangeAnalysisCases } from './change-analysis-cases.js';
import { exactDataUseScope } from '../data-lifecycle/data-lifecycle-contract.js';
import { ProblemThreadSchema } from '../../adapters/loopback-http/contracts/capability.js';
import { readCapabilityCaseInput } from './capability-case-evidence.js';
import { AUTONOMY_RECOMMENDED_BUDGET } from '../user-control/autonomy-envelope.js';

const roots: string[] = [],
  cores: RunningCore[] = [];
afterEach(async () => {
  for (const core of cores.splice(0).reverse()) await core.close();
  for (const root of roots.splice(0).reverse()) rmSync(root, { recursive: true, force: true });
});
type Fixture = Awaited<ReturnType<typeof startCapabilityLearningHttpFixture>>;
async function source(f: Fixture, quote: string) {
  const response = await f.post('/api/v1/problems', { requestId: randomUUID(), question: quote, sourceRefs: [] });
  expect(response.status).toBe(201);
  const problem = ProblemThreadSchema.parse(JSON.parse(response.body));
  return { sourceId: problem.goalSourceId!, sourceRevisionId: problem.goalSourceRevisionId!, evidenceSpanId: problem.goalEvidenceSpanId! };
}

/** A trusted fixture freezes real SE references before invoking the actual production builder and executor. */
async function prepare(f: Fixture, corruptHiddenLabel = false) {
  const { attempt } = await f.learn(await f.create()),
    db = f.core.stack.db;
  const template = CapabilityProtocolSchema.parse(
    JSON.parse(db.get<{ protocol_json: string }>('SELECT protocol_json FROM ev_capability_protocols')!.protocol_json),
  );
  const settings = new EvolutionConfiguration(new SqliteConfigurationRepository(db));
  const repository = new SqliteEvolutionRepository(db, settings, f.core.stack.sourceEvidence);
  const store = new SqliteCapabilityLearningStore(
    db,
    repository,
    new SqliteActionExecutionStore(db, f.core.stack.readModelStore, () => settings.read().canLearn),
  );
  const previous = store.find(attempt.learningAttemptId)!;
  f.core.stack.capabilityLearning.cancel(attempt.learningAttemptId, attempt.revision);
  for (let quantum = 0; quantum < 5; quantum += 1) f.core.stack.capabilityLearning.claimDue(Date.now(), 1);
  // Reuse the seed to exercise exclusion of previously frozen roots deterministically.
  const protocol = { ...template, evaluationId: randomUUID(), gapId: randomUUID() };
  const cases = [...generateChangeAnalysisCases(protocol, (root) => repository.capabilityCaseGroupSeen(protocol.datasetId, root))];
  const targets = [cases.findIndex((item) => item.split === 'TRAINING'), cases.findIndex((item) => item.split === 'VERIFICATION')];
  const real: { input: Awaited<ReturnType<typeof source>>; label: Awaited<ReturnType<typeof source>>; item: CapabilityCase }[] = [];
  for (const [position, index] of targets.entries()) {
    const item = cases[index]!;
    if (item.input.kind !== 'SYNTHETIC_PAYLOAD') throw new Error('synthetic fixture expected');
    const input = await source(f, item.input.inputJson);
    const oracle = JSON.parse(item.input.oracleJson) as { groups: { group: string }[] };
    oracle.groups[0]!.group = position === 0 ? 'TRAIN_LABEL_ONLY' : 'HIDDEN_LABEL_ONLY';
    const label = await source(f, position === 1 && corruptHiddenLabel ? 'unavailable independent label' : JSON.stringify(oracle));
    cases[index] = { ...item, input: { kind: 'SOURCE_EVIDENCE_REF', inputRefs: [input], lineageRefs: [], labelRef: label, cutAtMs: Date.now() } };
    real.push({ input, label, item: cases[index]! });
  }
  protocol.createdAtMs = Date.now();
  protocol.validUntilMs = protocol.createdAtMs + 30 * 86400000;
  repository.saveCapabilityGap(
    {
      ...repository.capabilityGap(previous.userId, previous.gapId!)!,
      gapId: protocol.gapId,
      revision: 1,
      generation: 1,
      candidateCount: 0,
      state: 'READY',
      createdAtMs: protocol.createdAtMs,
      updatedAtMs: protocol.createdAtMs,
    },
    0,
  );
  repository.freezeCapabilityProtocol({ programmeId: previous.programmeId, protocol, cases });
  const id = randomUUID();
  const permission = f.core.stack.dataLifecycle.grantUse({
    useKind: 'EVOLUTION_ANALYSIS',
    userId: previous.userId,
    scope: exactDataUseScope({ operation: id, source: previous.inputCutDigest }),
  });
  if (previous.methodRef === null) throw new Error('test parent has no pinned learning method');
  store.accept({
    ...previous,
    methodRef: previous.methodRef,
    learningAttemptId: id,
    rootLearningAttemptId: id,
    authorizationOperationId: id,
    gapGeneration: protocol.gapGeneration,
    gapId: protocol.gapId,
    evaluationId: protocol.evaluationId,
    requestId: randomUUID(),
    permissionId: permission.permissionId,
    permissionGeneration: permission.generation,
    createdAtMs: Date.now(),
  });
  return { db, repository, protocol, cases, real, id, lineageRefs: previous.lineageRefs };
}

describe.runIf(capabilityRuntimePlatformSupported)('protected native SE case reads', () => {
  it('pins every actual Source grant and invalidates on training-feedback revocation without exposing heldout sources', async () => {
    const f = await startCapabilityLearningHttpFixture(roots, cores),
      p = await prepare(f);
    const setup = f.core.stack.autonomySetup.read();
    f.core.stack.autonomySetup.configure({
      commandId: randomUUID(),
      expectedRevision: setup.revision,
      expectedProgrammeRevision: setup.programmeRevision,
      mode: 'BOUNDED_AUTO',
      envelope: {
        version: 'autonomy-envelope-v1',
        sourceScope: {
          kind: 'SOURCE_SET',
          sourceIds: [...new Set([...p.lineageRefs.map((ref) => ref.sourceId), ...p.real.flatMap((item) => [item.input.sourceId, item.label.sourceId])])],
        },
        agentRegistrationIds: [],
        models: [{ role: 'LLM', profileId: f.active.profileId, generation: f.active.generation, purposes: ['CAPABILITY_BUILD'] }],
        capabilityLearning: true,
        useQualifiedCapabilities: true,
        automaticActivation: true,
        publicSearchAuthorization: null,
        ...AUTONOMY_RECOMMENDED_BUDGET,
      },
    });
    await f.generate();
    await f.train();
    const grants = f.core.stack.dataLifecycle.listCurrentGrantedGrants('MODEL_PROCESSING', f.core.stack.userControl.getState().userId);
    const actual = [...new Set([...p.lineageRefs.map((ref) => ref.sourceId), p.real[0]!.input.sourceId, p.real[0]!.label.sourceId])];
    const expected = grants.filter((grant) => grant.scope.source.mode === 'EXACT' && actual.includes(grant.scope.source.value));
    const pinned = p.db.all<{ ref_id: string }>(
      "SELECT ref_id FROM ev_dependencies WHERE evaluation_id = ? AND owner = 'DL' AND ref_kind = 'GRANT'",
      p.protocol.evaluationId,
    );
    for (const grant of expected) expect(pinned.map((item) => item.ref_id)).toContain(grant.permissionId);
    for (const grant of grants.filter(
      (grant) => grant.scope.source.mode === 'EXACT' && [p.real[1]!.input.sourceId, p.real[1]!.label.sourceId].includes(grant.scope.source.value),
    ))
      expect(pinned.map((item) => item.ref_id)).not.toContain(grant.permissionId);
    const feedback = expected.find((grant) => grant.scope.source.mode === 'EXACT' && grant.scope.source.value === p.real[0]!.label.sourceId)!;
    f.core.stack.dataLifecycle.revokeGrant(feedback.permissionId);
    expect(p.db.get('SELECT state FROM ev_evaluations WHERE evaluation_id = ?', p.protocol.evaluationId)).toEqual({ state: 'INVALIDATED' });
    expect(f.requests).toHaveLength(1);
    expect(JSON.stringify(f.requests)).not.toContain('HIDDEN_LABEL_ONLY');
  });
  it('sends TRAINING feedback only, runs B from exact real input without its label, and clears the derived method after label deletion', async () => {
    const f = await startCapabilityLearningHttpFixture(roots, cores),
      p = await prepare(f);
    expect(new Set(p.repository.capabilityTrainingSourceIds(p.protocol.evaluationId))).toEqual(new Set([p.real[0]!.input.sourceId, p.real[0]!.label.sourceId]));
    await f.generate();
    await f.train();
    expect(JSON.stringify(f.requests[0])).toContain('TRAIN_LABEL_ONLY');
    expect(JSON.stringify(f.requests[0])).not.toContain('HIDDEN_LABEL_ONLY');
    const hidden = p.real[1]!;
    const executionId = f.core.stack.capabilityTrialExecution.issueTrial({
      evaluationId: p.protocol.evaluationId,
      caseId: hidden.item.caseId,
      arm: 'B',
      repeatIndex: 0,
    });
    const work = f.core.stack.action.work('MODEL');
    await work.executeClaim(work.claimDue(Date.now(), 1)[0]!, new AbortController().signal);
    await f.train();
    expect(f.requests[1]!.evidence[0]).toMatchObject({ role: 'USER', alias: 'e0' });
    expect(JSON.stringify(f.requests[1])).not.toContain('HIDDEN_LABEL_ONLY');
    expect(p.db.get('SELECT input_json, oracle_json FROM ev_capability_cases WHERE case_id = ?', hidden.item.caseId)).toEqual({
      input_json: null,
      oracle_json: null,
    });
    expect(
      JSON.parse(p.db.get<{ score_json: string }>('SELECT score_json FROM ev_capability_trial_results WHERE execution_id = ?', executionId)!.score_json),
    ).toMatchObject({ score: 0, tokens: 140 });
    f.core.stack.sourceDeletionCommands.request({ sourceId: hidden.label.sourceId, expectedSourceGeneration: 1 });
    for (let quantum = 0; quantum < 20; quantum += 1) await f.core.stack.durableWorkRunner.runDueNow({ lanes: ['MAINTENANCE'] });
    expect(p.db.get('SELECT manifest_json FROM ev_capability_bodies')).toEqual({ manifest_json: null });
    expect(p.db.get('SELECT temporary_method_json FROM ev_capability_trial_results WHERE execution_id = ?', executionId)).toEqual({
      temporary_method_json: null,
    });
    expect(p.db.get('SELECT label_ref_json, content_state, consumption_state FROM ev_capability_cases WHERE case_id = ?', hidden.item.caseId)).toEqual({
      label_ref_json: null,
      content_state: 'CLEARED',
      consumption_state: 'CONSUMED',
    });
    const nextProtocol = { ...p.protocol, evaluationId: randomUUID(), gapId: randomUUID() };
    const gap = p.repository.capabilityGap(f.core.stack.userControl.getState().userId, p.protocol.gapId)!;
    p.repository.saveCapabilityGap({ ...gap, gapId: nextProtocol.gapId, revision: 1, candidateCount: 0 }, 0);
    const reused = [...generateChangeAnalysisCases(nextProtocol, (root) => p.repository.capabilityCaseGroupSeen(nextProtocol.datasetId, root))];
    reused[reused.findIndex((item) => item.split === 'VERIFICATION')] = { ...hidden.item, caseId: randomUUID(), rootGroupId: randomUUID() };
    expect(() => p.repository.freezeCapabilityProtocol({ programmeId: gap.programmeId, protocol: nextProtocol, cases: reused })).toThrow(
      'CAPABILITY_CASE_GROUP_ALREADY_SEEN',
    );
    expect(p.db.all('PRAGMA foreign_key_check')).toEqual([]);
  });

  it('keeps a corrupt independent label UNKNOWN and enforces the original input time cut', async () => {
    const f = await startCapabilityLearningHttpFixture(roots, cores),
      p = await prepare(f, true);
    await f.generate();
    await f.train();
    const hidden = p.real[1]!;
    expect(() =>
      readCapabilityCaseInput(f.core.stack.sourceEvidence, f.core.stack.userControl.getState().userId, JSON.stringify([hidden.input]), '[]', 1),
    ).toThrow('CAPABILITY_CASE_INPUT_UNAVAILABLE');
    const id = f.core.stack.capabilityTrialExecution.issueTrial({
      evaluationId: p.protocol.evaluationId,
      caseId: hidden.item.caseId,
      arm: 'C',
      repeatIndex: 0,
    });
    await f.train();
    expect(
      JSON.parse(p.db.get<{ score_json: string }>('SELECT score_json FROM ev_capability_trial_results WHERE execution_id = ?', id)!.score_json),
    ).toMatchObject({ score: null, criticalFailure: false });
    expect(f.requests).toHaveLength(1);
  });
});
