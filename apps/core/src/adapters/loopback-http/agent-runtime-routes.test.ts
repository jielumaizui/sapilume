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
import { ContextDeadlineExceeded, type ContextPort } from '../../modules/context/context-contract.js';
import { exactDataUseScope } from '../../modules/data-lifecycle/data-lifecycle-contract.js';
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
    expect(JSON.parse(list.body)).toMatchObject({ items: [{ runId: created.runId, latestContext: null, feedbackCount: 0 }] });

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
    expect(core.stack.db.get<{ count: number }>("SELECT COUNT(*) AS count FROM app_activity_log WHERE kind='AGENT_RUN_DELETED'")?.count).toBe(1);

    const repeated = await http({
      port: core.port,
      path: `/api/v1/agent-runs/${encodeURIComponent(created.runId)}`,
      method: 'DELETE',
      headers: { ...commandHeaders, 'content-length': String(Buffer.byteLength(deletionJson)) },
      body: deletionJson,
    });
    expect(repeated.status).toBe(200);
    expect(repeated.body).toBe(deleted.body);
    expect(core.stack.db.get<{ count: number }>("SELECT COUNT(*) AS count FROM app_activity_log WHERE kind='AGENT_RUN_DELETED'")?.count).toBe(1);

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

    const endDeleted = await http({
      port: core.port,
      path: `/api/v1/agent-runs/${encodeURIComponent(created.runId)}/end-coordination`,
      method: 'POST',
      headers: commandHeaders,
      body: JSON.stringify({ commandId: randomUUID(), expectedRevision: deletionBody.expectedRunRevision }),
    });
    expect(endDeleted.status).toBe(410);
    const { 'content-type': _contentType, ...bodylessCommandHeaders } = commandHeaders;
    const dismissDeleted = await http({
      port: core.port,
      path: `/api/v1/agent-runs/${encodeURIComponent(created.runId)}/suggestion-dismissals/DELIVERY_ACCESS_UNAVAILABLE`,
      method: 'PUT',
      headers: bodylessCommandHeaders,
    });
    expect(dismissDeleted.status).toBe(410);

    const afterDelete = await http({ port: core.port, path: `/api/v1/agent-runs/${encodeURIComponent(created.runId)}`, headers: readHeaders });
    expect(afterDelete.status).toBe(410);
    expect(() => core.stack.agentRuntime.ensureNativeRun(input)).toThrowError(expect.objectContaining({ code: 'AGENT_RUNTIME_RUN_DELETED' }));
  });

  it('deletes an unbounded Run fact set in durable owner batches and resumes an expired claim', async () => {
    const { core, readHeaders, commandHeaders } = await fixture();
    const connection = core.stack.userControl.getPrimaryAgentConnection(CODEX_AGENT_TYPE);
    if (connection === null) throw new Error('Codex test registration missing');
    const runInput = {
      turnId: 'large-delete-turn',
      agentRegistrationId: connection.agentRegistrationId,
      connectorInstallationId: 'large-delete-installation',
      agentSessionGeneration: 1,
      nativeSessionId: 'large-delete-session',
      nativeTurnId: 'large-delete-native-turn',
    } as const;
    const run = core.stack.agentRuntime.ensureNativeRun(runInput).record;
    core.stack.db.transaction(() => {
      for (let index = 0; index < 1_201; index += 1) {
        core.stack.db.run(
          `INSERT INTO ar_run_fact_links (
             link_id, run_id, exposure_id, kind, source_id, source_revision_id, evidence_span_id,
             native_session_id, native_turn_id, cognition_id, cognitive_revision_id, ordinal,
             command_id, created_at_ms
           ) VALUES (?, ?, NULL, 'USER_FEEDBACK', ?, ?, ?, NULL, NULL, NULL, NULL, NULL, ?, ?)`,
          `large-link-${index}`,
          run.runId,
          `large-source-${index}`,
          `large-revision-${index}`,
          `large-span-${index}`,
          `large-command-${index}`,
          index,
        );
      }
    });
    const commandId = randomUUID();
    const requestBody = JSON.stringify({ commandId, expectedRunRevision: run.revision, expectedDeletionGeneration: 0 });
    const accepted = await http({
      port: core.port,
      path: `/api/v1/agent-runs/${encodeURIComponent(run.runId)}`,
      method: 'DELETE',
      headers: { ...commandHeaders, 'content-length': String(Buffer.byteLength(requestBody)) },
      body: requestBody,
    });
    expect(accepted.status, accepted.body).toBe(202);
    const operationId = (JSON.parse(accepted.body) as { operationId: string }).operationId;
    expect(core.stack.db.get<{ count: number }>("SELECT COUNT(*) AS count FROM app_activity_log WHERE kind='AGENT_RUN_DELETED'")?.count).toBe(0);
    expect(core.stack.agentRuntime.findRun(run.runId)).not.toBeNull();
    expect(core.stack.db.get<{ count: number }>('SELECT COUNT(*) AS count FROM ar_run_fact_links WHERE run_id = ?', run.runId)?.count).toBe(701);
    expect(
      core.stack.db.all(
        `SELECT participant_name, status FROM dl_lifecycle_participant_results
         WHERE operation_id = ? ORDER BY participant_order`,
        operationId,
      ),
    ).toEqual([
      { participant_name: 'EVOLUTION', status: 'completed' },
      { participant_name: 'CONTEXT_PACKS', status: 'completed' },
      { participant_name: 'AGENT_RUNTIME', status: 'pending' },
    ]);
    expect(() => core.stack.agentRuntime.ensureNativeRun(runInput)).toThrowError(expect.objectContaining({ code: 'AGENT_RUNTIME_RUN_DELETED' }));
    const lateFeedback = await http({
      port: core.port,
      path: `/api/v1/agent-runs/${encodeURIComponent(run.runId)}/feedback`,
      method: 'POST',
      headers: commandHeaders,
      body: JSON.stringify({ exposureId: null, commandId: randomUUID(), text: 'late feedback' }),
    });
    expect(lateFeedback.status).toBe(410);
    const lateEnd = await http({
      port: core.port,
      path: `/api/v1/agent-runs/${encodeURIComponent(run.runId)}/end-coordination`,
      method: 'POST',
      headers: commandHeaders,
      body: JSON.stringify({ commandId: randomUUID(), expectedRevision: run.revision }),
    });
    expect(lateEnd.status).toBe(410);
    const lateStop = await http({
      port: core.port,
      path: `/api/v1/agent-runs/${encodeURIComponent(run.runId)}/stop`,
      method: 'POST',
      headers: commandHeaders,
      body: JSON.stringify({ confirm: true }),
    });
    expect(lateStop.status).toBe(410);
    const { 'content-type': _contentType, ...bodylessHeaders } = commandHeaders;
    const lateDismissal = await http({
      port: core.port,
      path: `/api/v1/agent-runs/${encodeURIComponent(run.runId)}/suggestion-dismissals/DELIVERY_ACCESS_UNAVAILABLE`,
      method: 'PUT',
      headers: bodylessHeaders,
    });
    expect(lateDismissal.status).toBe(410);
    expect(
      core.stack.agentRuntime.reportContextHandoff({
        ...runInput,
        runId: run.runId,
        exposureId: 'late-exposure',
        reportId: 'late-handoff',
        handoff: 'REPORTED',
        observedAtMs: Date.now(),
      }),
    ).toEqual({ outcome: 'RUN_NOT_FOUND', handoff: null });
    expect(
      core.stack.agentRuntime.observeRunBoundary({
        ...runInput,
        eventId: 'late-boundary',
        boundary: 'TERMINAL',
        observedAtMs: Date.now(),
      }),
    ).toBeNull();
    expect(
      core.stack.agentRuntime.linkSourceFact({
        kind: 'SOURCE_RESULT',
        ...runInput,
        sourceId: 'late-source',
        sourceRevisionId: 'late-revision',
        evidenceSpanId: 'late-span',
      }),
    ).toBe(false);

    core.stack.db.run(
      `UPDATE dl_lifecycle_participant_results
       SET status = 'processing', claim_token = 'expired-agent-run-claim', lease_until_ms = 0
       WHERE operation_id = ? AND participant_name = 'AGENT_RUNTIME'`,
      operationId,
    );
    expect(core.stack.dataLifecycle.recoverExpiredClaims(Date.now())).toBeGreaterThanOrEqual(1);
    for (let quantum = 0; quantum < 2; quantum += 1) {
      const claim = core.stack.dataLifecycle.claimDue(Date.now(), 1)[0];
      if (claim === undefined) throw new Error('resumed AgentRuntime deletion claim missing');
      await core.stack.dataLifecycle.executeClaim(claim, new AbortController().signal);
    }

    const completed = await http({ port: core.port, path: `/api/v1/agent-run-deletions/${encodeURIComponent(operationId)}`, headers: readHeaders });
    expect(completed.status, completed.body).toBe(200);
    expect(JSON.parse(completed.body)).toMatchObject({ runId: run.runId, status: 'COMPLETED' });
    expect(core.stack.agentRuntime.findRun(run.runId)).toBeNull();
    expect(core.stack.db.get<{ count: number }>('SELECT COUNT(*) AS count FROM ar_run_fact_links WHERE run_id = ?', run.runId)?.count).toBe(0);
    expect(core.stack.db.all('PRAGMA foreign_key_check')).toEqual([]);
  });

  it('exposes the exact Context Pack id while retained and marks only its content unavailable after expiry', async () => {
    const { core, readHeaders } = await fixture();
    const connection = core.stack.userControl.getPrimaryAgentConnection(CODEX_AGENT_TYPE);
    if (connection === null) throw new Error('Codex test registration missing');
    core.stack.userControl.setAgentConnectionPreference(connection.agentRegistrationId, 'enabled');
    const grant = core.stack.dataLifecycle.grantUse({
      useKind: 'CONTEXT_DELIVERY',
      userId: core.stack.userControl.getState().userId,
      scope: exactDataUseScope({ agent: connection.agentRegistrationId }),
    });
    const deterministic = new DeterministicContextPort();
    const context: ContextPort = {
      prepare: async (request) => {
        const prepared = await deterministic.prepare(request);
        const owner = core.stack.db.get<{ watermark: number; context_watermark: number }>(
          'SELECT watermark, context_watermark FROM cg_owner_state WHERE owner_id = 1',
        );
        if (owner === undefined) throw new Error('Cognition owner state missing');
        const deletionGeneration = core.stack.dataLifecycle.ownerGenerations().deletionGeneration;
        return {
          ...prepared,
          cognitionWatermark: String(owner.watermark),
          contextWatermark: owner.context_watermark,
          retrievalTrace: {
            ...prepared.retrievalTrace,
            evaluatedAtMs: prepared.evaluatedAtMs,
            cognitionWatermark: String(owner.watermark),
            contextWatermark: owner.context_watermark,
            deletionGeneration,
          },
        };
      },
      commit: (prepared, committer) => core.stack.context.commit(prepared, committer),
      readFrozen: (input) => core.stack.context.readFrozen(input),
      explanationSummary: (input) => core.stack.context.explanationSummary(input),
      explain: (input) => core.stack.context.explain(input),
      latestPackForCognition: (cognitionId) => core.stack.context.latestPackForCognition(cognitionId),
      qualifyEvidenceAnswer: (input) => deterministic.qualifyEvidenceAnswer(input),
      evidenceAnswerQualificationStatus: () => deterministic.evidenceAnswerQualificationStatus(),
      close: () => Promise.resolve(),
    };
    const runtime = new AgentRuntime(new SqliteAgentRuntimeRepository(core.stack.db), context, 1_500, () => ({
      eligible: true,
      contextPermissionGeneration: grant.generation,
      deletionGenerationObserved: core.stack.dataLifecycle.ownerGenerations().deletionGeneration,
    }));
    const delivered = await runtime.requestContextForRun(
      {
        turnId: 'route-pack-history-turn',
        userId: core.stack.userControl.getState().userId,
        agentRegistrationId: connection.agentRegistrationId,
        connectorInstallationId: 'route-pack-history-installation',
        agentSessionGeneration: 1,
        nativeSessionId: 'route-pack-history-session',
        nativeTurnId: 'route-pack-history-native-turn',
        contextPermissionGeneration: grant.generation,
        deletionGenerationObserved: 0,
        taskText: 'Use any eligible synthetic cognition.',
        currentCwd: null,
        signal: new AbortController().signal,
      },
      () => 'ALLOWED',
    );
    if ('timedOut' in delivered) throw new Error('unexpected Context timeout');
    expect(delivered.delivery).toMatchObject({ outcome: 'EMPTY', detailCode: null });
    const path = `/api/v1/agent-runs/${encodeURIComponent(delivered.record.runId)}`;
    const retained = JSON.parse((await http({ port: core.port, path, headers: readHeaders })).body) as {
      exposures: Array<{ contextPackIdentity: string | null; contextPackId: string | null }>;
    };
    expect(retained.exposures).toMatchObject([
      {
        contextPackIdentity: delivered.delivery.contextPackIdentity,
        contextPackId: expect.any(String),
      },
    ]);
    const packId = retained.exposures[0]?.contextPackId;
    if (packId === null || packId === undefined) throw new Error('Context Pack id missing');
    const explanation = await http({
      port: core.port,
      path: `/api/v1/context-packs/${encodeURIComponent(packId)}/explanation`,
      headers: readHeaders,
    });
    expect(explanation.status, explanation.body).toBe(200);
    expect(JSON.parse(explanation.body)).toMatchObject({ packId, runId: delivered.record.runId });

    expect(core.stack.context.purgeExpired(Number.MAX_SAFE_INTEGER)).toBe(1);
    const expired = JSON.parse((await http({ port: core.port, path, headers: readHeaders })).body) as {
      exposures: Array<{ contextPackIdentity: string | null; contextPackId: string | null }>;
    };
    expect(expired.exposures).toEqual([
      expect.objectContaining({
        contextPackIdentity: delivered.delivery.contextPackIdentity,
        contextPackId: null,
      }),
    ]);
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
    expect(
      (
        await http({
          port: core.port,
          path: '/api/v1/agent-runs/missing/end-coordination',
          method: 'POST',
          body: JSON.stringify({ commandId: randomUUID(), expectedRevision: 1 }),
        })
      ).status,
    ).not.toBe(200);
    expect(
      (
        await http({
          port: core.port,
          path: '/api/v1/agent-runs/missing/suggestion-dismissals/DELIVERY_ACCESS_UNAVAILABLE',
          method: 'PUT',
        })
      ).status,
    ).not.toBe(200);
    expect(
      (
        await http({
          port: core.port,
          path: '/api/v1/agent-runs/missing/feedback',
          method: 'POST',
          body: JSON.stringify({ exposureId: null, commandId: randomUUID(), text: 'private feedback' }),
        })
      ).status,
    ).not.toBe(200);
  });

  it('records feedback through the owner command, replays once, and exposes only exact references from the Run', async () => {
    const { core, readHeaders, commandHeaders } = await fixture();
    const connection = core.stack.userControl.getPrimaryAgentConnection(CODEX_AGENT_TYPE);
    if (connection === null) throw new Error('Codex test registration missing');
    const run = core.stack.agentRuntime.ensureNativeRun({
      turnId: 'route-feedback-turn',
      agentRegistrationId: connection.agentRegistrationId,
      connectorInstallationId: 'route-feedback-installation',
      agentSessionGeneration: 1,
      nativeSessionId: 'route-feedback-session',
      nativeTurnId: 'route-feedback-native-turn',
    }).record;
    const command = { exposureId: null, commandId: randomUUID(), text: 'Remember this exact user assessment.' };
    const path = `/api/v1/agent-runs/${encodeURIComponent(run.runId)}/feedback`;

    const first = await http({ port: core.port, path, method: 'POST', headers: commandHeaders, body: JSON.stringify(command) });
    expect(first.status, first.body).toBe(201);
    const result = JSON.parse(first.body) as {
      created: boolean;
      state: string;
      sourceId: string;
      sourceRevisionId: string;
      evidenceSpanId: string;
      runRevision: number;
    };
    expect(result).toMatchObject({ created: true, state: 'ACTIVE', runRevision: run.revision + 1 });
    expect(core.stack.sourceEvidence.inspectSource(result.sourceId)?.spans).toMatchObject([
      { evidenceSpanId: result.evidenceSpanId, role: 'USER', quote: command.text },
    ]);

    const detail = await http({ port: core.port, path: `/api/v1/agent-runs/${encodeURIComponent(run.runId)}`, headers: readHeaders });
    expect(detail.status).toBe(200);
    expect(JSON.parse(detail.body)).toMatchObject({
      facts: [
        {
          kind: 'USER_FEEDBACK',
          commandId: command.commandId,
          sourceId: result.sourceId,
          sourceRevisionId: result.sourceRevisionId,
          evidenceSpanId: result.evidenceSpanId,
        },
      ],
    });
    expect(detail.body).not.toContain(command.text);
    const list = await http({ port: core.port, path: '/api/v1/agent-runs', headers: readHeaders });
    expect(JSON.parse(list.body)).toMatchObject({ items: [{ runId: run.runId, feedbackCount: 1 }] });

    const replay = await http({ port: core.port, path, method: 'POST', headers: commandHeaders, body: JSON.stringify(command) });
    expect(replay.status).toBe(200);
    expect(JSON.parse(replay.body)).toEqual({ ...result, created: false });
    expect(core.stack.db.get<{ count: number }>("SELECT COUNT(*) AS count FROM app_activity_log WHERE kind='RUN_FEEDBACK_RECORDED'")?.count).toBe(1);

    const conflict = await http({
      port: core.port,
      path,
      method: 'POST',
      headers: commandHeaders,
      body: JSON.stringify({ ...command, text: 'changed' }),
    });
    expect(conflict.status).toBe(409);
    expect(
      (await http({ port: core.port, path: '/api/v1/agent-runs/missing/feedback', method: 'POST', headers: commandHeaders, body: JSON.stringify(command) }))
        .status,
    ).toBe(404);

    const target = core.stack.sourceEvidence.findSourceDeletionTarget(result.sourceId);
    if (target === null) throw new Error('Feedback source target missing');
    const deletion = core.stack.sourceDeletionCommands.request({ sourceId: result.sourceId, expectedSourceGeneration: target.sourceGeneration });
    expect(deletion.status).toBe('completed');
    const afterSourceDelete = await http({ port: core.port, path, method: 'POST', headers: commandHeaders, body: JSON.stringify(command) });
    expect(afterSourceDelete.status).toBe(200);
    expect(JSON.parse(afterSourceDelete.body)).toMatchObject({ created: false, state: 'DELETED', sourceId: result.sourceId });
  });

  it('keeps a feedback Source when the Run is deleted and rejects late feedback with 410', async () => {
    const { core, commandHeaders } = await fixture();
    const connection = core.stack.userControl.getPrimaryAgentConnection(CODEX_AGENT_TYPE);
    if (connection === null) throw new Error('Codex test registration missing');
    const run = core.stack.agentRuntime.ensureNativeRun({
      turnId: 'route-feedback-delete-turn',
      agentRegistrationId: connection.agentRegistrationId,
      connectorInstallationId: 'route-feedback-delete-installation',
      agentSessionGeneration: 1,
      nativeSessionId: 'route-feedback-delete-session',
      nativeTurnId: 'route-feedback-delete-native-turn',
    }).record;
    const feedback = { exposureId: null, commandId: randomUUID(), text: 'Keep me after Run deletion.' };
    const path = `/api/v1/agent-runs/${encodeURIComponent(run.runId)}/feedback`;
    const recorded = await http({ port: core.port, path, method: 'POST', headers: commandHeaders, body: JSON.stringify(feedback) });
    const recordedBody = JSON.parse(recorded.body) as { sourceId: string; runRevision: number };
    const preview = await http({
      port: core.port,
      path: `/api/v1/agent-runs/${encodeURIComponent(run.runId)}/deletion-previews`,
      method: 'POST',
      headers: commandHeaders,
      body: JSON.stringify({ expectedRunRevision: recordedBody.runRevision }),
    });
    const previewBody = JSON.parse(preview.body) as { runRevision: number; deletionGeneration: number; retainedSourceCount: number };
    expect(previewBody.retainedSourceCount).toBe(1);
    const deleteBody = JSON.stringify({
      commandId: randomUUID(),
      expectedRunRevision: previewBody.runRevision,
      expectedDeletionGeneration: previewBody.deletionGeneration,
    });
    const deleted = await http({
      port: core.port,
      path: `/api/v1/agent-runs/${encodeURIComponent(run.runId)}`,
      method: 'DELETE',
      headers: { ...commandHeaders, 'content-length': String(Buffer.byteLength(deleteBody)) },
      body: deleteBody,
    });
    expect(deleted.status, deleted.body).toBe(200);
    expect(core.stack.sourceEvidence.inspectSource(recordedBody.sourceId)?.source.lifecycleState).toBe('ACTIVE');
    expect((await http({ port: core.port, path, method: 'POST', headers: commandHeaders, body: JSON.stringify(feedback) })).status).toBe(410);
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

  it('ends only Sapilume coordination and dismisses the current suggestion idempotently', async () => {
    const { core, readHeaders, commandHeaders } = await fixture();
    const connection = core.stack.userControl.getPrimaryAgentConnection(CODEX_AGENT_TYPE);
    if (connection === null) throw new Error('Codex test registration missing');
    const runtime = new AgentRuntime(new SqliteAgentRuntimeRepository(core.stack.db), new DeterministicContextPort(), 1_500, () => ({
      eligible: true,
      contextPermissionGeneration: 1,
      deletionGenerationObserved: 0,
    }));
    const created = runtime.ensureNativeRun({
      turnId: 'route-controls-turn',
      agentRegistrationId: connection.agentRegistrationId,
      connectorInstallationId: 'route-controls-installation',
      agentSessionGeneration: 1,
      nativeSessionId: 'route-controls-session',
      nativeTurnId: 'route-controls-native-turn',
    }).record;
    const path = `/api/v1/agent-runs/${encodeURIComponent(created.runId)}`;

    const runStateBeforeRead = core.stack.db.get<{ revision: number; dismissed_reasons: string; end_command_id: string | null }>(
      'SELECT revision, dismissed_reasons, end_command_id FROM ar_run_coordination_records WHERE run_id = ?',
      created.runId,
    );
    const initial = await http({ port: core.port, path, headers: readHeaders });
    expect(initial.status, initial.body).toBe(200);
    expect(JSON.parse(initial.body)).toMatchObject({
      suggestion: {
        reason: 'DELIVERY_ACCESS_UNAVAILABLE',
        detailCode: 'AGENT_CONNECTION_UNAVAILABLE',
        targetPackId: null,
      },
    });
    expect(core.stack.db.get('SELECT revision, dismissed_reasons, end_command_id FROM ar_run_coordination_records WHERE run_id = ?', created.runId)).toEqual(
      runStateBeforeRead,
    );

    const dismissalPath = `${path}/suggestion-dismissals/DELIVERY_ACCESS_UNAVAILABLE`;
    const { 'content-type': _contentType, ...bodylessCommandHeaders } = commandHeaders;
    const bodyfulDismissal = await http({
      port: core.port,
      path: dismissalPath,
      method: 'PUT',
      headers: commandHeaders,
      body: '{}',
    });
    expect(bodyfulDismissal.status).toBe(400);
    const dismissed = await http({ port: core.port, path: dismissalPath, method: 'PUT', headers: bodylessCommandHeaders });
    expect(dismissed.status, dismissed.body).toBe(200);
    const dismissedBody = JSON.parse(dismissed.body) as { changed: boolean; runRevision: number; dismissedReasons: string[] };
    expect(dismissedBody).toEqual({
      runId: created.runId,
      runRevision: created.revision + 1,
      changed: true,
      dismissedReasons: ['DELIVERY_ACCESS_UNAVAILABLE'],
    });
    const repeatedDismissal = await http({ port: core.port, path: dismissalPath, method: 'PUT', headers: bodylessCommandHeaders });
    expect(JSON.parse(repeatedDismissal.body)).toEqual({ ...dismissedBody, changed: false });
    expect(JSON.parse((await http({ port: core.port, path, headers: readHeaders })).body)).toMatchObject({ suggestion: null });

    const endCommand = { commandId: randomUUID(), expectedRevision: dismissedBody.runRevision };
    const staleEnd = await http({
      port: core.port,
      path: `${path}/end-coordination`,
      method: 'POST',
      headers: commandHeaders,
      body: JSON.stringify({ ...endCommand, expectedRevision: endCommand.expectedRevision - 1 }),
    });
    expect(staleEnd.status).toBe(409);
    const ended = await http({
      port: core.port,
      path: `${path}/end-coordination`,
      method: 'POST',
      headers: commandHeaders,
      body: JSON.stringify(endCommand),
    });
    expect(ended.status, ended.body).toBe(200);
    expect(JSON.parse(ended.body)).toMatchObject({
      runId: created.runId,
      outcome: 'ENDED',
      changed: true,
      closeReason: 'USER_END_COORDINATION',
      runRevision: dismissedBody.runRevision + 1,
    });
    const replay = await http({
      port: core.port,
      path: `${path}/end-coordination`,
      method: 'POST',
      headers: commandHeaders,
      body: JSON.stringify({ ...endCommand, expectedRevision: 1 }),
    });
    expect(JSON.parse(replay.body)).toMatchObject({ outcome: 'ENDED', changed: false, closeReason: 'USER_END_COORDINATION' });
    const dismissEnded = await http({ port: core.port, path: dismissalPath, method: 'PUT', headers: bodylessCommandHeaders });
    expect(dismissEnded.status).toBe(409);
    const stop = await http({
      port: core.port,
      path: `${path}/stop`,
      method: 'POST',
      headers: commandHeaders,
      body: JSON.stringify({ confirm: true }),
    });
    expect(JSON.parse(stop.body)).toMatchObject({ outcome: 'UNSUPPORTED_BY_CONNECTOR' });
    expect(runtime.findRun(created.runId)).toMatchObject({ state: 'ENDED', closeReason: 'USER_END_COORDINATION' });
    expect(core.stack.db.get<{ count: number }>("SELECT COUNT(*) AS count FROM ar_run_fact_links WHERE kind = 'USER_FEEDBACK'")?.count).toBe(0);
  });

  it('offers only a supported Codex explicit refresh and withdraws it when the two-refresh budget is exhausted', async () => {
    const { core, readHeaders } = await fixture();
    const connection = core.stack.userControl.getPrimaryAgentConnection(CODEX_AGENT_TYPE);
    if (connection === null) throw new Error('Codex test registration missing');
    core.stack.userControl.setAgentConnectionPreference(connection.agentRegistrationId, 'enabled');
    const grant = core.stack.dataLifecycle.grantUse({
      useKind: 'CONTEXT_DELIVERY',
      userId: core.stack.userControl.getState().userId,
      scope: exactDataUseScope({ agent: connection.agentRegistrationId }),
    });
    const context = new DeterministicContextPort();
    context.prepare = () => Promise.reject(new ContextDeadlineExceeded());
    const runtime = new AgentRuntime(new SqliteAgentRuntimeRepository(core.stack.db), context, 1_500, () => ({
      eligible: true,
      contextPermissionGeneration: grant.generation,
      deletionGenerationObserved: 0,
    }));
    const input = {
      turnId: 'route-refresh-suggestion-turn',
      userId: core.stack.userControl.getState().userId,
      agentRegistrationId: connection.agentRegistrationId,
      connectorInstallationId: 'route-refresh-suggestion-installation',
      agentSessionGeneration: 1,
      nativeSessionId: 'route-refresh-suggestion-session',
      nativeTurnId: 'route-refresh-suggestion-native-turn',
      contextPermissionGeneration: grant.generation,
      deletionGenerationObserved: 0,
      currentCwd: null,
      signal: new AbortController().signal,
    } as const;
    const initial = await runtime.requestContextForRun({ ...input, taskText: 'initial query' }, () => 'ALLOWED');
    const path = `/api/v1/agent-runs/${encodeURIComponent(initial.record.runId)}`;

    expect(JSON.parse((await http({ port: core.port, path, headers: readHeaders })).body)).toMatchObject({
      suggestion: { reason: 'CONTEXT_ATTEMPT_FAILED', detailCode: 'CONTEXT_DEADLINE_EXCEEDED', targetPackId: null, canRequestExplicitContext: true },
    });

    const first = await runtime.requestExplicitContext(
      {
        ...input,
        runId: initial.record.runId,
        baseExposureId: initial.delivery.exposureId,
        requestId: randomUUID(),
        queryText: 'first explicit query',
      },
      () => 'ALLOWED',
    );
    await runtime.requestExplicitContext(
      {
        ...input,
        runId: initial.record.runId,
        baseExposureId: first.delivery.exposureId,
        requestId: randomUUID(),
        queryText: 'second explicit query',
      },
      () => 'ALLOWED',
    );
    expect(JSON.parse((await http({ port: core.port, path, headers: readHeaders })).body)).toMatchObject({
      suggestion: { reason: 'CONTEXT_ATTEMPT_FAILED', canRequestExplicitContext: false },
    });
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
