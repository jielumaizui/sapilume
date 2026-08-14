import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { createServer as createTcpServer } from 'node:net';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { openControlCenter } from '../../composition/control-center-launcher.js';
import { startCore, type RunningCore } from '../../composition/root.js';
import { FakePlatformAdapter } from '../../platform/platform-adapter.js';
import type {
  ConversationHistoryRangeReport,
  ConversationHistoryReader,
} from '../../modules/source-evidence/source-conversation-history-contract.js';

const NOT_DETECTED_PROBE = {
  probeCodex: () => Promise.resolve({
    cli: { version: null, error: null },
    desktop: { version: null, error: null },
    ideExtensionDetected: false,
    ideExtensionError: null,
    codexInstallationId: null,
    codexInstallationIdError: null,
  }),
};

const PLUGIN_NOT_INSTALLED_PROBE = {
  probeCodexPlugin: () => Promise.resolve({
    marketplaceRegistered: false,
    marketplaceSource: null,
    pluginRegistered: false,
    cachePresent: false,
    pluginInstalled: false,
    pluginEnabled: false,
    installedVersion: null,
    mcpServerConfigured: false,
    definitionDigest: null,
    error: null,
  }),
};

const tempDirectories: string[] = [];
const runningCores: RunningCore[] = [];

afterEach(async () => {
  while (runningCores.length > 0) await runningCores.pop()?.close();
  while (tempDirectories.length > 0) rmSync(tempDirectories.pop()!, { recursive: true, force: true });
});

interface HttpResult {
  status: number;
  body: string;
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createTcpServer();
    server.listen(0, '127.0.0.1', () => {
      const port = (server.address() as AddressInfo).port;
      server.close(() => resolve(port));
    });
    server.on('error', reject);
  });
}

function http(input: {
  port: number;
  path: string;
  method?: string;
  headers?: Record<string, string>;
  body?: string;
}): Promise<HttpResult> {
  return new Promise((resolve, reject) => {
    const request = httpRequest({
      hostname: '127.0.0.1',
      port: input.port,
      path: input.path,
      method: input.method ?? 'GET',
      headers: input.headers,
      agent: false,
    }, (response) => {
      const chunks: Buffer[] = [];
      response.on('data', (chunk: Buffer) => chunks.push(chunk));
      response.on('end', () => resolve({
        status: response.statusCode ?? 0,
        body: Buffer.concat(chunks).toString('utf8'),
      }));
    });
    request.on('error', reject);
    if (input.body !== undefined) request.write(input.body);
    request.end();
  });
}

/** Synthetic transcript fixture; the composition resolves it by reader identity. */
class RouteTestHistoryReader implements ConversationHistoryReader {
  readonly readerId = 'route-test-history-reader';
  readonly readerVersion = 1;
  pages: Array<{
    ranges: readonly ConversationHistoryRangeReport[];
    nextCursor: string | null;
    complete: boolean;
  }> = [];
  readonly events = new Map<string, readonly {
    nativeTurnId: string;
    eventKind: 'USER_PROMPT_SUBMITTED' | 'ASSISTANT_STOP_OBSERVED';
    payload: string;
    occurredAtMs: number | null;
    stopCycle: number | null;
  }[]>();

  async describeRanges(input: Parameters<ConversationHistoryReader['describeRanges']>[0]) {
    const page = this.pages.shift();
    if (page === undefined) return { ranges: [], nextCursor: input.cursor, complete: true };
    return { ranges: [...page.ranges], nextCursor: page.nextCursor, complete: page.complete };
  }

  async readRangeEvents(input: Parameters<ConversationHistoryReader['readRangeEvents']>[0]) {
    return {
      events: [...(this.events.get(input.nativeRangeKey) ?? [])],
      nextCursor: null,
      complete: true,
    };
  }
}

function rangeReport(
  nativeRangeKey: string,
  fidelity: ConversationHistoryRangeReport['fidelity'],
  plannedEventCount: number,
): ConversationHistoryRangeReport {
  return {
    nativeRangeKey,
    fidelity,
    missingReason: fidelity === 'UNAVAILABLE' || fidelity === 'ORIGINAL_PARTIAL'
      ? 'native log segment rotated away'
      : null,
    compressionSource: fidelity === 'COMPRESSED' ? 'native compaction marker' : null,
    estimatedLossNote: fidelity === 'COMPRESSED' ? 'tool outputs folded into the summary' : null,
    plannedEventCount,
  };
}

async function fixture(reader: RouteTestHistoryReader) {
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
    codexProbe: NOT_DETECTED_PROBE,
    codexPluginProbe: PLUGIN_NOT_INSTALLED_PROBE,
    conversationHistoryReaders: [reader],
  });
  runningCores.push(core);
  const canonical = new URL(core.url);
  const opened = await openControlCenter({ dataDir }, platform);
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
  const registration = core.stack.userControl.registerAgent('codex', 'enabled');
  const history = core.stack.sourceEvidence.conversationHistory;
  const stream = history.registerHistoryStream({
    userId: core.stack.userControl.getState().userId,
    agentRegistrationId: registration.agentRegistrationId,
    connectorInstallationId: 'installation-1',
    surfaceId: 'native-tui',
    nativeSessionId: 'session-1',
    readerId: reader.readerId,
    readerVersion: reader.readerVersion,
  });
  for (;;) {
    const synced = await history.syncHistoryRanges({ historyStreamId: stream.historyStreamId, reader });
    if (synced.complete || !complete) return { stream, registration };
    if (reader.pages.length === 0) return { stream, registration };
  }
}

async function operationTerminal(
  core: RunningCore,
  headers: Record<string, string>,
  operationId: string,
) {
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
  it('lists streams, pages ranges and rejects unknown or unauthorized reads', async () => {
    const reader = new RouteTestHistoryReader();
    reader.pages.push({
      ranges: [
        rangeReport('rollout-0', 'ORIGINAL_COMPLETE', 2),
        rangeReport('compacted', 'COMPRESSED', 1),
        rangeReport('lost', 'UNAVAILABLE', 0),
      ],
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
      surfaceId: 'native-tui',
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
    const [range] = core.stack.sourceEvidence.conversationHistory
      .listHistoryRanges(stream.historyStreamId);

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
    const revisions = core.stack.db.all<{ origin: string }>(
      `SELECT origin FROM se_source_revisions ORDER BY revision_seq`,
    );
    expect(revisions.map((revision) => revision.origin)).toEqual([
      'HISTORY_BACKFILL',
      'HISTORY_BACKFILL',
    ]);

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
    reader.events.set('compacted', [{
      nativeTurnId: 'turn-summary',
      eventKind: 'ASSISTANT_STOP_OBSERVED',
      payload: 'native summary',
      occurredAtMs: 1,
      stopCycle: 1,
    }]);
    const { core, readHeaders, commandHeaders } = await fixture(reader);
    const { stream } = await seedStream(core, reader);

    // A COMPRESSED range refuses the direct import command.
    const [range] = core.stack.sourceEvidence.conversationHistory
      .listHistoryRanges(stream.historyStreamId);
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
      surfaceId: 'native-tui',
      nativeSessionId: 'session-1',
      ranges: [{
        nativeRangeKey: 'compacted',
        fidelity: 'COMPRESSED',
        missingReason: null,
        compressionSource: 'native compaction marker',
        estimatedLossNote: 'tool outputs folded into the summary',
        plannedEventCount: 1,
      }],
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
