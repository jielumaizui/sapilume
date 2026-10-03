import { capabilityRuntimePlatformSupported } from '../adapters/capability-runtime/quickjs-runtime.js';
import { randomUUID } from 'node:crypto';
import { readFileSync, rmSync } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import { AutonomySetupViewSchema } from '../adapters/loopback-http/contracts/autonomy.js';
import { SqliteConfigurationRepository } from '../adapters/sqlite/configuration-repository.js';
import { autonomyModelSourcePolicy } from '../composition/autonomy-model-source-policy.js';
import { createEvolutionGuidanceResolver } from '../composition/evolution-guidance-resolver.js';
import type { RunningCore } from '../composition/root.js';
import type { CognitionInterpretationBatch, CognitionModelRequest } from '../modules/cognition/cognition-model-port.js';
import { CognitionInterpretationBatchSchema } from '../modules/cognition/cognition-model-port.js';
import { exactDataUseScope } from '../modules/data-lifecycle/data-lifecycle-contract.js';
import { AUTONOMY_RECOMMENDED_BUDGET, type AutonomyEnvelope } from '../modules/user-control/autonomy-envelope.js';
import { AutonomyPolicy } from '../modules/user-control/autonomy-policy.js';
import { InMemorySecureCredentialStore } from '../platform/platform-adapter.js';
import { startCapabilityHttpFixture } from '../test-support/capability-http-fixture.js';
import { loopbackHttp } from '../test-support/core-start-fixture.js';

const roots: string[] = [],
  cores: RunningCore[] = [];
afterEach(async () => {
  for (const core of cores.splice(0).reverse()) await core.close();
  for (const root of roots.splice(0).reverse()) rmSync(root, { recursive: true, force: true });
});
async function fixture(cognition?: (request: CognitionModelRequest) => CognitionInterpretationBatch) {
  const f = await startCapabilityHttpFixture(roots, cores, undefined, undefined, undefined, cognition);
  const problem = await f.create();
  const envelope: AutonomyEnvelope = {
    version: 'autonomy-envelope-v1',
    sourceScope: { kind: 'SOURCE_SET', sourceIds: [problem.goalSourceId!] },
    agentRegistrationIds: [],
    models: [{ role: 'LLM', profileId: f.active.profileId, generation: f.active.generation, purposes: ['COGNITION_INTERPRETATION', 'CAPABILITY_BUILD'] }],
    capabilityLearning: true,
    useQualifiedCapabilities: true,
    automaticActivation: true,
    publicSearchAuthorization: null,
    ...AUTONOMY_RECOMMENDED_BUDGET,
  };
  const setup = (overrides = {}) => {
    const view = f.core.stack.autonomySetup.read();
    return {
      commandId: randomUUID(),
      expectedRevision: view.revision,
      expectedProgrammeRevision: view.programmeRevision,
      mode: 'BOUNDED_AUTO' as const,
      envelope,
      ...overrides,
    };
  };
  const post = (body: unknown) =>
    loopbackHttp({ port: f.core.port, path: '/api/v1/autonomy', method: 'POST', headers: f.commandHeaders, body: JSON.stringify(body) });
  return { ...f, problem, envelope, setup, post };
}

describe.runIf(capabilityRuntimePlatformSupported)('once setup on the actual UC/DL/EV owners', () => {
  it('runs an explicit Action with Source grants and rejects an outside goal even when an old global purpose grant exists', async () => {
    const f = await fixture();
    const outside = await f.create('Outside the confirmed source set.');
    const envelope = structuredClone(f.envelope);
    envelope.models[0]!.purposes.push('PROBLEM_ANALYSIS');
    expect((await f.post(f.setup({ envelope }))).status).toBe(200);
    const selected = await f.accept(f.problem.problemId);
    await f.run();
    expect(f.requests).toHaveLength(1);
    expect(f.core.stack.capabilityCommands.readStatus('WORKSHOP', selected.executionId)?.state).toBe('SUCCEEDED');
    f.core.stack.dataLifecycle.grantUse({ useKind: f.remoteGrant.useKind, userId: f.remoteGrant.userId, scope: f.remoteGrant.scope });
    const rejected = await f.accept(outside.problemId);
    await f.run();
    expect(f.requests).toHaveLength(1);
    expect(f.core.stack.capabilityCommands.readStatus('WORKSHOP', rejected.executionId)).toMatchObject({
      state: 'FAILED',
      failureCode: 'PROBLEM_ANALYSIS_PERMISSION_REQUIRED',
    });
  });

  it('sends the selected Source through the actual CG worker and narrows old global grants without authorizing another Source', async () => {
    const requests: CognitionModelRequest[] = [];
    const f = await fixture((request) => {
      requests.push(request);
      const batch = CognitionInterpretationBatchSchema.parse(
        JSON.parse(readFileSync(new URL('../../test-fixtures/cognition-model/valid-batch.json', import.meta.url), 'utf8')),
      );
      batch.interpretations[0]!.targetSpanIds = [request.spans[0]!.spanId];
      batch.interpretations[0]!.sourceRevisionIds = [request.spans[0]!.sourceRevisionId];
      batch.interpretations[0]!.statement = 'The user asks what changed.';
      batch.interpretations[0]!.type = 'WorldClaim';
      return batch;
    });
    const other = await f.create('Outside the confirmed source set.');
    const old = f.core.stack.dataLifecycle.grantUse({
      useKind: 'MODEL_PROCESSING',
      userId: f.core.stack.userControl.getState().userId,
      scope: exactDataUseScope({
        processingLocation: 'REMOTE',
        provider: f.active.profileId,
        profileGeneration: f.active.generation,
        modelRole: 'LLM',
        modelPurpose: 'COGNITION_INTERPRETATION',
        destinationFingerprint: f.active.destinationFingerprint,
      }),
    });
    expect((await f.post(f.setup())).status).toBe(200);
    expect(f.core.stack.dataLifecycle.listCurrentGrantedGrants('MODEL_PROCESSING', old.userId).some((grant) => grant.permissionId === old.permissionId)).toBe(
      false,
    );
    const submit = (evidenceSpanId: string) =>
      f.core.stack.cognition.submit({
        kind: 'DISTILL',
        channel: 'BROWSER',
        commandText: 'Distill this exact source.',
        callerIdempotencyKey: randomUUID(),
        agentRegistrationId: null,
        targetHint: { kind: 'EVIDENCE_REFS', evidenceSpanIds: [evidenceSpanId] },
      });
    const selected = submit(f.problem.goalEvidenceSpanId!);
    await f.run();
    expect(requests).toHaveLength(1);
    expect(f.core.stack.db.get('SELECT state FROM cg_operations WHERE operation_id = ?', selected.operationId)).toEqual({ state: 'completed' });
    f.core.stack.dataLifecycle.grantUse({ useKind: old.useKind, userId: old.userId, scope: old.scope });
    const outside = submit(other.goalEvidenceSpanId!);
    await f.run();
    expect(requests).toHaveLength(1);
    expect(f.core.stack.db.get('SELECT state FROM cg_operations WHERE operation_id = ?', outside.operationId)).toEqual({ state: 'blocked_permission' });
    expect(
      f.core.stack.dataLifecycle.listCurrentGrantedGrants('MODEL_PROCESSING', old.userId).some((grant) => grant.permissionId === f.remoteGrant.permissionId),
    ).toBe(true);
  });

  it('leaves legacy choices untouched until explicit setup, then atomically saves exact model/content grants without changing P5 preferences', async () => {
    const f = await fixture();
    const p5 = f.core.stack.p5Settings.read();
    expect(f.core.stack.autonomySetup.read().envelope).toBeNull();
    const response = await f.post(f.setup());
    expect(response.status).toBe(200);
    const view = AutonomySetupViewSchema.parse(JSON.parse(response.body));
    expect(view).toMatchObject({ mode: 'BOUNDED_AUTO', revision: 1, envelope: f.envelope, effectiveDailyCalls: 8 });
    const grants = f.core.stack.dataLifecycle
      .listCurrentGrantedGrants('MODEL_PROCESSING', f.core.stack.userControl.getState().userId)
      .filter((grant) => grant.scope.modelPurpose.mode === 'EXACT' && grant.scope.modelPurpose.value === 'CAPABILITY_BUILD');
    expect(grants).toHaveLength(1);
    expect(grants[0]!.scope).toMatchObject({
      source: { mode: 'EXACT', value: f.envelope.sourceScope.kind === 'SOURCE_SET' ? f.envelope.sourceScope.sourceIds[0] : '' },
      provider: { mode: 'EXACT', value: f.active.profileId },
      profileGeneration: { mode: 'EXACT', value: f.active.generation },
      modelRole: { mode: 'EXACT', value: 'LLM' },
      modelPurpose: { mode: 'EXACT', value: 'CAPABILITY_BUILD' },
      destinationFingerprint: { mode: 'EXACT', value: f.active.destinationFingerprint },
    });
    expect(f.core.stack.p5Settings.read()).toEqual(p5);
    expect(f.core.stack.db.get('SELECT COUNT(*) AS n FROM uc_behavior_approvals')).toEqual({ n: 0 });
    expect(f.core.stack.db.get('SELECT COUNT(*) AS n FROM uc_behavior_activation_authorizations')).toEqual({ n: 0 });
  });

  it.each(['model generation', 'Agent', 'Source', 'autonomy revision', 'programme revision', 'public-search authorization'] as const)(
    'rejects a stale or unavailable %s and rolls back the complete scope',
    async (condition) => {
      const f = await fixture();
      const before = f.core.stack.autonomySetup.read();
      const count = f.core.stack.db.get('SELECT COUNT(*) AS n FROM dl_data_use_grants');
      const envelope = structuredClone(f.envelope);
      const command = f.setup({ envelope });
      if (condition === 'model generation') envelope.models[0]!.generation += 1;
      if (condition === 'Agent') envelope.agentRegistrationIds = ['not-a-registration'];
      if (condition === 'Source') envelope.sourceScope = { kind: 'SOURCE_SET', sourceIds: ['not-a-source'] };
      if (condition === 'autonomy revision') command.expectedRevision += 1;
      if (condition === 'programme revision') command.expectedProgrammeRevision += 1;
      if (condition === 'public-search authorization') envelope.publicSearchAuthorization = { authorizationId: randomUUID(), generation: 1 };
      const response = await f.post(command);
      expect([404, 409]).toContain(response.status);
      expect(f.core.stack.autonomySetup.read()).toEqual(before);
      expect(f.core.stack.db.get('SELECT COUNT(*) AS n FROM dl_data_use_grants')).toEqual(count);
      expect(f.core.stack.db.get('SELECT COUNT(*) AS n FROM ev_programme')).toEqual({ n: 0 });
    },
  );

  it('retains a stricter original daily cap and preserves scope and validated use while learning is paused', async () => {
    const f = await fixture();
    f.core.stack.evolution.configure({ commandId: randomUUID(), expectedRevision: 0, mode: 'ARRANGE_ONLY', remoteAttemptBudget: 3 });
    expect((await f.post(f.setup())).status).toBe(200);
    expect(f.core.stack.autonomySetup.read().effectiveDailyCalls).toBe(3);
    const stale = f.setup();
    const paused = await f.post(f.setup({ mode: 'LEARNING_PAUSED' }));
    expect(paused.status).toBe(200);
    expect(f.core.stack.evolution.summary()).toMatchObject({ mode: 'LEARNING_PAUSED', canLearn: false, canUseValidated: true });
    expect(f.core.stack.autonomySetup.read().envelope).toEqual(f.envelope);
    const count = f.core.stack.db.get('SELECT COUNT(*) AS n FROM dl_data_use_grants');
    expect((await f.post(stale)).status).toBe(409);
    expect(f.core.stack.db.get('SELECT COUNT(*) AS n FROM dl_data_use_grants')).toEqual(count);
  });

  it('changes only the explicitly confirmed Agent selection and cannot partly change it with a stale model', async () => {
    const f = await fixture();
    const [selected, other] = f.core.stack.userControl.listAgentConnections();
    expect(selected).toBeDefined();
    expect(other).toBeDefined();
    f.core.stack.userControl.setAgentConnectionPreference(selected!.agentRegistrationId, 'disabled');
    f.core.stack.userControl.setAgentConnectionPreference(other!.agentRegistrationId, 'enabled');
    const envelope = { ...f.envelope, agentRegistrationIds: [selected!.agentRegistrationId] };
    expect((await f.post(f.setup({ envelope }))).status).toBe(200);
    expect(f.core.stack.userControl.getAgentConnection(selected!.agentRegistrationId)?.preference).toBe('enabled');
    expect(f.core.stack.userControl.getAgentConnection(other!.agentRegistrationId)?.preference).toBe('disabled');
    const before = f.core.stack.userControl.listAgentConnections();
    const stale = structuredClone(envelope);
    stale.agentRegistrationIds = [other!.agentRegistrationId];
    stale.models[0]!.generation += 1;
    expect((await f.post(f.setup({ envelope: stale }))).status).toBe(409);
    expect(f.core.stack.userControl.listAgentConnections()).toEqual(before);
  });
});

it.each(['ALLOWED', 'MISSING_SECOND', 'OUTSIDE_SECOND', 'REVOKED_SECOND'] as const)(
  'uses the complete actual frozen Source cut for EV Cognition preview: %s',
  async (change) => {
    const requests: CognitionModelRequest[] = [];
    const f = await fixture((request) => {
      requests.push(request);
      const batch = CognitionInterpretationBatchSchema.parse(
        JSON.parse(readFileSync(new URL('../../test-fixtures/cognition-model/valid-batch.json', import.meta.url), 'utf8')),
      );
      Object.assign(batch.interpretations[0]!, {
        targetSpanIds: [request.spans[0]!.spanId],
        sourceRevisionIds: [request.spans[0]!.sourceRevisionId],
        statement: 'The user asks what changed.',
        type: 'WorldClaim',
      });
      return batch;
    });
    const other = await f.create('Consider the second independent input.');
    const sourceIds = [f.problem.goalSourceId!, other.goalSourceId!].sort();
    const envelope = structuredClone(f.envelope);
    envelope.sourceScope = { kind: 'SOURCE_SET', sourceIds };
    envelope.models[0]!.purposes.push('EVOLUTION_EVALUATION', 'EVOLUTION_PROPOSAL');
    expect((await f.post(f.setup({ envelope }))).status).toBe(200);
    const receipt = f.core.stack.cognition.submit({
      kind: 'DISTILL',
      channel: 'BROWSER',
      commandText: 'Distill both exact inputs.',
      callerIdempotencyKey: randomUUID(),
      agentRegistrationId: null,
      targetHint: { kind: 'EVIDENCE_REFS', evidenceSpanIds: [f.problem.goalEvidenceSpanId!, other.goalEvidenceSpanId!] },
    });
    await f.run();
    expect(f.core.stack.db.get('SELECT state FROM cg_operations WHERE operation_id = ?', receipt.operationId)).toEqual({ state: 'completed' });
    expect(requests).toHaveLength(1);
    const lifecycle = f.core.stack.dataLifecycle;
    const evaluationGrants = lifecycle
      .listCurrentGrantedGrants('MODEL_PROCESSING', f.core.stack.userControl.getState().userId)
      .filter((grant) => grant.scope.modelPurpose.mode === 'EXACT' && grant.scope.modelPurpose.value === 'EVOLUTION_EVALUATION');
    expect(evaluationGrants).toHaveLength(2);
    const second = evaluationGrants.find((grant) => grant.scope.source.mode === 'EXACT' && grant.scope.source.value === sourceIds[1])!;
    if (change === 'MISSING_SECOND') lifecycle.revokeGrant(second.permissionId);
    if (change === 'OUTSIDE_SECOND') {
      const autonomy = new AutonomyPolicy(new SqliteConfigurationRepository(f.core.stack.db));
      autonomy.configure({
        mode: 'BOUNDED_AUTO',
        expectedRevision: autonomy.readEffective().revision,
        envelope: { ...envelope, sourceScope: { kind: 'SOURCE_SET', sourceIds: [sourceIds[0]!] } },
      });
    }
    let boundPermissionIds: string[] = [];
    const preview = f.core.stack.cognition.previewInterpretation({
      operationId: receipt.operationId,
      roundNo: 1,
      maxRetryRounds: null,
      guidanceText: '',
      deadlineMs: Date.now() + 5000,
      signal: new AbortController().signal,
      canSend: () => true,
      attempt: {
        bindProfile: (profile) => {
          boundPermissionIds = profile.inputPermissions!.map((permission) => permission.permissionId);
          if (change === 'REVOKED_SECOND') lifecycle.revokeGrant(second.permissionId);
        },
        beforeSend: () => undefined,
        settle: () => undefined,
      },
    });
    if (change === 'REVOKED_SECOND') await expect(preview).rejects.toMatchObject({ code: 'POLICY_INVALIDATED' });
    else expect((await preview).state).toBe(change === 'ALLOWED' ? 'READY' : 'INPUT_UNAVAILABLE');
    expect(requests).toHaveLength(change === 'ALLOWED' ? 2 : 1);
    if (change === 'ALLOWED') expect(boundPermissionIds.sort()).toEqual(evaluationGrants.map((grant) => grant.permissionId).sort());
    expect(f.core.stack.db.get('SELECT COUNT(*) AS count FROM cg_operations')).toEqual({ count: 1 });
    expect(f.core.stack.db.all('PRAGMA foreign_key_check')).toEqual([]);
    const resolver = createEvolutionGuidanceResolver(
      f.core.stack.userControl,
      lifecycle,
      new InMemorySecureCredentialStore(),
      undefined,
      autonomyModelSourcePolicy(f.core.stack.db),
    );
    const proposal = await resolver(sourceIds);
    if (change === 'OUTSIDE_SECOND') expect(proposal).toBeNull();
    else {
      expect(proposal?.inputPermissions).toHaveLength(2);
      expect(proposal?.stillCurrent()).toBe(true);
      lifecycle.revokeGrant(proposal!.inputPermissions![1]!.permissionId);
      expect(proposal?.stillCurrent()).toBe(false);
    }
  },
);
