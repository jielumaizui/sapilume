import { SqliteEvolutionRepository } from '../sqlite/evolution-repository.js';
import { SqliteConfigurationRepository } from '../sqlite/configuration-repository.js';
import { EvolutionConfiguration } from '../../modules/evolution/evolution-configuration.js';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { openControlCenter } from '../../composition/control-center-launcher.js';
import { startCore, type RunningCore } from '../../composition/root.js';
import { CODEX_AGENT_TYPE } from '../../modules/user-control/agent-catalog.js';
import { FakePlatformAdapter } from '../../platform/platform-adapter.js';
import { freePort, loopbackHttp as http } from '../../test-support/core-start-fixture.js';
import { ISOLATED_AGENT_PROBES } from '../../test-support/isolated-agent-probes.mjs';

const roots: string[] = [];
const cores: RunningCore[] = [];

afterEach(async () => {
  while (cores.length > 0) await cores.pop()!.close();
  while (roots.length > 0) rmSync(roots.pop()!, { recursive: true, force: true });
});

async function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'sapilume-evolution-http-'));
  roots.push(root);
  const dataDir = join(root, 'data');
  const uiDir = join(root, 'ui');
  mkdirSync(uiDir, { recursive: true });
  writeFileSync(join(uiDir, 'index.html'), '<title>Sapilume</title>');
  const platform = new FakePlatformAdapter(dataDir);
  const core = await startCore({ dataDir, uiDir, platform, port: await freePort(), autoOpen: false, ...ISOLATED_AGENT_PROBES });
  cores.push(core);
  const canonical = new URL(core.url);
  const opened = await openControlCenter({ runtimeRoot: dataDir }, platform);
  const ticket = new URLSearchParams(new URL(opened.openUrl).hash.slice(1)).get('sapilume-bootstrap');
  if (ticket === null) throw new Error('web bootstrap ticket missing');
  const bootstrap = await http({
    port: core.port,
    path: '/api/v1/session/bootstrap',
    method: 'POST',
    headers: { host: canonical.host, origin: canonical.origin, 'content-type': 'application/json' },
    body: JSON.stringify({ ticket }),
  });
  const session = JSON.parse(bootstrap.body) as { sessionToken: string; csrfToken: string };
  return {
    core,
    readHeaders: { host: canonical.host, origin: canonical.origin, 'x-sapilume-web-session': session.sessionToken },
    commandHeaders: {
      host: canonical.host,
      origin: canonical.origin,
      'content-type': 'application/json',
      'x-sapilume-web-session': session.sessionToken,
      'x-sapilume-csrf': session.csrfToken,
    },
  };
}

describe('Evolution Control Center routes', () => {
  it('pages 26 real SQLite evaluations without loading their result bodies and pages six detail units', async () => {
    const { core, readHeaders, commandHeaders } = await fixture();
    const configured = await http({
      port: core.port,
      path: '/api/v1/evolution/configure',
      method: 'POST',
      headers: commandHeaders,
      body: JSON.stringify({ commandId: randomUUID(), expectedRevision: 0, mode: 'BOUNDED_AUTO' as const, remoteAttemptBudget: 0 }),
    });
    expect(configured.status, configured.body).toBe(200);
    const { programmeId } = JSON.parse(configured.body) as { programmeId: string };
    const evaluationIds = Array.from({ length: 26 }, () => randomUUID());
    const padding = 'synthetic-result-body-'.repeat(400);
    const insertEvaluation = (evaluationId: string, createdAtMs: number) => {
      core.stack.db.run(
        `INSERT INTO ev_evaluations
           (evaluation_id, programme_id, mode, intent, target, state, metric_version,
            valid_until_ms, restore_epoch, activation_precondition_json, execution_binding_json,
            input_validity_json, result_json, created_at_ms, updated_at_ms)
         VALUES (?, ?, 'OFFLINE', 'NEW_CANDIDATE', 'CONTEXT_SELECTION_V1', 'INSUFFICIENT', 'v1',
                 ?, 0, '{}', '{}', '{}', ?, ?, ?)`,
        evaluationId,
        programmeId,
        Date.now() + 86_400_000,
        JSON.stringify({ reasonCode: 'SMALL_SAMPLE', padding }),
        createdAtMs,
        createdAtMs,
      );
    };
    for (const [index, evaluationId] of evaluationIds.entries()) insertEvaluation(evaluationId, index + 1);
    const detailId = evaluationIds[25]!;
    for (let ordinal = 0; ordinal < 6; ordinal += 1) {
      core.stack.db.run(
        `INSERT INTO ev_evaluation_units
           (evaluation_id, ordinal, unit_id, group_id, split, refs_json, baseline_result_json, candidate_result_json)
         VALUES (?, ?, ?, ?, ?, '{}', ?, ?)`,
        detailId,
        ordinal,
        `unit-${ordinal}`,
        `group-${ordinal}`,
        ordinal < 3 ? 'TRAINING' : 'VERIFICATION',
        JSON.stringify({ content: `baseline-${ordinal}` }),
        JSON.stringify({ content: `candidate-${ordinal}` }),
      );
    }
    const repository = new SqliteEvolutionRepository(core.stack.db, new EvolutionConfiguration(new SqliteConfigurationRepository(core.stack.db)));
    expect(repository.listEvaluations('missing-user', null, 51, true)).toEqual([]);
    expect(repository.listEvaluations(programmeId, null, 51, true)).toEqual([]);
    expect(repository.listEvaluations(core.stack.userControl.getState().userId, null, 51, true)).toHaveLength(26);
    const configurationRead = vi.spyOn(EvolutionConfiguration.prototype, 'read');
    try {
      expect(core.stack.evolution.listEvaluations(null, 25, true)).toHaveLength(25);
      expect(configurationRead).not.toHaveBeenCalled();
    } finally {
      configurationRead.mockRestore();
    }
    const first = await http({ port: core.port, path: '/api/v1/evolution/evaluations?limit=25&history=true', headers: readHeaders });
    expect(first.status, first.body).toBe(200);
    const page = JSON.parse(first.body) as {
      items: Array<{ evaluationId: string; createdAtMs: number }>;
      nextCursor: { createdAtMs: number; evaluationId: string } | null;
    };
    expect(page.items).toHaveLength(25);
    expect(page.items[0]?.evaluationId).toBe(detailId);
    expect(page.nextCursor).toEqual({ createdAtMs: 2, evaluationId: evaluationIds[1] });
    expect(Buffer.byteLength(first.body)).toBeLessThan(128 * 1024);
    expect(first.body).not.toContain(padding);
    for (const query of [
      'limit=0',
      'limit=51',
      'limit=1.5',
      'limit=invalid',
      'limit=1&limit=2',
      'history=false',
      'unexpected=true',
      'afterCreatedAtMs=0',
      `afterEvaluationId=${detailId}`,
      `afterCreatedAtMs=-1&afterEvaluationId=${detailId}`,
      'afterCreatedAtMs=0&afterEvaluationId=invalid',
    ]) {
      const refused = await http({ port: core.port, path: `/api/v1/evolution/evaluations?${query}`, headers: readHeaders });
      expect(refused.status, `${query}: ${refused.body}`).toBe(400);
    }
    for (const [query, length] of [
      ['', 25],
      ['?limit=1', 1],
      ['?limit=50', 26],
    ] as const) {
      const response = await http({ port: core.port, path: `/api/v1/evolution/evaluations${query}`, headers: readHeaders });
      expect(response.status, response.body).toBe(200);
      const result = JSON.parse(response.body);
      expect(result.items).toHaveLength(length);
      expect(result.items[0].evaluationId).toBe(detailId);
      expect(result.nextCursor === null).toBe(length === 26);
    }
    const repeated = await http({ port: core.port, path: '/api/v1/evolution/evaluations?limit=25&history=true', headers: readHeaders });
    expect(repeated.status, repeated.body).toBe(200);
    expect(JSON.parse(repeated.body)).toEqual(page);
    insertEvaluation(randomUUID(), 27);

    const cursor = page.nextCursor;
    if (cursor === null) throw new Error('expected a second evaluation page');
    const secondQuery = new URLSearchParams({
      limit: '25',
      history: 'true',
      afterCreatedAtMs: String(cursor.createdAtMs),
      afterEvaluationId: cursor.evaluationId,
    });
    const second = await http({ port: core.port, path: `/api/v1/evolution/evaluations?${secondQuery}`, headers: readHeaders });
    expect(second.status, second.body).toBe(200);
    expect(JSON.parse(second.body)).toEqual({ items: [expect.objectContaining({ evaluationId: evaluationIds[0] })], nextCursor: null });

    const firstDetail = await http({ port: core.port, path: `/api/v1/evolution/evaluations/${detailId}`, headers: readHeaders });
    expect(firstDetail.status, firstDetail.body).toBe(200);
    expect(JSON.parse(firstDetail.body)).toMatchObject({
      evaluation: { unitCounts: { training: 3, verification: 3, unavailableOutput: 0 } },
      units: Array.from({ length: 5 }, (_, ordinal) => ({ ordinal })),
      nextOrdinal: 4,
    });
    const secondDetail = await http({ port: core.port, path: `/api/v1/evolution/evaluations/${detailId}?afterOrdinal=4`, headers: readHeaders });
    expect(secondDetail.status, secondDetail.body).toBe(200);
    expect(JSON.parse(secondDetail.body)).toMatchObject({ units: [{ ordinal: 5 }], nextOrdinal: null });
    for (const query of ['afterOrdinal=-2', 'afterOrdinal=100', 'afterOrdinal=0.5', 'afterOrdinal=invalid', 'afterOrdinal=0&afterOrdinal=1', 'extra=1']) {
      const response = await http({ port: core.port, path: `/api/v1/evolution/evaluations/${detailId}?${query}`, headers: readHeaders });
      expect(response.status, query).toBe(400);
    }
    for (const query of ['afterOrdinal=-1', '']) {
      const response = await http({ port: core.port, path: `/api/v1/evolution/evaluations/${detailId}?${query}`, headers: readHeaders });
      expect(response.status, response.body).toBe(200);
      expect(JSON.parse(response.body)).toEqual(JSON.parse(firstDetail.body));
    }
    const upper = await http({ port: core.port, path: `/api/v1/evolution/evaluations/${detailId}?afterOrdinal=99`, headers: readHeaders });
    expect(upper.status, upper.body).toBe(200);
    expect(JSON.parse(upper.body)).toMatchObject({ units: [], nextOrdinal: null });
    const empty = await http({ port: core.port, path: `/api/v1/evolution/evaluations/${detailId}?afterOrdinal=`, headers: readHeaders });
    expect(empty.status, empty.body).toBe(200);
    expect(JSON.parse(empty.body)).toMatchObject({ units: Array.from({ length: 5 }, (_, index) => ({ ordinal: index + 1 })), nextOrdinal: null });
    expect((await http({ port: core.port, path: '/api/v1/evolution/evaluations/invalid-id', headers: readHeaders })).status).toBe(400);
    expect((await http({ port: core.port, path: `/api/v1/evolution/evaluations/${randomUUID()}`, headers: readHeaders })).status).toBe(404);
  });

  it('projects owner suspension and invalid input, respects dismissal, then closes both when owner facts recover', async () => {
    const { core, commandHeaders } = await fixture();
    const enabled = await http({
      port: core.port,
      path: '/api/v1/evolution/configure',
      method: 'POST',
      headers: commandHeaders,
      body: JSON.stringify({ commandId: randomUUID(), expectedRevision: 0, mode: 'BOUNDED_AUTO' as const, remoteAttemptBudget: 0 }),
    });
    expect(enabled.status, enabled.body).toBe(200);
    const { programmeId } = JSON.parse(enabled.body) as { programmeId: string };
    const evaluationId = randomUUID();
    const candidateId = randomUUID();
    core.stack.db.run(
      `INSERT INTO ev_candidates
         (candidate_id,programme_id,target,bundle_json,payload_digest,training_evaluation_id,
          prediction_json,rationale_code,binding_json,producer_version,created_at_ms,proposal_expires_at_ms)
       VALUES (?,?,'CONTEXT_SELECTION_V1','{}','synthetic',?,'{}','TEST','{}','v1',1,9999999999999)`,
      candidateId,
      programmeId,
      evaluationId,
    );
    core.stack.db.run(
      `INSERT INTO ev_evaluations
         (evaluation_id,programme_id,mode,intent,target,candidate_id,state,metric_version,
          valid_until_ms,restore_epoch,activation_precondition_json,execution_binding_json,
          input_validity_json,result_json,created_at_ms,updated_at_ms)
       VALUES (?,?,'OFFLINE','NEW_CANDIDATE','CONTEXT_SELECTION_V1',?,'INVALIDATED','v1',
               9999999999999,0,'{}','{}','{}','{"reasonCode":"DEPENDENCY_DELETED"}',1,1)`,
      evaluationId,
      programmeId,
      candidateId,
    );
    core.stack.db.run(
      `UPDATE ev_policy_state SET state = 'SUSPENDED', active_candidate_id = ?, active_evaluation_id = ?,
         active_approval_id = ?, reason_code = 'DEPENDENCY_DELETED', revision = revision + 1
       WHERE programme_id = ?`,
      candidateId,
      evaluationId,
      randomUUID(),
      programmeId,
    );
    const attention = await http({ port: core.port, path: '/api/v1/needs-attention', headers: commandHeaders });
    expect(attention.status, attention.body).toBe(200);
    const issues = (JSON.parse(attention.body) as { issues: Array<{ issueId: string; code: string }> }).issues;
    expect(issues.map((issue) => issue.code)).toEqual(expect.arrayContaining(['EVOLUTION_POLICY_SUSPENDED', 'EVOLUTION_INPUT_UNAVAILABLE']));
    const inputIssue = issues.find((issue) => issue.code === 'EVOLUTION_INPUT_UNAVAILABLE');
    if (inputIssue === undefined) throw new Error('input attention issue missing');
    const dismissed = await http({
      port: core.port,
      path: '/api/v1/needs-attention/dismiss',
      method: 'POST',
      headers: commandHeaders,
      body: JSON.stringify({ issueId: inputIssue.issueId }),
    });
    expect(dismissed.status, dismissed.body).toBe(200);
    const afterDismiss = await http({ port: core.port, path: '/api/v1/needs-attention', headers: commandHeaders });
    expect((JSON.parse(afterDismiss.body) as { issues: Array<{ code: string }> }).issues.map((issue) => issue.code)).not.toContain(
      'EVOLUTION_INPUT_UNAVAILABLE',
    );
    core.stack.db.run(`UPDATE ev_evaluations SET state = 'PASS', result_json = NULL, revision = revision + 1 WHERE evaluation_id = ?`, evaluationId);
    core.stack.db.run(`UPDATE ev_policy_state SET state = 'ACTIVE', reason_code = NULL, revision = revision + 1 WHERE programme_id = ?`, programmeId);
    const recovered = await http({ port: core.port, path: '/api/v1/needs-attention', headers: commandHeaders });
    expect((JSON.parse(recovered.body) as { issues: Array<{ code: string }> }).issues.map((issue) => issue.code)).not.toContain('EVOLUTION_POLICY_SUSPENDED');
    expect(core.stack.db.get('SELECT state FROM app_needs_attention WHERE issue_id = ?', inputIssue.issueId)).toEqual({ state: 'resolved' });
  });

  it('serves real disabled state, configures with CAS, grants an explicit scope, and refuses stale safety commands', async () => {
    const { core, readHeaders, commandHeaders } = await fixture();
    const withoutSession = await http({ port: core.port, path: '/api/v1/evolution', headers: { host: readHeaders.host } });
    expect(withoutSession.status).not.toBe(200);
    const initial = await http({ port: core.port, path: '/api/v1/evolution', headers: readHeaders });
    expect(initial.status, initial.body).toBe(200);
    expect(JSON.parse(initial.body)).toMatchObject({
      mode: 'ARRANGE_ONLY',
      canLearn: false,
      canUseValidated: false,
      revision: 0,
      programmeId: null,
      policy: null,
      nudge: null,
    });
    const configure = { commandId: randomUUID(), expectedRevision: 0, mode: 'BOUNDED_AUTO' as const, remoteAttemptBudget: 0 };
    const noCsrf = await http({
      port: core.port,
      path: '/api/v1/evolution/configure',
      method: 'POST',
      headers: { ...readHeaders, 'content-type': 'application/json' },
      body: JSON.stringify(configure),
    });
    expect(noCsrf.status).not.toBe(200);
    const enabled = await http({
      port: core.port,
      path: '/api/v1/evolution/configure',
      method: 'POST',
      headers: commandHeaders,
      body: JSON.stringify(configure),
    });
    expect(enabled.status, enabled.body).toBe(200);
    const overview = JSON.parse(enabled.body) as {
      programmeId: string;
      mode: string;
      canLearn: boolean;
      canUseValidated: boolean;
      revision: number;
      commandGeneration: number;
      policy: { revision: number };
    };
    expect(overview).toMatchObject({ mode: 'BOUNDED_AUTO', canLearn: true, canUseValidated: true, revision: 1, commandGeneration: 1 });
    const replay = await http({
      port: core.port,
      path: '/api/v1/evolution/configure',
      method: 'POST',
      headers: commandHeaders,
      body: JSON.stringify(configure),
    });
    expect(JSON.parse(replay.body)).toMatchObject({ programmeId: overview.programmeId, revision: 1 });
    const connection = core.stack.userControl.getPrimaryAgentConnection(CODEX_AGENT_TYPE);
    if (connection === null) throw new Error('isolated Agent registration missing');
    const grant = await http({
      port: core.port,
      path: '/api/v1/evolution/grants',
      method: 'POST',
      headers: commandHeaders,
      body: JSON.stringify({ programmeId: overview.programmeId, agentRegistrationId: connection.agentRegistrationId, sourceScope: { mode: 'ANY' } }),
    });
    expect(grant.status, grant.body).toBe(200);
    expect(JSON.parse(grant.body)).toMatchObject({ permissionId: expect.any(String), generation: expect.any(Number) });
    const page = await http({ port: core.port, path: '/api/v1/evolution/evaluations?limit=25', headers: readHeaders });
    expect(page.status, page.body).toBe(200);
    expect(JSON.parse(page.body)).toEqual({ items: [], nextCursor: null });
    const manual = {
      commandId: randomUUID(),
      intent: 'NEW_CANDIDATE',
      component: 'CONTEXT_SELECTION_V1',
      inputScope: { kind: 'DISCOVERED' },
      expectedCommandGeneration: overview.commandGeneration,
      expectedBaselineRevision: overview.policy.revision,
    };
    const emptyInput = await http({
      port: core.port,
      path: '/api/v1/evolution/evaluations',
      method: 'POST',
      headers: commandHeaders,
      body: JSON.stringify(manual),
    });
    expect(emptyInput.status, emptyInput.body).toBe(422);
    expect(core.stack.db.get('SELECT COUNT(*) AS count FROM ev_evaluations')).toEqual({ count: 0 });
    const staleGeneration = await http({
      port: core.port,
      path: '/api/v1/evolution/evaluations',
      method: 'POST',
      headers: commandHeaders,
      body: JSON.stringify({ ...manual, commandId: randomUUID(), expectedCommandGeneration: overview.commandGeneration - 1 }),
    });
    expect(staleGeneration.status).toBe(409);
    const extraPayload = await http({
      port: core.port,
      path: '/api/v1/evolution/evaluations',
      method: 'POST',
      headers: commandHeaders,
      body: JSON.stringify({ ...manual, candidateId: randomUUID() }),
    });
    expect(extraPayload.status).toBe(400);
    const history = await http({ port: core.port, path: '/api/v1/evolution/evaluations?limit=25&history=true', headers: readHeaders });
    expect(history.status, history.body).toBe(200);
    expect(JSON.parse(history.body)).toEqual({ items: [], nextCursor: null });
    expect((await http({ port: core.port, path: '/api/v1/evolution/evaluations?history=false', headers: readHeaders })).status).toBe(400);
    const unshown = await http({
      port: core.port,
      path: '/api/v1/evolution/nudges/presented',
      method: 'POST',
      headers: commandHeaders,
      body: JSON.stringify({ commandId: randomUUID(), candidateId: randomUUID(), promptRevision: 1 }),
    });
    expect(unshown.status).toBe(409);
    expect(core.stack.db.get<{ count: number }>('SELECT COUNT(*) AS count FROM ev_nudge_presentations')?.count).toBe(0);
    const staleRollback = await http({
      port: core.port,
      path: '/api/v1/evolution/policies/rollback',
      method: 'POST',
      headers: commandHeaders,
      body: JSON.stringify({ commandId: randomUUID(), expectedPolicyRevision: 0 }),
    });
    expect(staleRollback.status).toBe(409);
    const invalidQaQualification = await http({
      port: core.port,
      path: '/api/v1/evolution/policies/qualify-qa',
      method: 'POST',
      headers: commandHeaders,
      body: JSON.stringify({ evaluationId: 'unknown', expectedPolicyRevision: 0 }),
    });
    expect(invalidQaQualification.status).toBe(400);
    const unavailableQaQualification = await http({
      port: core.port,
      path: '/api/v1/evolution/policies/qualify-qa',
      method: 'POST',
      headers: commandHeaders,
      body: JSON.stringify({ evaluationId: randomUUID(), expectedPolicyRevision: 0 }),
    });
    expect(unavailableQaQualification.status).toBe(409);
    const stop = await http({
      port: core.port,
      path: '/api/v1/evolution/configure',
      method: 'POST',
      headers: commandHeaders,
      body: JSON.stringify({ commandId: randomUUID(), expectedRevision: 1, mode: 'ARRANGE_ONLY' as const, remoteAttemptBudget: 0 }),
    });
    expect(stop.status, stop.body).toBe(200);
    expect(JSON.parse(stop.body)).toMatchObject({ mode: 'ARRANGE_ONLY', canLearn: false, canUseValidated: false, revision: 2, policy: { state: 'BASELINE' } });
  });
});
