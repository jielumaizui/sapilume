import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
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
  it('serves real disabled state, configures with CAS, grants an explicit scope, and refuses stale safety commands', async () => {
    const { core, readHeaders, commandHeaders } = await fixture();
    const withoutSession = await http({ port: core.port, path: '/api/v1/evolution', headers: { host: readHeaders.host } });
    expect(withoutSession.status).not.toBe(200);
    const initial = await http({ port: core.port, path: '/api/v1/evolution', headers: readHeaders });
    expect(initial.status, initial.body).toBe(200);
    expect(JSON.parse(initial.body)).toMatchObject({ enabled: false, revision: 0, programmeId: null, policy: null, nudge: null });
    const configure = { commandId: randomUUID(), expectedRevision: 0, enabled: true, remoteAttemptBudget: 0 };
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
      enabled: boolean;
      revision: number;
      commandGeneration: number;
      policy: { revision: number };
    };
    expect(overview).toMatchObject({ enabled: true, revision: 1, commandGeneration: 1 });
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
      body: JSON.stringify({ commandId: randomUUID(), expectedRevision: 1, enabled: false, remoteAttemptBudget: 0 }),
    });
    expect(stop.status, stop.body).toBe(200);
    expect(JSON.parse(stop.body)).toMatchObject({ enabled: false, revision: 2, policy: { state: 'BASELINE' } });
  });
});
