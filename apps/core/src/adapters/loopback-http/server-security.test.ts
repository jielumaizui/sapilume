import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AGENT_CONNECTOR_WIRE_MAX_BYTES } from '@sapilume/contracts/agent-connector-contract';
import { openDatabase, type SqliteDatabase } from '../sqlite/database.js';
import { openControlCenter } from '../../composition/control-center-launcher.js';
import { startCore, type RunningCore } from '../../composition/root.js';
import { FakePlatformAdapter } from '../../platform/platform-adapter.js';
import { NeedsAttention } from '../../support/needs-attention.js';
import { freePort, loopbackHttp as http, type TestHttpResult } from '../../test-support/core-start-fixture.js';
import { ISOLATED_AGENT_PROBES } from '../../test-support/isolated-agent-probes.mjs';
import { buildControlCenterServer, NonLoopbackBindRejected } from './server.js';
import type { ControlCenterServerOptions } from './server-dependencies.js';

const tempDirectories: string[] = [];
const runningCores: RunningCore[] = [];
const sqliteDatabases: SqliteDatabase[] = [];

function trackedDatabase(path: string): SqliteDatabase {
  const database = openDatabase(path, 5_000);
  sqliteDatabases.push(database);
  return database;
}

function closeTrackedDatabase(database: SqliteDatabase): void {
  database.close();
  const index = sqliteDatabases.indexOf(database);
  if (index >= 0) sqliteDatabases.splice(index, 1);
}

afterEach(async () => {
  const cleanupFailures: unknown[] = [];
  while (sqliteDatabases.length > 0) {
    try {
      sqliteDatabases.pop()?.close();
    } catch (error) {
      cleanupFailures.push(error);
    }
  }
  while (runningCores.length > 0) {
    try {
      await runningCores.pop()?.close();
    } catch (error) {
      cleanupFailures.push(error);
    }
  }
  while (tempDirectories.length > 0) {
    try {
      rmSync(tempDirectories.pop()!, { recursive: true, force: true });
    } catch (error) {
      cleanupFailures.push(error);
    }
  }
  if (cleanupFailures.length > 0) {
    const details = cleanupFailures
      .flatMap((failure) => (failure instanceof AggregateError ? failure.errors : [failure]))
      .map((failure) => (failure instanceof Error ? `${failure.name}: ${failure.message}` : String(failure)))
      .join('; ');
    throw new AggregateError(cleanupFailures, `TEST_CORE_CLEANUP_FAILED: ${details}`);
  }
});

function expectBrowserIsolationHeaders(result: TestHttpResult): void {
  expect(result.headers['content-security-policy']).toContain("frame-ancestors 'none'");
  expect(result.headers['content-security-policy']).toContain("script-src 'self'");
  expect(result.headers['x-content-type-options']).toBe('nosniff');
  expect(result.headers['referrer-policy']).toBe('no-referrer');
  expect(result.headers['x-frame-options']).toBe('DENY');
}

function makeFixture(): { dataDir: string; uiDir: string; platform: FakePlatformAdapter } {
  const dataDir = mkdtempSync(join(tmpdir(), 'sapilume-http-security-'));
  tempDirectories.push(dataDir);
  const uiDir = join(dataDir, 'ui');
  mkdirSync(join(uiDir, 'assets'), { recursive: true });
  writeFileSync(join(uiDir, 'index.html'), '<!doctype html><title>Sapilume</title>');
  writeFileSync(join(uiDir, 'assets', 'app.js'), 'globalThis.sapilume = true;');
  const outside = join(dataDir, 'outside.txt');
  writeFileSync(outside, 'outside');
  symlinkSync(outside, join(uiDir, 'assets', 'outside.txt'));
  return { dataDir, uiDir, platform: new FakePlatformAdapter(dataDir) };
}

async function bootstrapSession(input: {
  dataDir: string;
  platform: FakePlatformAdapter;
  port: number;
  canonicalHost: string;
  canonicalOrigin: string;
}): Promise<{ sessionToken: string; csrfToken: string }> {
  const opened = await openControlCenter({ runtimeRoot: input.dataDir }, input.platform);
  const ticket = new URLSearchParams(new URL(opened.openUrl).hash.slice(1)).get('sapilume-bootstrap');
  if (ticket === null) throw new Error('missing browser ticket');
  const response = await http({
    port: input.port,
    path: '/api/v1/session/bootstrap',
    method: 'POST',
    headers: {
      host: input.canonicalHost,
      origin: input.canonicalOrigin,
      'content-type': 'application/json',
    },
    body: JSON.stringify({ ticket }),
  });
  expect(response.status).toBe(200);
  return JSON.parse(response.body) as { sessionToken: string; csrfToken: string };
}

describe('Control Center loopback HTTP boundary', () => {
  it('rejects a non-loopback bind before constructing transport state', () => {
    expect(() =>
      buildControlCenterServer({
        host: '0.0.0.0',
      } as ControlCenterServerOptions),
    ).toThrow(NonLoopbackBindRejected);
  });

  it('rejects a connector body above the shared wire budget before route processing', async () => {
    const fixture = makeFixture();
    const core = await startCore({
      dataDir: fixture.dataDir,
      uiDir: fixture.uiDir,
      platform: fixture.platform,
      port: await freePort(),
      autoOpen: false,
      ...ISOLATED_AGENT_PROBES,
    });
    runningCores.push(core);

    const result = await http({
      port: core.port,
      path: '/internal/v2/connector/events',
      method: 'POST',
      headers: {
        host: `127.0.0.1:${core.port}`,
        'content-type': 'application/json',
        'x-sapilume-contract-version': '14',
      },
      body: JSON.stringify({ payload: 'x'.repeat(AGENT_CONNECTOR_WIRE_MAX_BYTES) }),
    });
    expect(result.status).toBe(413);
  });

  it('enforces Host, static containment, browser isolation and immutable asset policy', async () => {
    const fixture = makeFixture();
    const core = await startCore({
      dataDir: fixture.dataDir,
      uiDir: fixture.uiDir,
      platform: fixture.platform,
      port: await freePort(),
      autoOpen: false,
      ...ISOLATED_AGENT_PROBES,
    });
    runningCores.push(core);
    const canonical = new URL(core.url);

    const rejectedHost = await http({
      port: core.port,
      path: '/',
      headers: { host: `attacker.invalid:${core.port}`, accept: 'text/html' },
    });
    expect(rejectedHost.status).toBe(403);
    expect(JSON.parse(rejectedHost.body)).toEqual({ error: { code: 'HOST_NOT_ALLOWED' } });
    expectBrowserIsolationHeaders(rejectedHost);

    const document = await http({
      port: core.port,
      path: '/',
      headers: { host: canonical.host, accept: 'text/html' },
    });
    expect(document.status).toBe(200);
    expect(document.body).toContain('<title>Sapilume</title>');
    expectBrowserIsolationHeaders(document);

    const asset = await http({
      port: core.port,
      path: '/assets/app.js',
      headers: { host: canonical.host },
    });
    expect(asset.status).toBe(200);
    expect(asset.headers['cache-control']).toBe('public, max-age=31536000, immutable');
    expectBrowserIsolationHeaders(asset);

    for (const path of ['/assets/outside.txt', '/assets/%252e%252e%252foutside.txt', '/api/not-a-page']) {
      const result = await http({
        port: core.port,
        path,
        headers: { host: canonical.host, accept: 'text/html' },
      });
      expect(result.status, path).toBe(404);
      expect(result.body, path).not.toContain('outside');
      expect(result.body, path).not.toContain('<title>Sapilume</title>');
      expectBrowserIsolationHeaders(result);
    }
  });

  it('requires exact Origin, session and CSRF and rejects legacy Project fields at the HTTP seam', async () => {
    const fixture = makeFixture();
    const core = await startCore({
      dataDir: fixture.dataDir,
      uiDir: fixture.uiDir,
      platform: fixture.platform,
      port: await freePort(),
      autoOpen: false,
      ...ISOLATED_AGENT_PROBES,
    });
    runningCores.push(core);
    const canonical = new URL(core.url);
    const jsonHeaders = { host: canonical.host, 'content-type': 'application/json' };
    const localeBody = JSON.stringify({ locale: 'zh' });

    const noOrigin = await http({
      port: core.port,
      path: '/api/v1/user-control/locale',
      method: 'POST',
      headers: jsonHeaders,
      body: localeBody,
    });
    expect(noOrigin.status).toBe(403);
    expect(JSON.parse(noOrigin.body)).toEqual({ error: { code: 'ORIGIN_NOT_ALLOWED' } });

    const noSession = await http({
      port: core.port,
      path: '/api/v1/user-control/locale',
      method: 'POST',
      headers: { ...jsonHeaders, origin: canonical.origin },
      body: localeBody,
    });
    expect(noSession.status).toBe(401);
    expect(JSON.parse(noSession.body)).toEqual({ error: { code: 'WEB_SESSION_INVALID' } });

    const session = await bootstrapSession({
      dataDir: fixture.dataDir,
      platform: fixture.platform,
      port: core.port,
      canonicalHost: canonical.host,
      canonicalOrigin: canonical.origin,
    });
    const sessionHeaders = {
      ...jsonHeaders,
      origin: canonical.origin,
      'x-sapilume-web-session': session.sessionToken,
    };
    const noCsrf = await http({
      port: core.port,
      path: '/api/v1/user-control/locale',
      method: 'POST',
      headers: sessionHeaders,
      body: localeBody,
    });
    expect(noCsrf.status).toBe(403);
    expect(JSON.parse(noCsrf.body)).toEqual({ error: { code: 'CSRF_TOKEN_MISMATCH' } });

    const authorizedHeaders = { ...sessionHeaders, 'x-sapilume-csrf': session.csrfToken };
    const changed = await http({
      port: core.port,
      path: '/api/v1/user-control/locale',
      method: 'POST',
      headers: authorizedHeaders,
      body: localeBody,
    });
    expect(changed.status).toBe(200);
    expect(JSON.parse(changed.body)).toMatchObject({ userControl: { locale: 'zh' } });

    const legacyProjectCommand = await http({
      port: core.port,
      path: '/api/v1/data-use-grants',
      method: 'POST',
      headers: authorizedHeaders,
      body: JSON.stringify({
        useKind: 'CONTEXT_DELIVERY',
        agent: { mode: 'ANY' },
        projectId: 'legacy-project',
      }),
    });
    expect(legacyProjectCommand.status).toBe(400);
    expect(JSON.parse(legacyProjectCommand.body)).toEqual({
      error: { code: 'DATA_USE_COMMAND_INVALID' },
    });
    expectBrowserIsolationHeaders(legacyProjectCommand);
    const contextWithoutReceiver = await http({
      port: core.port,
      path: '/api/v1/data-use-grants',
      method: 'POST',
      headers: authorizedHeaders,
      body: JSON.stringify({
        useKind: 'CONTEXT_DELIVERY',
        agent: { mode: 'ANY' },
        processingLocation: { mode: 'ANY' },
        provider: { mode: 'ANY' },
        profileGeneration: { mode: 'ANY' },
      }),
    });
    expect(contextWithoutReceiver.status).toBe(400);
    expect(JSON.parse(contextWithoutReceiver.body)).toEqual({
      error: { code: 'DATA_USE_COMMAND_INVALID' },
    });
    const incompleteModelGrant = await http({
      port: core.port,
      path: '/api/v1/data-use-grants',
      method: 'POST',
      headers: authorizedHeaders,
      body: JSON.stringify({
        useKind: 'MODEL_PROCESSING',
        processingLocation: { mode: 'EXACT', value: 'REMOTE' },
        provider: { mode: 'EXACT', value: 'provider-1' },
        profileGeneration: { mode: 'EXACT', value: 1 },
      }),
    });
    expect(incompleteModelGrant.status).toBe(400);
    expect(JSON.parse(incompleteModelGrant.body)).toEqual({
      error: { code: 'DATA_USE_COMMAND_INVALID' },
    });

    const invalidWorkshopCursor = await http({
      port: core.port,
      path: '/api/v1/cognition-operations/missing?cursor=not-a-cursor',
      headers: sessionHeaders,
    });
    expect(invalidWorkshopCursor.status).toBe(400);
    expect(JSON.parse(invalidWorkshopCursor.body)).toEqual({
      error: { code: 'WORKSHOP_CURSOR_INVALID' },
    });

    const invalidMocCursor = await http({
      port: core.port,
      path: '/api/v1/cognition-hive/moc?cursor=not-a-cursor',
      headers: sessionHeaders,
    });
    expect(invalidMocCursor.status).toBe(400);
    expect(JSON.parse(invalidMocCursor.body)).toEqual({
      error: { code: 'HIVE_MOC_CURSOR_INVALID' },
    });

    const mocDatabase = trackedDatabase(join(fixture.dataDir, 'sapilume.db'));
    mocDatabase.run(
      `INSERT INTO app_cognition_moc_nodes
         (node_kind, node_id, display_name, state, direct_cognition_count, updated_at_ms)
       VALUES ('TOPIC', 'cursor-topic', 'Cursor topic', 'CONFIRMED', 0, 1)`,
    );
    const mocPageSeq = mocDatabase.get<{ page_seq: number }>(
      `SELECT page_seq FROM app_cognition_moc_nodes WHERE node_kind='TOPIC' AND node_id='cursor-topic'`,
    )!.page_seq;
    closeTrackedDatabase(mocDatabase);
    for (const malformed of [null, [], 1, 'x', { version: 1 }]) {
      const cursor = Buffer.from(JSON.stringify(malformed), 'utf8').toString('base64url');
      for (const path of [`/api/v1/cognition-hive/moc?cursor=${cursor}`, `/api/v1/cognition-hive/moc/TOPIC/cursor-topic?membershipCursor=${cursor}`]) {
        const response = await http({ port: core.port, path, headers: sessionHeaders });
        expect(response.status, `${path}: ${response.body}`).toBe(400);
        expect(JSON.parse(response.body)).toEqual({ error: { code: 'HIVE_MOC_CURSOR_INVALID' } });
      }
    }
    const validNodeCursor = Buffer.from(JSON.stringify({ version: 1, highSeq: mocPageSeq, afterSeq: 0 }), 'utf8').toString('base64url');
    const validRelatedCursor = Buffer.from(
      JSON.stringify({ version: 1, highSeq: 0, afterSeq: 0, nodeKind: 'TOPIC', nodeId: 'cursor-topic', view: 'MEMBERSHIPS' }),
      'utf8',
    ).toString('base64url');
    expect((await http({ port: core.port, path: `/api/v1/cognition-hive/moc?cursor=${validNodeCursor}`, headers: sessionHeaders })).status).toBe(200);
    expect(
      (await http({ port: core.port, path: `/api/v1/cognition-hive/moc/TOPIC/cursor-topic?membershipCursor=${validRelatedCursor}`, headers: sessionHeaders }))
        .status,
    ).toBe(200);

    const seedDatabase = trackedDatabase(join(fixture.dataDir, 'sapilume.db'));
    const attention = new NeedsAttention(seedDatabase);
    for (let index = 0; index < 45; index += 1) {
      attention.open('BACKGROUND_WORK_FAILED', `http-page-${index}`, `issue ${index}`);
    }
    closeTrackedDatabase(seedDatabase);
    const firstAttentionPage = await http({
      port: core.port,
      path: '/api/v1/needs-attention',
      headers: sessionHeaders,
    });
    expect(firstAttentionPage.status).toBe(200);
    const firstAttentionBody = JSON.parse(firstAttentionPage.body) as {
      issues: { issueId: string }[];
      totalCount: number;
      nextCursor: string | null;
    };
    expect(firstAttentionBody).toMatchObject({ totalCount: 45 });
    expect(firstAttentionBody.issues).toHaveLength(20);
    expect(firstAttentionBody.nextCursor).not.toBeNull();

    const secondAttentionPage = await http({
      port: core.port,
      path: `/api/v1/needs-attention?cursor=${encodeURIComponent(firstAttentionBody.nextCursor!)}`,
      headers: sessionHeaders,
    });
    expect(secondAttentionPage.status).toBe(200);
    const secondAttentionBody = JSON.parse(secondAttentionPage.body) as {
      issues: { issueId: string }[];
      totalCount: number;
    };
    expect(secondAttentionBody).toMatchObject({ totalCount: 45 });
    expect(secondAttentionBody.issues).toHaveLength(20);
    expect(new Set([...firstAttentionBody.issues, ...secondAttentionBody.issues].map((issue) => issue.issueId)).size).toBe(40);

    const invalidAttentionCursor = await http({
      port: core.port,
      path: `/api/v1/needs-attention?cursor=${firstAttentionBody.nextCursor!}x`,
      headers: sessionHeaders,
    });
    expect(invalidAttentionCursor.status).toBe(400);
    expect(JSON.parse(invalidAttentionCursor.body)).toEqual({
      error: { code: 'NEEDS_ATTENTION_CURSOR_INVALID' },
    });

    for (const path of ['/api/v1/cognitions/missing/collections/missing', '/api/v1/cognitions/missing/topics/missing']) {
      const missingOrganizationTarget = await http({
        port: core.port,
        path,
        method: 'DELETE',
        headers: { ...authorizedHeaders, 'content-length': '2' },
        body: JSON.stringify({}),
      });
      expect(missingOrganizationTarget.status, `${path}: ${missingOrganizationTarget.body}`).toBe(409);
      expect(JSON.parse(missingOrganizationTarget.body), path).toEqual({
        error: { code: 'COGNITION_ORGANIZATION_CONFLICT' },
      });
    }

    const invalidOrganizationCursor = await http({
      port: core.port,
      path: '/api/v1/cognitions/missing/organization?cursor=not-a-cursor',
      headers: sessionHeaders,
    });
    expect(invalidOrganizationCursor.status).toBe(400);
    expect(JSON.parse(invalidOrganizationCursor.body)).toEqual({
      error: { code: 'COGNITION_ORGANIZATION_CURSOR_INVALID' },
    });
  });

  it('returns complete cascade receipts and stable conflict reasons through the real HTTP seam', async () => {
    const fixture = makeFixture();
    const core = await startCore({
      dataDir: fixture.dataDir,
      uiDir: fixture.uiDir,
      platform: fixture.platform,
      port: await freePort(),
      autoOpen: false,
      ...ISOLATED_AGENT_PROBES,
    });
    runningCores.push(core);
    const canonical = new URL(core.url);
    const session = await bootstrapSession({
      dataDir: fixture.dataDir,
      platform: fixture.platform,
      port: core.port,
      canonicalHost: canonical.host,
      canonicalOrigin: canonical.origin,
    });
    const authorizedHeaders = {
      host: canonical.host,
      origin: canonical.origin,
      'x-sapilume-web-session': session.sessionToken,
      'x-sapilume-csrf': session.csrfToken,
    };
    const boundary = 'sapilume-source-cascade-boundary';
    const multipart = [
      `--${boundary}\r\nContent-Disposition: form-data; name="importRequestId"\r\n\r\nimport-http-cascade`,
      `--${boundary}\r\nContent-Disposition: form-data; name="mode"\r\n\r\nIMPORT_ONLY`,
      `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="cascade.md"\r\nContent-Type: text/markdown\r\n\r\nHTTP cascade evidence`,
      `--${boundary}--`,
      '',
    ].join('\r\n');
    const imported = await http({
      port: core.port,
      path: '/api/v1/sources/files',
      method: 'POST',
      headers: {
        ...authorizedHeaders,
        'content-type': `multipart/form-data; boundary=${boundary}`,
      },
      body: multipart,
    });
    expect(imported.status).toBe(200);
    const sourceId = (JSON.parse(imported.body) as { sourceId: string }).sourceId;

    const previewed = await http({
      port: core.port,
      path: `/api/v1/sources/${sourceId}/deletion-previews`,
      method: 'POST',
      headers: { ...authorizedHeaders, 'content-type': 'application/json' },
      body: JSON.stringify({
        mode: 'DELETE_SOURCE_AND_EXCLUSIVE_COGNITIONS',
        requestId: 'http-cascade-preview',
        expectedSourceGeneration: 1,
      }),
    });
    expect(previewed.status).toBe(200);
    const preview = JSON.parse(previewed.body) as {
      previewId: string;
      sourceDisplayName: string | null;
      currentHeadDigest: string;
      deleteCount: number;
      degradeCount: number;
      keepCount: number;
      items: unknown[];
      nextOrdinal: number | null;
    };
    expect(preview).toMatchObject({
      sourceDisplayName: 'cascade.md',
      deleteCount: 0,
      degradeCount: 0,
      keepCount: 0,
      items: [],
      nextOrdinal: null,
    });
    expect(preview.currentHeadDigest).toMatch(/^[0-9a-f]{64}$/u);

    const confirmBody = JSON.stringify({
      mode: 'DELETE_SOURCE_AND_EXCLUSIVE_COGNITIONS',
      previewId: preview.previewId,
      confirm: true,
    });
    const confirmed = await http({
      port: core.port,
      path: `/api/v1/sources/${sourceId}`,
      method: 'DELETE',
      headers: {
        ...authorizedHeaders,
        'content-type': 'application/json',
        'content-length': String(Buffer.byteLength(confirmBody)),
      },
      body: confirmBody,
    });
    expect(confirmed.status, confirmed.body).toBe(200);

    const consumed = await http({
      port: core.port,
      path: `/api/v1/source-deletion-previews/${preview.previewId}/items`,
      headers: {
        host: canonical.host,
        'x-sapilume-web-session': session.sessionToken,
      },
    });
    expect(consumed.status).toBe(409);
    expect(JSON.parse(consumed.body)).toEqual({ error: { code: 'SOURCE_DELETION_PREVIEW_CONSUMED' } });

    const repeated = await http({
      port: core.port,
      path: `/api/v1/sources/${sourceId}/deletion-previews`,
      method: 'POST',
      headers: { ...authorizedHeaders, 'content-type': 'application/json' },
      body: JSON.stringify({
        mode: 'DELETE_SOURCE_AND_EXCLUSIVE_COGNITIONS',
        requestId: 'http-cascade-preview-after-delete',
        expectedSourceGeneration: 2,
      }),
    });
    expect(repeated.status).toBe(404);
    expect(JSON.parse(repeated.body)).toEqual({ error: { code: 'SOURCE_DELETION_TARGET_UNKNOWN' } });
  });
});
