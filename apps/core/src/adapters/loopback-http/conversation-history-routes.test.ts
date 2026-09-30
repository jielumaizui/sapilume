import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { openControlCenter } from '../../composition/control-center-launcher.js';
import { type RunningCore, startCore } from '../../composition/root.js';
import { exactDataUseScope } from '../../modules/data-lifecycle/data-lifecycle-contract.js';
import {
  type ConversationHistoryRangeReport,
  type ConversationHistoryReader,
  historyEventContentCut,
} from '../../modules/source-evidence/source-conversation-history-contract.js';
import { CODEX_AGENT_TYPE } from '../../modules/user-control/agent-catalog.js';
import { FakePlatformAdapter } from '../../platform/platform-adapter.js';
import { freePort, loopbackHttp as http } from '../../test-support/core-start-fixture.js';
import { ISOLATED_AGENT_PROBES } from '../../test-support/isolated-agent-probes.mjs';
import type { CodexHistorySource } from '../codex/codex-conversation-history-reader.js';

const tempDirectories: string[] = [];
const runningCores: RunningCore[] = [];

afterEach(async () => {
  if (process.platform === 'win32') {
    const failures: unknown[] = [];
    for (const core of runningCores.splice(0).reverse()) {
      try {
        await core.close();
      } catch (error) {
        failures.push(error);
      }
    }
    for (const root of tempDirectories.splice(0).reverse()) {
      try {
        rmSync(root, { recursive: true, force: true });
      } catch (error) {
        failures.push(error);
      }
    }
    if (failures.length > 0) throw new AggregateError(failures, 'history routes fixture cleanup failed');
    return;
  }
  while (runningCores.length > 0) await runningCores.pop()?.close();
  while (tempDirectories.length > 0) rmSync(tempDirectories.pop()!, { recursive: true, force: true });
});

/** Synthetic transcript fixture; the composition resolves it by reader identity. */
class RouteTestHistoryReader implements ConversationHistoryReader {
  readonly readerId = 'route-test-history-reader';
  readonly readerVersion = 1;
  pages: Array<{
    ranges: readonly ConversationHistoryRangeReport[];
    nextCursor: string | null;
    complete: boolean;
  }> = [];
  readonly events = new Map<
    string,
    readonly {
      nativeTurnId: string;
      eventKind: 'USER_PROMPT_SUBMITTED' | 'ASSISTANT_STOP_OBSERVED';
      payload: string;
      occurredAtMs: number | null;
      stopCycle: number | null;
    }[]
  >();
  readonly describeCalls: Array<string | null> = [];

  async describeRanges(input: Parameters<ConversationHistoryReader['describeRanges']>[0]) {
    this.describeCalls.push(input.cursor);
    const page = this.pages.shift();
    if (page === undefined) return { ranges: [], nextCursor: input.cursor, complete: true };
    return {
      ranges: page.ranges.map((range) => {
        const rangeEvents = this.events.get(range.nativeRangeKey);
        return rangeEvents === undefined || range.fidelity === 'UNAVAILABLE' ? range : { ...range, ...historyEventContentCut(rangeEvents) };
      }),
      nextCursor: page.nextCursor,
      complete: page.complete,
    };
  }

  async readRangeEvents(input: Parameters<ConversationHistoryReader['readRangeEvents']>[0]) {
    return {
      events: [...(this.events.get(input.nativeRangeKey) ?? [])],
      nextCursor: null,
      complete: true,
    };
  }
}

function rangeReport(nativeRangeKey: string, fidelity: ConversationHistoryRangeReport['fidelity'], plannedEventCount: number): ConversationHistoryRangeReport {
  const contentCut = fidelity === 'UNAVAILABLE' ? { contentSha256: null, contentByteLength: 0 } : historyEventContentCut([]);
  return {
    nativeRangeKey,
    fidelity,
    missingReason: fidelity === 'UNAVAILABLE' || fidelity === 'ORIGINAL_PARTIAL' ? 'native log segment rotated away' : null,
    compressionSource: fidelity === 'COMPRESSED' ? 'native compaction marker' : null,
    estimatedLossNote: fidelity === 'COMPRESSED' ? 'tool outputs folded into the summary' : null,
    plannedEventCount,
    ...contentCut,
  };
}

async function fixture(reader: RouteTestHistoryReader, codexHistorySource?: CodexHistorySource) {
  const dataDir = mkdtempSync(join(tmpdir(), 'sapilume-history-http-'));
  tempDirectories.push(dataDir);
  const uiDir = join(dataDir, 'ui');
  mkdirSync(join(uiDir, 'assets'), { recursive: true });
  writeFileSync(join(uiDir, 'index.html'), '<!doctype html><title>Sapilume</title>');
  const platform = new FakePlatformAdapter(dataDir);
  const core = await startCore({
    dataDir,
    uiDir,
    platform,
    port: await freePort(),
    autoOpen: false,
    ...ISOLATED_AGENT_PROBES,
    conversationHistoryReaders: [reader],
    codexHistorySource,
  });
  runningCores.push(core);
  const canonical = new URL(core.url);
  const opened = await openControlCenter({ runtimeRoot: dataDir }, platform);
  const ticket = new URLSearchParams(new URL(opened.openUrl).hash.slice(1)).get('sapilume-bootstrap');
  if (ticket === null) throw new Error('missing browser ticket');
  const bootstrapped = await http({
    port: core.port,
    path: '/api/v1/session/bootstrap',
    method: 'POST',
    headers: {
      host: canonical.host,
      origin: canonical.origin,
      'content-type': 'application/json',
    },
    body: JSON.stringify({ ticket }),
  });
  expect(bootstrapped.status).toBe(200);
  const session = JSON.parse(bootstrapped.body) as { sessionToken: string; csrfToken: string };
  const readHeaders = {
    host: canonical.host,
    origin: canonical.origin,
    'x-sapilume-web-session': session.sessionToken,
  };
  const commandHeaders = {
    ...readHeaders,
    'content-type': 'application/json',
    'x-sapilume-csrf': session.csrfToken,
  };
  return { core, readHeaders, commandHeaders };
}

/** Registers one agent + one history stream through the composition's own owner APIs. */
async function seedStream(core: RunningCore, reader: RouteTestHistoryReader, complete = true) {
  const registration = core.stack.userControl.registerAgent(CODEX_AGENT_TYPE, 'enabled');
  core.stack.dataLifecycle.grantUse({
    useKind: 'CONVERSATION_HISTORY_READ',
    userId: core.stack.userControl.getState().userId,
    scope: exactDataUseScope({ agent: registration.agentRegistrationId }),
  });
  const history = core.stack.sourceEvidence.conversationHistory;
  const stream = history.registerHistoryStream({
    userId: core.stack.userControl.getState().userId,
    agentRegistrationId: registration.agentRegistrationId,
    connectorInstallationId: 'installation-1',
    surfaceId: 'tui',
    nativeSessionId: 'session-1',
    readerId: reader.readerId,
    readerVersion: reader.readerVersion,
  });
  for (;;) {
    const synced = await history.discoverHistoryRanges({
      historyStreamId: stream.historyStreamId,
      restart: false,
    });
    if (synced.complete || !complete) return { stream, registration };
    if (reader.pages.length === 0) return { stream, registration };
  }
}

async function operationTerminal(core: RunningCore, headers: Record<string, string>, operationId: string) {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const result = await http({
      port: core.port,
      path: `/api/v1/conversation-history/import-operations/${operationId}`,
      headers,
    });
    expect(result.status).toBe(200);
    const body = JSON.parse(result.body);
    if (body.operation.state !== 'PENDING' && body.operation.state !== 'RUNNING') return body.operation;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error('history import operation never reached a terminal state');
}

describe('conversation history routes', () => {
  it('discovers prior native sessions through the production composition after explicit authorization', async () => {
    const reader = new RouteTestHistoryReader();
    const source: CodexHistorySource = {
      listSessions: async () => [
        {
          nativeSessionId: 'prior-session',
          archived: false,
          updatedAtMs: 1,
        },
      ],
      read: async ({ nativeSessionId }) => ({
        nativeSessionId,
        source: 'THREAD_READ',
        turns: [],
      }),
    };
    const { core, commandHeaders, readHeaders } = await fixture(reader, source);
    const registration = core.stack.userControl.registerAgent(CODEX_AGENT_TYPE, 'enabled');
    core.stack.userControl.createLocalAgentBinding({
      agentRegistrationId: registration.agentRegistrationId,
      agentInstallationId: 'installation-history',
      keychainAccount: 'isolated-test-account',
      secretHash: 'isolated-test-secret-hash',
      observedPluginDefinitionDigest: null,
    });
    core.stack.dataLifecycle.grantUse({
      useKind: 'CONVERSATION_HISTORY_READ',
      userId: core.stack.userControl.getState().userId,
      scope: exactDataUseScope({ agent: registration.agentRegistrationId }),
    });

    const discovered = await http({
      port: core.port,
      path: '/api/v1/conversation-history/session-discoveries',
      method: 'POST',
      headers: commandHeaders,
      body: JSON.stringify({ agentRegistrationId: registration.agentRegistrationId }),
    });
    expect(discovered.status).toBe(200);
    expect(JSON.parse(discovered.body)).toEqual({ discoveredSessionCount: 1, readerDriftSessionCount: 0 });
    const listed = await http({
      port: core.port,
      path: `/api/v1/conversation-history/streams?agentRegistrationId=${registration.agentRegistrationId}`,
      headers: readHeaders,
    });
    expect(JSON.parse(listed.body).streams).toEqual([
      expect.objectContaining({
        nativeSessionId: 'prior-session',
        connectorInstallationId: 'installation-history',
      }),
    ]);
  });

  it('requires the exact history grant at the range-discovery HTTP boundary', async () => {
    const reader = new RouteTestHistoryReader();
    reader.pages.push({
      ranges: [rangeReport('rollout-0', 'ORIGINAL_COMPLETE', 1)],
      nextCursor: 'cursor-1',
      complete: false,
    });
    const { core, commandHeaders } = await fixture(reader);
    const { stream } = await seedStream(core, reader, false);
    const overview = core.stack.dataLifecycle.listUseOverviews().find(({ useKind }) => useKind === 'CONVERSATION_HISTORY_READ')!;
    const grant = overview.grants.find(({ state }) => state === 'granted')!;
    core.stack.dataLifecycle.revokeGrant(grant.permissionId);
    reader.pages.push({ ranges: [], nextCursor: null, complete: true });

    const rejected = await http({
      port: core.port,
      path: `/api/v1/conversation-history/streams/${stream.historyStreamId}/discovery`,
      method: 'POST',
      headers: commandHeaders,
      body: JSON.stringify({ restart: false }),
    });
    expect(rejected.status).toBe(403);
    expect(reader.describeCalls).toEqual([null]);
  });

  it('returns a conflict without resetting an old stream when its reader changes', async () => {
    const reader = new RouteTestHistoryReader();
    reader.pages.push({
      ranges: [rangeReport('old-range', 'ORIGINAL_COMPLETE', 1), rangeReport('old-summary', 'COMPRESSED', 1)],
      nextCursor: null,
      complete: true,
    });
    const { core, commandHeaders } = await fixture(reader);
    const { stream } = await seedStream(core, reader);
    const history = core.stack.sourceEvidence.conversationHistory;
    const before = history.historyStream(stream.historyStreamId);
    const ranges = history.listHistoryRanges(stream.historyStreamId);
    const preview = history.createHistoryImportPreview({
      requestId: 'preview-old-reader',
      userId: core.stack.userControl.getState().userId,
      historyStreamId: stream.historyStreamId,
    });
    Object.defineProperty(reader, 'readerVersion', { value: reader.readerVersion + 1 });

    for (const { path, body } of [
      { path: `/api/v1/conversation-history/streams/${stream.historyStreamId}/discovery`, body: { restart: true } },
      { path: `/api/v1/conversation-history/streams/${stream.historyStreamId}/imports`, body: { historyRangeIds: [ranges[0]!.historyRangeId] } },
      { path: `/api/v1/conversation-history/streams/${stream.historyStreamId}/import-previews`, body: { requestId: 'preview-new-reader' } },
      { path: '/api/v1/conversation-history/import-previews/preview-old-reader/confirm', body: { confirm: true } },
    ]) {
      const rejected = await http({ port: core.port, path, method: 'POST', headers: commandHeaders, body: JSON.stringify(body) });
      expect(rejected.status).toBe(409);
      expect(JSON.parse(rejected.body)).toMatchObject({ error: { code: 'CONVERSATION_HISTORY_READER_DRIFT' } });
    }
    expect(history.historyStream(stream.historyStreamId)).toEqual(before);
    expect(history.listHistoryRanges(stream.historyStreamId)).toEqual(ranges);
    expect(history.historyImportPreview(preview.previewId)).toEqual(preview);
    expect(history.historyImportPreviewByRequest(core.stack.userControl.getState().userId, 'preview-new-reader')).toBeNull();
    expect(core.stack.db.get<{ count: number }>('SELECT COUNT(*) AS count FROM se_history_import_operations')?.count).toBe(0);
  });

  it('lists streams, pages ranges and rejects unknown or unauthorized reads', async () => {
    const reader = new RouteTestHistoryReader();
    reader.pages.push({
      ranges: [rangeReport('rollout-0', 'ORIGINAL_COMPLETE', 2), rangeReport('compacted', 'COMPRESSED', 1), rangeReport('lost', 'UNAVAILABLE', 0)],
      nextCursor: null,
      complete: true,
    });
    const { core, readHeaders } = await fixture(reader);
    const { stream } = await seedStream(core, reader);

    const unauthorized = await http({
      port: core.port,
      path: '/api/v1/conversation-history/streams',
      headers: { host: new URL(core.url).host },
    });
    expect(unauthorized.status).toBe(401);
    expect(JSON.parse(unauthorized.body)).toEqual({ error: { code: 'WEB_SESSION_INVALID' } });

    const list = await http({
      port: core.port,
      path: '/api/v1/conversation-history/streams',
      headers: readHeaders,
    });
    expect(list.status).toBe(200);
    const listed = JSON.parse(list.body);
    expect(listed.streams).toHaveLength(1);
    expect(listed.streams[0]).toMatchObject({
      historyStreamId: stream.historyStreamId,
      surfaceId: 'tui',
      nativeSessionId: 'session-1',
      readerId: reader.readerId,
      state: 'COMPLETED',
    });
    // GET is a pure read: a second read is byte-identical.
    const listAgain = await http({
      port: core.port,
      path: '/api/v1/conversation-history/streams',
      headers: readHeaders,
    });
    expect(listAgain.body).toBe(list.body);

    const detail = await http({
      port: core.port,
      path: `/api/v1/conversation-history/streams/${stream.historyStreamId}?limit=2`,
      headers: readHeaders,
    });
    expect(detail.status).toBe(200);
    const detailBody = JSON.parse(detail.body);
    expect(detailBody.totalRanges).toBe(3);
    expect(detailBody.ranges).toHaveLength(2);
    expect(detailBody.ranges[0]).toMatchObject({
      nativeRangeKey: 'rollout-0',
      fidelity: 'ORIGINAL_COMPLETE',
      importState: 'PENDING',
      plannedEventCount: 2,
    });
    expect(detailBody.nextCursor).not.toBeNull();
    const pageTwo = await http({
      port: core.port,
      path: `/api/v1/conversation-history/streams/${stream.historyStreamId}?limit=2&cursor=${detailBody.nextCursor}`,
      headers: readHeaders,
    });
    const pageTwoBody = JSON.parse(pageTwo.body);
    expect(pageTwoBody.ranges).toHaveLength(1);
    expect(pageTwoBody.ranges[0]).toMatchObject({
      nativeRangeKey: 'lost',
      fidelity: 'UNAVAILABLE',
      importState: 'SKIPPED_UNAVAILABLE',
      missingReason: 'native log segment rotated away',
    });
    expect(pageTwoBody.nextCursor).toBeNull();

    const missing = await http({
      port: core.port,
      path: '/api/v1/conversation-history/streams/no-such-stream',
      headers: readHeaders,
    });
    expect(missing.status).toBe(404);
    expect(JSON.parse(missing.body)).toEqual({
      error: { code: 'CONVERSATION_HISTORY_STREAM_UNKNOWN' },
    });
    const missingOperation = await http({
      port: core.port,
      path: '/api/v1/conversation-history/import-operations/no-such-operation',
      headers: readHeaders,
    });
    expect(missingOperation.status).toBe(404);
  });

  it('imports ORIGINAL ranges on command and reports the operation receipt', async () => {
    const reader = new RouteTestHistoryReader();
    reader.pages.push({
      ranges: [rangeReport('rollout-0', 'ORIGINAL_COMPLETE', 2)],
      nextCursor: null,
      complete: true,
    });
    reader.events.set('rollout-0', [
      {
        nativeTurnId: 'turn-1',
        eventKind: 'USER_PROMPT_SUBMITTED',
        payload: 'route prompt',
        occurredAtMs: 1,
        stopCycle: null,
      },
      {
        nativeTurnId: 'turn-1',
        eventKind: 'ASSISTANT_STOP_OBSERVED',
        payload: 'route answer',
        occurredAtMs: 2,
        stopCycle: 1,
      },
    ]);
    const { core, readHeaders, commandHeaders } = await fixture(reader);
    const { stream } = await seedStream(core, reader);
    const [range] = core.stack.sourceEvidence.conversationHistory.listHistoryRanges(stream.historyStreamId);

    const imported = await http({
      port: core.port,
      path: `/api/v1/conversation-history/streams/${stream.historyStreamId}/imports`,
      method: 'POST',
      headers: commandHeaders,
      body: JSON.stringify({ historyRangeIds: [range!.historyRangeId] }),
    });
    expect(imported.status).toBe(200);
    const operation = JSON.parse(imported.body).operation;
    expect(operation).toMatchObject({
      historyStreamId: stream.historyStreamId,
      plannedEventCount: 2,
    });

    const terminal = await operationTerminal(core, readHeaders, operation.operationId);
    expect(terminal).toMatchObject({ state: 'COMPLETED', importedEventCount: 2 });
    const revisions = core.stack.db.all<{ origin: string }>(`SELECT origin FROM se_source_revisions ORDER BY revision_seq`);
    expect(revisions.map((revision) => revision.origin)).toEqual(['HISTORY_BACKFILL', 'HISTORY_BACKFILL']);

    // A settled range refuses a second import with the 409 contract.
    const again = await http({
      port: core.port,
      path: `/api/v1/conversation-history/streams/${stream.historyStreamId}/imports`,
      method: 'POST',
      headers: commandHeaders,
      body: JSON.stringify({ historyRangeIds: [range!.historyRangeId] }),
    });
    expect(again.status).toBe(409);
    expect(JSON.parse(again.body).error.code).toBe('CONVERSATION_HISTORY_RANGE_NOT_IMPORTABLE');
  });

  it('runs the COMPRESSED preview → confirm flow over the typed contract', async () => {
    const reader = new RouteTestHistoryReader();
    reader.pages.push({
      ranges: [rangeReport('compacted', 'COMPRESSED', 1)],
      nextCursor: null,
      complete: true,
    });
    reader.events.set('compacted', [
      {
        nativeTurnId: 'turn-summary',
        eventKind: 'ASSISTANT_STOP_OBSERVED',
        payload: 'native summary',
        occurredAtMs: 1,
        stopCycle: 1,
      },
    ]);
    const { core, readHeaders, commandHeaders } = await fixture(reader);
    const { stream } = await seedStream(core, reader);

    // A COMPRESSED range refuses the direct import command.
    const [range] = core.stack.sourceEvidence.conversationHistory.listHistoryRanges(stream.historyStreamId);
    const direct = await http({
      port: core.port,
      path: `/api/v1/conversation-history/streams/${stream.historyStreamId}/imports`,
      method: 'POST',
      headers: commandHeaders,
      body: JSON.stringify({ historyRangeIds: [range!.historyRangeId] }),
    });
    expect(direct.status).toBe(409);

    const preview = await http({
      port: core.port,
      path: `/api/v1/conversation-history/streams/${stream.historyStreamId}/import-previews`,
      method: 'POST',
      headers: commandHeaders,
      body: JSON.stringify({ requestId: 'preview-http-1' }),
    });
    expect(preview.status).toBe(200);
    const previewBody = JSON.parse(preview.body).preview;
    expect(previewBody).toMatchObject({
      requestId: 'preview-http-1',
      historyStreamId: stream.historyStreamId,
      status: 'ACTIVE',
      compressedRangeCount: 1,
      plannedEventCount: 1,
    });
    expect(previewBody.rangeSetDigest).toMatch(/^[a-f0-9]{64}$/u);
    expect(previewBody.display).toEqual({
      agentRegistrationId: previewBody.display.agentRegistrationId,
      connectorInstallationId: 'installation-1',
      surfaceId: 'tui',
      nativeSessionId: 'session-1',
      ranges: [
        {
          nativeRangeKey: 'compacted',
          fidelity: 'COMPRESSED',
          missingReason: null,
          compressionSource: 'native compaction marker',
          estimatedLossNote: 'tool outputs folded into the summary',
          plannedEventCount: 1,
        },
      ],
    });
    // The idempotent replay returns the same preview.
    const replay = await http({
      port: core.port,
      path: `/api/v1/conversation-history/streams/${stream.historyStreamId}/import-previews`,
      method: 'POST',
      headers: commandHeaders,
      body: JSON.stringify({ requestId: 'preview-http-1' }),
    });
    expect(JSON.parse(replay.body).preview.previewId).toBe(previewBody.previewId);

    const confirmed = await http({
      port: core.port,
      path: '/api/v1/conversation-history/import-previews/preview-http-1/confirm',
      method: 'POST',
      headers: commandHeaders,
      body: JSON.stringify({ confirm: true }),
    });
    expect(confirmed.status).toBe(200);
    const confirmedBody = JSON.parse(confirmed.body);
    expect(confirmedBody.preview.status).toBe('CONFIRMED');
    expect(confirmedBody.operation.historyStreamId).toBe(stream.historyStreamId);

    const terminal = await operationTerminal(core, readHeaders, confirmedBody.operation.operationId);
    expect(terminal).toMatchObject({ state: 'COMPLETED', importedEventCount: 1 });
    // The imported range keeps its honest COMPRESSED fidelity.
    const detail = await http({
      port: core.port,
      path: `/api/v1/conversation-history/streams/${stream.historyStreamId}`,
      headers: readHeaders,
    });
    expect(JSON.parse(detail.body).ranges[0]).toMatchObject({
      fidelity: 'COMPRESSED',
      importState: 'IMPORTED',
      importedEventCount: 1,
    });

    // A consumed preview confirms nothing twice.
    const reconfirm = await http({
      port: core.port,
      path: '/api/v1/conversation-history/import-previews/preview-http-1/confirm',
      method: 'POST',
      headers: commandHeaders,
      body: JSON.stringify({ confirm: true }),
    });
    expect(reconfirm.status).toBe(409);
    expect(JSON.parse(reconfirm.body).error).toMatchObject({
      code: 'HISTORY_IMPORT_PREVIEW_INVALID',
      details: { reason: 'CONSUMED' },
    });
  });

  it('answers drift with 409 and expiry with 410', async () => {
    const reader = new RouteTestHistoryReader();
    reader.pages.push({
      ranges: [rangeReport('compacted', 'COMPRESSED', 1)],
      nextCursor: 'cursor-1',
      complete: false,
    });
    const { core, commandHeaders } = await fixture(reader);
    const { stream } = await seedStream(core, reader, false);

    const preview = await http({
      port: core.port,
      path: `/api/v1/conversation-history/streams/${stream.historyStreamId}/import-previews`,
      method: 'POST',
      headers: commandHeaders,
      body: JSON.stringify({ requestId: 'preview-drift' }),
    });
    expect(preview.status).toBe(200);

    // An unconfirmed preview expires without consuming the range.
    const expiresAtMs = JSON.parse(preview.body).preview.expiresAtMs;
    core.stack.sourceEvidence.conversationHistory.claimDue(expiresAtMs, 10);
    const expired = await http({
      port: core.port,
      path: '/api/v1/conversation-history/import-previews/preview-drift/confirm',
      method: 'POST',
      headers: commandHeaders,
      body: JSON.stringify({ confirm: true }),
    });
    expect(expired.status).toBe(410);
    expect(JSON.parse(expired.body).error).toMatchObject({
      code: 'HISTORY_IMPORT_PREVIEW_INVALID',
      details: { reason: 'EXPIRED' },
    });

    // Two fresh previews see the same frozen set; the second one wins the
    // range binding, so the first confirmation is a real concurrent drift.
    const first = await http({
      port: core.port,
      path: `/api/v1/conversation-history/streams/${stream.historyStreamId}/import-previews`,
      method: 'POST',
      headers: commandHeaders,
      body: JSON.stringify({ requestId: 'preview-first' }),
    });
    const competing = await http({
      port: core.port,
      path: `/api/v1/conversation-history/streams/${stream.historyStreamId}/import-previews`,
      method: 'POST',
      headers: commandHeaders,
      body: JSON.stringify({ requestId: 'preview-competing' }),
    });
    expect(first.status).toBe(200);
    expect(competing.status).toBe(200);
    const won = await http({
      port: core.port,
      path: '/api/v1/conversation-history/import-previews/preview-competing/confirm',
      method: 'POST',
      headers: commandHeaders,
      body: JSON.stringify({ confirm: true }),
    });
    expect(won.status).toBe(200);
    const drifted = await http({
      port: core.port,
      path: '/api/v1/conversation-history/import-previews/preview-first/confirm',
      method: 'POST',
      headers: commandHeaders,
      body: JSON.stringify({ confirm: true }),
    });
    expect(drifted.status).toBe(409);
    expect(JSON.parse(drifted.body).error).toMatchObject({
      code: 'HISTORY_IMPORT_PREVIEW_INVALID',
      details: { reason: 'DRIFTED' },
    });

    const missingPreview = await http({
      port: core.port,
      path: '/api/v1/conversation-history/import-previews/no-such-request/confirm',
      method: 'POST',
      headers: commandHeaders,
      body: JSON.stringify({ confirm: true }),
    });
    expect(missingPreview.status).toBe(404);
  });
});
