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
import { SqliteAgentRuntimeRepository } from '../sqlite/agent-runtime-repository.js';
import { AgentRuntime } from '../../modules/agent-runtime/agent-runtime.js';
import type { ContextPort } from '../../modules/context/context-contract.js';
import { DeterministicContextPort } from '../../test-support/deterministic-context.js';

const roots: string[] = [];
const cores: RunningCore[] = [];

afterEach(async () => {
  while (cores.length > 0) await cores.pop()!.close();
  while (roots.length > 0) rmSync(roots.pop()!, { recursive: true, force: true });
});

async function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'sapilume-agent-runtime-http-'));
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
  if (ticket === null) throw new Error('missing web bootstrap ticket');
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

describe('AgentRuntime Control Center routes', () => {
  it('reads a bounded Run history and deletes through the DL tombstone before blocking late recreation', async () => {
    const { core, readHeaders, commandHeaders } = await fixture();
    const connection = core.stack.userControl.getPrimaryAgentConnection(CODEX_AGENT_TYPE);
    if (connection === null) throw new Error('Codex test registration missing');
    const input = {
      turnId: 'route-turn-1',
      agentRegistrationId: connection.agentRegistrationId,
      connectorInstallationId: 'route-installation-1',
      agentSessionGeneration: 1,
      nativeSessionId: 'route-session-1',
      nativeTurnId: 'route-native-turn-1',
    } as const;
    const created = core.stack.agentRuntime.ensureNativeRun(input).record;

    const list = await http({ port: core.port, path: '/api/v1/agent-runs?limit=1', headers: readHeaders });
    expect(list.status).toBe(200);
    expect(JSON.parse(list.body)).toMatchObject({ items: [{ runId: created.runId, latestContext: null }] });

    const detail = await http({ port: core.port, path: `/api/v1/agent-runs/${encodeURIComponent(created.runId)}`, headers: readHeaders });
    expect(detail.status).toBe(200);
    expect(JSON.parse(detail.body)).toMatchObject({ run: { runId: created.runId }, exposures: [], facts: [] });

    const preview = await http({
      port: core.port,
      path: `/api/v1/agent-runs/${encodeURIComponent(created.runId)}/deletion-previews`,
      method: 'POST',
      headers: commandHeaders,
      body: JSON.stringify({ expectedRunRevision: created.revision }),
    });
    expect(preview.status).toBe(200);
    const previewBody = JSON.parse(preview.body) as { runRevision: number; deletionGeneration: number };
    const commandId = randomUUID();
    const deletionBody = {
      commandId,
      expectedRunRevision: previewBody.runRevision,
      expectedDeletionGeneration: previewBody.deletionGeneration,
    };
    const deletionJson = JSON.stringify(deletionBody);
    const staleGenerationJson = JSON.stringify({ ...deletionBody, expectedDeletionGeneration: previewBody.deletionGeneration + 1 });
    const staleGeneration = await http({
      port: core.port,
      path: `/api/v1/agent-runs/${encodeURIComponent(created.runId)}`,
      method: 'DELETE',
      headers: { ...commandHeaders, 'content-length': String(Buffer.byteLength(staleGenerationJson)) },
      body: staleGenerationJson,
    });
    expect(staleGeneration.status).toBe(409);
    expect(core.stack.agentRuntime.findRun(created.runId)).not.toBeNull();

    const deleted = await http({
      port: core.port,
      path: `/api/v1/agent-runs/${encodeURIComponent(created.runId)}`,
      method: 'DELETE',
      headers: { ...commandHeaders, 'content-length': String(Buffer.byteLength(deletionJson)) },
      body: deletionJson,
    });
    expect(deleted.status, deleted.body).toBe(200);
    expect(JSON.parse(deleted.body)).toMatchObject({ runId: created.runId, status: 'COMPLETED' });

    const repeated = await http({
      port: core.port,
      path: `/api/v1/agent-runs/${encodeURIComponent(created.runId)}`,
      method: 'DELETE',
      headers: { ...commandHeaders, 'content-length': String(Buffer.byteLength(deletionJson)) },
      body: deletionJson,
    });
    expect(repeated.status).toBe(200);
    expect(repeated.body).toBe(deleted.body);

    const conflictingJson = JSON.stringify({ ...deletionBody, expectedRunRevision: deletionBody.expectedRunRevision + 1 });
    const conflicting = await http({
      port: core.port,
      path: `/api/v1/agent-runs/${encodeURIComponent(created.runId)}`,
      method: 'DELETE',
      headers: { ...commandHeaders, 'content-length': String(Buffer.byteLength(conflictingJson)) },
      body: conflictingJson,
    });
    expect(conflicting.status).toBe(409);

    const newCommandJson = JSON.stringify({ ...deletionBody, commandId: randomUUID() });
    const newCommand = await http({
      port: core.port,
      path: `/api/v1/agent-runs/${encodeURIComponent(created.runId)}`,
      method: 'DELETE',
      headers: { ...commandHeaders, 'content-length': String(Buffer.byteLength(newCommandJson)) },
      body: newCommandJson,
    });
    expect(newCommand.status).toBe(410);

    const afterDelete = await http({ port: core.port, path: `/api/v1/agent-runs/${encodeURIComponent(created.runId)}`, headers: readHeaders });
    expect(afterDelete.status).toBe(410);
    expect(() => core.stack.agentRuntime.ensureNativeRun(input)).toThrowError(expect.objectContaining({ code: 'AGENT_RUNTIME_RUN_DELETED' }));
  });

  it('rejects unauthenticated reads and deletion commands', async () => {
    const { core } = await fixture();
    expect((await http({ port: core.port, path: '/api/v1/agent-runs' })).status).not.toBe(200);
    expect((await http({ port: core.port, path: '/api/v1/agent-runs/missing', method: 'DELETE', body: '{}' })).status).not.toBe(200);
    expect(
      (
        await http({
          port: core.port,
          path: '/api/v1/agent-runs/missing/stop',
          method: 'POST',
          body: JSON.stringify({ confirm: true }),
        })
      ).status,
    ).not.toBe(200);
  });

  it('persists the honest unsupported stop result without ending the Run', async () => {
    const { core, readHeaders, commandHeaders } = await fixture();
    const connection = core.stack.userControl.getPrimaryAgentConnection(CODEX_AGENT_TYPE);
    if (connection === null) throw new Error('Codex test registration missing');
    const created = core.stack.agentRuntime.ensureNativeRun({
      turnId: 'route-stop-turn',
      agentRegistrationId: connection.agentRegistrationId,
      connectorInstallationId: 'route-stop-installation',
      agentSessionGeneration: 1,
      nativeSessionId: 'route-stop-session',
      nativeTurnId: 'route-stop-native-turn',
    }).record;

    const stopped = await http({
      port: core.port,
      path: `/api/v1/agent-runs/${encodeURIComponent(created.runId)}/stop`,
      method: 'POST',
      headers: commandHeaders,
      body: JSON.stringify({ confirm: true }),
    });
    expect(stopped.status, stopped.body).toBe(200);
    expect(JSON.parse(stopped.body)).toMatchObject({ runId: created.runId, outcome: 'UNSUPPORTED_BY_CONNECTOR' });
    expect(core.stack.agentRuntime.findRun(created.runId)).toMatchObject({
      state: 'OPEN',
      runStopResult: 'UNSUPPORTED_BY_CONNECTOR',
      revision: created.revision + 1,
    });

    const repeated = await http({
      port: core.port,
      path: `/api/v1/agent-runs/${encodeURIComponent(created.runId)}/stop`,
      method: 'POST',
      headers: commandHeaders,
      body: JSON.stringify({ confirm: true }),
    });
    expect(repeated.status, repeated.body).toBe(200);
    expect(core.stack.agentRuntime.findRun(created.runId)?.revision).toBe(created.revision + 1);

    const detail = await http({ port: core.port, path: `/api/v1/agent-runs/${encodeURIComponent(created.runId)}`, headers: readHeaders });
    expect(JSON.parse(detail.body)).toMatchObject({
      run: { state: 'OPEN', runStopResult: 'UNSUPPORTED_BY_CONNECTOR', revision: created.revision + 1 },
    });

    const missing = await http({
      port: core.port,
      path: '/api/v1/agent-runs/missing/stop',
      method: 'POST',
      headers: commandHeaders,
      body: JSON.stringify({ confirm: true }),
    });
    expect(missing.status).toBe(404);
  });

  it('returns the typed deleted result when deletion wins between Context prepare and commit', async () => {
    const { core, commandHeaders } = await fixture();
    const connection = core.stack.userControl.getPrimaryAgentConnection(CODEX_AGENT_TYPE);
    if (connection === null) throw new Error('Codex test registration missing');
    const deterministic = new DeterministicContextPort('late context');
    let releasePrepare!: () => void;
    let markPreparing!: () => void;
    const preparing = new Promise<void>((resolve) => {
      markPreparing = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      releasePrepare = resolve;
    });
    const context: ContextPort = {
      prepare: async (request) => {
        markPreparing();
        await gate;
        return deterministic.prepare(request);
      },
      commit: (prepared, committer) => deterministic.commit(prepared, committer),
      readFrozen: (input) => deterministic.readFrozen(input),
      explanationSummary: (input) => deterministic.explanationSummary(input),
      explain: () => null,
      latestPackForCognition: () => null,
      qualifyEvidenceAnswer: (input) => deterministic.qualifyEvidenceAnswer(input),
      evidenceAnswerQualificationStatus: () => deterministic.evidenceAnswerQualificationStatus(),
      close: () => Promise.resolve(),
    };
    const runtime = new AgentRuntime(
      new SqliteAgentRuntimeRepository(core.stack.db),
      context,
      1_500,
      () => ({ eligible: true, contextPermissionGeneration: 1, deletionGenerationObserved: 0 }),
      (runKey) => core.stack.dataLifecycle.agentRunDeletionBarrier(runKey) !== null,
    );
    const pending = runtime.requestContextForRun(
      {
        turnId: 'route-race-turn',
        userId: core.stack.userControl.getState().userId,
        agentRegistrationId: connection.agentRegistrationId,
        connectorInstallationId: 'route-installation-race',
        agentSessionGeneration: 1,
        nativeSessionId: 'route-session-race',
        nativeTurnId: 'route-native-turn-race',
        contextPermissionGeneration: 1,
        deletionGenerationObserved: 0,
        taskText: 'late Context must not survive deletion',
        currentCwd: null,
        signal: new AbortController().signal,
      },
      () => 'ALLOWED',
    );
    const settled = pending.catch(() => undefined);
    await preparing;
    const run = runtime.listRuns({ agentRegistrationId: connection.agentRegistrationId, state: 'OPEN', after: null, limit: 10 }).runs[0];
    if (run === undefined) throw new Error('PREPARING Run missing');
    const preview = await http({
      port: core.port,
      path: `/api/v1/agent-runs/${encodeURIComponent(run.runId)}/deletion-previews`,
      method: 'POST',
      headers: commandHeaders,
      body: JSON.stringify({ expectedRunRevision: run.revision }),
    });
    const previewBody = JSON.parse(preview.body) as { runRevision: number; deletionGeneration: number };
    const deletionJson = JSON.stringify({
      commandId: randomUUID(),
      expectedRunRevision: previewBody.runRevision,
      expectedDeletionGeneration: previewBody.deletionGeneration,
    });
    const deletion = await http({
      port: core.port,
      path: `/api/v1/agent-runs/${encodeURIComponent(run.runId)}`,
      method: 'DELETE',
      headers: { ...commandHeaders, 'content-length': String(Buffer.byteLength(deletionJson)) },
      body: deletionJson,
    });
    expect(deletion.status, deletion.body).toBe(200);

    releasePrepare();
    await expect(pending).rejects.toMatchObject({
      code: 'AGENT_RUNTIME_COMMIT_REJECTED',
      outcome: 'REJECTED',
      runId: run.runId,
      exposureId: expect.any(String),
    });
    expect(core.stack.db.get<{ count: number }>('SELECT COUNT(*) AS count FROM ct_context_packs')?.count).toBe(0);
    expect(core.stack.db.get<{ count: number }>('SELECT COUNT(*) AS count FROM ar_run_fact_links')?.count).toBe(0);
    expect(core.stack.agentRuntime.findRun(run.runId)).toBeNull();
    await settled;
  });
});
