import { createHash, randomUUID } from 'node:crypto';
import { rmSync } from 'node:fs';
import { afterEach, expect, it, vi } from 'vitest';
import { CapabilityLibraryPageSchema } from '../../adapters/loopback-http/contracts/capability.js';
import { EvolutionEvaluationDetailResponseSchema } from '../../adapters/loopback-http/contracts/evolution.js';
import { SqliteConfigurationRepository } from '../../adapters/sqlite/configuration-repository.js';
import type { RunningCore } from '../../composition/root.js';
import { startCapabilityLearningHttpFixture } from '../../test-support/capability-learning-http-fixture.js';
import { loopbackHttp } from '../../test-support/core-start-fixture.js';
import { AUTONOMY_RECOMMENDED_BUDGET } from '../user-control/autonomy-envelope.js';
import { EvolutionConfiguration } from './evolution-configuration.js';
import { BEHAVIOR_POLICY_SLOT } from './evolution-slot.js';

const roots: string[] = [],
  cores: RunningCore[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const core of cores.splice(0).reverse()) await core.close();
  for (const root of roots.splice(0).reverse()) rmSync(root, { recursive: true, force: true });
});

async function fixture() {
  const f = await startCapabilityLearningHttpFixture(roots, cores);
  const problem = await f.create();
  const { attempt } = await f.learn(problem);
  await f.generate();
  await f.train();
  const db = f.core.stack.db;
  const row = db.get<{ candidate_id: string; evaluation_id: string }>(
    'SELECT candidate_id,evaluation_id FROM ev_learning_attempts WHERE learning_attempt_id = ?',
    attempt.learningAttemptId,
  )!;
  const settings = new EvolutionConfiguration(new SqliteConfigurationRepository(db));
  const command = { commandId: randomUUID(), evaluationId: row.evaluation_id, expectedSlotRevision: 0, expectedUcChoiceRevision: 0 };
  const path = `/api/v1/improvements/capabilities/${row.candidate_id}/activate`;
  // Explicit owner-level qualification fixture only; no L2 or end-to-end learning benefit is asserted.
  const qualified = () =>
    db.run(
      "UPDATE ev_evaluations SET state = 'PASS', result_json = ? WHERE evaluation_id = ?",
      JSON.stringify({ state: 'QUALIFIED', reasonCode: 'SYNTHETIC_ACTIVATION_OWNER_FIXTURE' }),
      row.evaluation_id,
    );
  return { ...f, db, settings, row, command, path, qualified };
}

function automaticChoice(f: Awaited<ReturnType<typeof fixture>>, automaticActivation = true) {
  f.settings.autonomy.configure({
    mode: 'BOUNDED_AUTO',
    expectedRevision: f.settings.autonomy.readEffective().revision,
    envelope: {
      version: 'autonomy-envelope-v1',
      sourceScope: { kind: 'ALL_CURRENT_AND_FUTURE' },
      agentRegistrationIds: [],
      models: [{ role: 'LLM', profileId: f.active.profileId, generation: f.active.generation, purposes: ['CAPABILITY_BUILD', 'PROBLEM_ANALYSIS'] }],
      capabilityLearning: true,
      useQualifiedCapabilities: true,
      automaticActivation,
      publicSearchAuthorization: null,
      ...AUTONOMY_RECOMMENDED_BUDGET,
    },
  });
}

it('derives activation from UC and preserves qualified use during a learning pause', async () => {
  const f = await fixture();
  automaticChoice(f);
  expect(f.core.stack.evolution.activateQualifiedCapability(f.row.evaluation_id)).toBe(false);
  expect(f.db.get('SELECT COUNT(*) AS count FROM uc_behavior_activation_authorizations')).toEqual({ count: 0 });
  f.qualified();
  expect(f.core.stack.evolution.activateQualifiedCapability(f.row.evaluation_id)).toBe(true);
  expect(f.core.stack.evolution.activateQualifiedCapability(f.row.evaluation_id)).toBe(false);
  expect(f.db.get('SELECT COUNT(*) AS count FROM uc_behavior_approvals')).toEqual({ count: 0 });
  expect(f.db.get('SELECT kind,approval_id,autonomy_revision FROM uc_behavior_activation_authorizations')).toEqual({
    kind: 'AUTONOMY_ENVELOPE_DERIVATION',
    approval_id: null,
    autonomy_revision: f.settings.autonomy.readEffective().revision,
  });
  expect(f.db.get("SELECT active_approval_id FROM ev_policy_state WHERE slot_kind='TASK_CAPABILITY'")).toEqual({ active_approval_id: null });
  f.core.stack.evolution.configure({
    commandId: randomUUID(),
    expectedRevision: f.core.stack.evolution.summary().revision,
    mode: 'LEARNING_PAUSED',
    remoteAttemptBudget: 8,
  });
  expect(f.core.stack.evolution.capabilityActivationView(f.row.evaluation_id)).toMatchObject({ active: true, usable: true });
  expect(
    f.core.stack.evolution.selectTaskCapabilityCandidate({ evidence: [] }, f.core.stack.evolution.capabilityActivationView(f.row.evaluation_id)!.capabilityId),
  ).toMatchObject({ revision: { revisionId: f.row.candidate_id } });
  expect(f.db.all('PRAGMA foreign_key_check')).toEqual([]);
});

it('rolls back all automatic UC/DL changes with the original slot failure and honors a disabled automatic choice', async () => {
  const f = await fixture();
  f.qualified();
  automaticChoice(f, false);
  expect(f.core.stack.evolution.activateQualifiedCapability(f.row.evaluation_id)).toBe(false);
  automaticChoice(f);
  const grants = f.db.get('SELECT COUNT(*) AS count FROM dl_data_use_grants');
  f.db.exec(`CREATE TRIGGER injected_auto_slot_failure BEFORE UPDATE ON ev_policy_state WHEN NEW.slot_kind='TASK_CAPABILITY'
    BEGIN SELECT RAISE(ABORT,'AUTO_SLOT_INJECTED'); END;`);
  expect(() => f.core.stack.evolution.activateQualifiedCapability(f.row.evaluation_id)).toThrow('AUTO_SLOT_INJECTED');
  expect(f.db.get('SELECT COUNT(*) AS count FROM dl_data_use_grants')).toEqual(grants);
  expect(f.db.get('SELECT COUNT(*) AS count FROM uc_behavior_activation_authorizations')).toEqual({ count: 0 });
  expect(f.settings.capabilityUseChoices.read()).toEqual({ revision: 0, choices: [] });
  f.db.exec('DROP TRIGGER injected_auto_slot_failure');
  expect(f.core.stack.evolution.activateQualifiedCapability(f.row.evaluation_id)).toBe(true);
});

it('requires qualification and current runtime/model dependencies before creating a UC choice, approval, grant or slot', async () => {
  const f = await fixture();
  const detail = f.core.stack.evolution.evaluationDetail(f.row.evaluation_id, -1)!;
  expect(detail.evaluation.unitCounts).toEqual({ training: 8, verification: 20, unavailableOutput: 0 });
  expect(detail.evaluation.usage).toEqual({ attempts: 1, knownInputTokens: 100, knownOutputTokens: 40, unknownUsage: 0 });
  const grantCount = f.db.get('SELECT count(*) AS count FROM dl_data_use_grants');
  expect((await f.post(f.path, f.command)).status).toBe(409);
  expect(f.settings.capabilityUseChoices.read()).toEqual({ revision: 0, choices: [] });
  expect(f.db.get('SELECT count(*) AS count FROM dl_data_use_grants')).toEqual(grantCount);
  f.qualified();
  const view = f.core.stack.evolution.capabilityActivationView(f.row.evaluation_id)!;
  expect(view).toMatchObject({ canActivate: true, active: false, slotRevision: 0 });
  f.db.run('UPDATE ev_evaluations SET restore_epoch = restore_epoch + 1 WHERE evaluation_id = ?', f.row.evaluation_id);
  expect((await f.post(f.path, f.command)).status).toBe(409);
  expect(f.db.get('SELECT count(*) AS count FROM uc_behavior_approvals')).toEqual({ count: 0 });
  expect(f.db.get("SELECT count(*) AS count FROM ev_policy_state WHERE slot_kind = 'TASK_CAPABILITY'")).toEqual({ count: 0 });
}, 30_000);

it('rolls back the complete activation when the original EV slot CAS fails, and makes a successful command idempotent', async () => {
  const f = await fixture();
  f.qualified();
  const behavior = f.core.stack.evolution.overview().policy;
  const grants = f.db.get('SELECT count(*) AS count FROM dl_data_use_grants');
  f.db.exec(`CREATE TRIGGER injected_slot_failure BEFORE UPDATE ON ev_policy_state WHEN NEW.slot_kind = 'TASK_CAPABILITY'
    BEGIN SELECT RAISE(ABORT,'CAPABILITY_ACTIVATION_INJECTED'); END;`);
  expect((await f.post(f.path, f.command)).status).toBe(409);
  expect(f.settings.capabilityUseChoices.read()).toEqual({ revision: 0, choices: [] });
  expect(f.db.get('SELECT count(*) AS count FROM dl_data_use_grants')).toEqual(grants);
  expect(f.db.get('SELECT count(*) AS count FROM uc_behavior_approvals')).toEqual({ count: 0 });
  expect(f.db.get('SELECT count(*) AS count FROM uc_behavior_activation_authorizations')).toEqual({ count: 0 });
  expect(f.db.get("SELECT count(*) AS count FROM ev_policy_state WHERE slot_kind = 'TASK_CAPABILITY'")).toEqual({ count: 0 });
  f.db.exec('DROP TRIGGER injected_slot_failure');
  const result = await f.post(f.path, f.command);
  expect(result.status).toBe(200);
  expect(JSON.parse(result.body)).toMatchObject({ candidateId: f.row.candidate_id, slotRevision: 1, ucChoiceRevision: 1 });
  expect((await f.post(f.path, f.command)).body).toBe(result.body);
  expect((await f.post(f.path, { ...f.command, expectedUcChoiceRevision: 1 })).status).toBe(409);
  expect(f.core.stack.evolution.overview().policy).toEqual(behavior);
  expect(f.db.get('SELECT count(*) AS count FROM ev_observations')).toEqual({ count: 0 });
  expect(f.db.get('SELECT count(*) AS count FROM uc_behavior_approvals')).toEqual({ count: 1 });
  expect(f.db.all('PRAGMA foreign_key_check')).toEqual([]);
}, 30_000);

it('publishes a bounded descriptor and preserves the active capability when learning is paused', async () => {
  const f = await fixture();
  f.qualified();
  expect((await f.post(f.path, f.command)).status).toBe(200);
  const read = await loopbackHttp({ port: f.core.port, path: '/api/v1/improvements/capabilities', headers: f.readHeaders });
  expect(read.status).toBe(200);
  expect(CapabilityLibraryPageSchema.parse(JSON.parse(read.body)).items[0]!.capability).toMatchObject({ active: true, canActivate: false });
  expect(read.body).not.toMatch(/sourceUtf8|generatorSeed|oracleJson|input_json/);
  const detail = await loopbackHttp({ port: f.core.port, path: `/api/v1/evolution/evaluations/${f.row.evaluation_id}`, headers: f.readHeaders });
  expect(detail.status).toBe(200);
  expect(EvolutionEvaluationDetailResponseSchema.parse(JSON.parse(detail.body))).toMatchObject({
    evaluation: { target: 'TASK_CAPABILITY_V1', bundle: null, baselineBundle: null },
    capability: { active: true },
  });
  const before = f.db.all('SELECT * FROM ev_policy_state');
  f.settings.configure({ mode: 'LEARNING_PAUSED', remoteAttemptBudget: 8 });
  expect(f.settings.read()).toMatchObject({ canLearn: false, canUseValidated: true });
  expect(f.db.all('SELECT * FROM ev_policy_state')).toEqual(before);
  expect(f.core.stack.evolution.overview().policy).toMatchObject({ state: 'BASELINE' });
  const repository = new (await import('../../adapters/sqlite/evolution-repository.js')).SqliteEvolutionRepository(f.db, f.settings);
  expect(repository.activeCapabilityLibrary(f.core.stack.userControl.getState().userId)).toHaveLength(1);
  expect(repository.policyState(f.core.stack.evolution.summary().programmeId!, BEHAVIOR_POLICY_SLOT)).toMatchObject({ state: 'BASELINE' });
}, 30_000);

it('retains one logical capability and uses one slot CAS for a replacement from a new gap', async () => {
  const f = await fixture();
  f.qualified();
  const first = JSON.parse((await f.post(f.path, f.command)).body) as { capabilityId: string };
  const second = await f.learn(await f.create());
  await f.generate();
  await f.train();
  const row = f.db.get<{ candidate_id: string; evaluation_id: string }>(
    'SELECT candidate_id,evaluation_id FROM ev_learning_attempts WHERE learning_attempt_id = ?',
    second.attempt.learningAttemptId,
  )!;
  const body = f.db.get<{ capability_id: string }>('SELECT capability_id FROM ev_capability_bodies WHERE candidate_id = ?', row.candidate_id)!;
  expect(body.capability_id).toBe(first.capabilityId);
  f.db.run(
    "UPDATE ev_evaluations SET state = 'PASS', result_json = ? WHERE evaluation_id = ?",
    JSON.stringify({ state: 'QUALIFIED', reasonCode: 'SYNTHETIC_ACTIVATION_OWNER_FIXTURE' }),
    row.evaluation_id,
  );
  const path = `/api/v1/improvements/capabilities/${row.candidate_id}/activate`;
  const command = { evaluationId: row.evaluation_id, expectedSlotRevision: 1, expectedUcChoiceRevision: 1 };
  const contenders = await Promise.all([f.post(path, { ...command, commandId: randomUUID() }), f.post(path, { ...command, commandId: randomUUID() })]);
  expect(contenders.map((response) => response.status).sort()).toEqual([200, 409]);
  expect(f.db.all("SELECT revision,active_candidate_id,previous_candidate_id FROM ev_policy_state WHERE slot_kind = 'TASK_CAPABILITY'")).toEqual([
    { revision: 2, active_candidate_id: row.candidate_id, previous_candidate_id: f.row.candidate_id },
  ]);
  expect(f.settings.capabilityUseChoices.read()).toMatchObject({ revision: 2, choices: [{ candidateId: row.candidate_id }] });
  expect(f.db.get('SELECT count(*) AS count FROM uc_behavior_approvals')).toEqual({ count: 2 });
  expect((await f.post(f.path, f.command)).status).toBe(200);
  expect(f.db.get("SELECT active_candidate_id FROM ev_policy_state WHERE slot_kind = 'TASK_CAPABILITY'")).toEqual({ active_candidate_id: row.candidate_id });
}, 30_000);

it('startup recovery retires an old active protocol without rewriting historical evidence', async () => {
  const f = await fixture();
  f.qualified();
  automaticChoice(f);
  expect(f.core.stack.evolution.activateQualifiedCapability(f.row.evaluation_id)).toBe(true);
  const protocol = JSON.parse(f.db.get<{ protocol_json: string }>('SELECT protocol_json FROM ev_capability_protocols')!.protocol_json);
  delete protocol.effectEnvelope;
  delete protocol.candidateRepeatPolicy;
  protocol.schemaVersion = 60;
  protocol.model.promptVersion = 'CAPABILITY_BUILD_V4';
  const encoded = JSON.stringify(protocol);
  // Seed a pre-upgrade database; restore its immutable guard before exercising recovery.
  const immutable = f.db.get<{ sql: string }>("SELECT sql FROM sqlite_master WHERE name = 'ev_capability_protocol_immutable'")!.sql;
  f.db.exec('DROP TRIGGER ev_capability_protocol_immutable');
  f.db.run('UPDATE ev_capability_protocols SET protocol_json = ?, protocol_digest = ?', encoded, createHash('sha256').update(encoded).digest('hex'));
  f.db.exec(immutable);
  f.db.run("UPDATE ev_learning_attempts SET model_snapshot_json = json_set(model_snapshot_json, '$.promptVersion', 'CAPABILITY_BUILD_V4')");
  const frozen = f.db.get('SELECT protocol_json,protocol_digest FROM ev_capability_protocols');
  f.core.stack.evolution.recoverExpiredClaims(Date.now());
  expect(f.db.get("SELECT state,active_candidate_id FROM ev_policy_state WHERE slot_kind = 'TASK_CAPABILITY'")).toEqual({
    state: 'BASELINE',
    active_candidate_id: null,
  });
  expect(f.core.stack.evolution.capabilityActivationView(f.row.evaluation_id)).toBeNull();
  expect(f.core.stack.evolution.evaluationDetail(f.row.evaluation_id, -1)).not.toBeNull();
  expect(await f.read(f.db.get<{ learning_attempt_id: string }>('SELECT learning_attempt_id FROM ev_learning_attempts')!.learning_attempt_id)).toMatchObject({
    learningAttemptId: expect.any(String),
  });
  expect(f.db.get('SELECT protocol_json,protocol_digest FROM ev_capability_protocols')).toEqual(frozen);
  expect(f.db.get('SELECT state FROM ev_evaluations')).toEqual({ state: 'PASS' });
  expect(f.db.all('PRAGMA foreign_key_check')).toEqual([]);
});
