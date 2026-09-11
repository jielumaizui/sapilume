import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { openControlCenter } from '../../composition/control-center-launcher.js';
import { type RunningCore, startCore } from '../../composition/root.js';
import { FakePlatformAdapter } from '../../platform/platform-adapter.js';
import { ReadModelStore } from '../../support/read-models/read-model-store.js';
import { type CognitionFixtureRecord, seedCognitionFixture, seedCognitionFixtures } from '../../test-support/cognition-fixture.mjs';
import { freePort, loopbackHttp as http } from '../../test-support/core-start-fixture.js';
import { ISOLATED_AGENT_PROBES } from '../../test-support/isolated-agent-probes.mjs';
import { commitFileFixture } from '../../test-support/source-evidence-fixture.js';
import { SqliteCognitionRepository } from '../sqlite/cognition-repository.js';

const tempDirectories: string[] = [];
const runningCores: RunningCore[] = [];

afterEach(async () => {
  const failures: unknown[] = [];
  for (const core of runningCores.splice(0).reverse()) {
    try {
      await core.close();
    } catch (error) {
      failures.push(error);
    }
  }
  for (const directory of tempDirectories.splice(0).reverse()) {
    try {
      rmSync(directory, { recursive: true, force: true });
    } catch (error) {
      failures.push(error);
    }
  }
  if (failures.length > 0) throw new AggregateError(failures, 'export HTTP fixture cleanup failed');
});

async function fixture() {
  const dataDir = mkdtempSync(join(tmpdir(), 'sapilume-export-http-'));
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
  const createdDestination = mkdtempSync(join(tmpdir(), 'sapilume-export-destination-'));
  if (process.platform === 'win32') tempDirectories.push(createdDestination);
  const destinationRoot = realpathSync.native(createdDestination);
  if (process.platform !== 'win32') tempDirectories.push(destinationRoot);

  const cognitionRepository = new SqliteCognitionRepository(core.stack.db, new ReadModelStore(core.stack.db));
  const seedCognitions = (cognitions: readonly CognitionFixtureRecord[]): void =>
    seedCognitionFixtures({ database: core.stack.db, repository: cognitionRepository, cognitions });
  const seedCognition = (cognitionId: string, statement: string): void =>
    seedCognitionFixture({ database: core.stack.db, repository: cognitionRepository, cognitionId, statement });

  return { core, readHeaders, commandHeaders, destinationRoot, seedCognition, seedCognitions };
}

async function postJson(
  core: RunningCore,
  headers: Record<string, string>,
  path: string,
  body: unknown,
): Promise<{ status: number; json: Record<string, unknown> }> {
  const response = await http({
    port: core.port,
    path,
    method: 'POST',
    headers,
    body: JSON.stringify(body),
  });
  return { status: response.status, json: JSON.parse(response.body) };
}

async function currentStatus(core: RunningCore, headers: Record<string, string>): Promise<{ state: string; [key: string]: unknown }> {
  const response = await http({ port: core.port, path: '/api/v1/exports/current', headers });
  return (JSON.parse(response.body) as { status: { state: string } }).status;
}

async function awaitTerminalStatus(core: RunningCore, headers: Record<string, string>): Promise<{ state: string; [key: string]: unknown }> {
  for (let attempt = 0; attempt < 400; attempt += 1) {
    const status = await currentStatus(core, headers);
    if (status.state !== 'IDLE' && status.state !== 'RUNNING') return status;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error('export did not reach a terminal state in time');
}

describe('human-readable export routes', () => {
  it('runs preview → start → published export over the typed contract', async () => {
    const { core, readHeaders, commandHeaders, destinationRoot, seedCognition } = await fixture();
    seedCognition('cognition-1', 'route level cognition');

    const unauthorized = await http({
      port: core.port,
      path: '/api/v1/exports/current',
      headers: { host: new URL(core.url).host },
    });
    expect(unauthorized.status).toBe(401);
    expect(JSON.parse(unauthorized.body)).toEqual({ error: { code: 'WEB_SESSION_INVALID' } });
    expect((await currentStatus(core, readHeaders)).state).toBe('IDLE');

    const preview = await postJson(core, commandHeaders, '/api/v1/exports/preview', {
      requestId: 'request-1',
      includeEvidence: false,
    });
    expect(preview.status).toBe(200);
    expect(preview.json['preview']).toMatchObject({
      requestId: 'request-1',
      includeEvidence: false,
      cognitionCount: 1,
      evidenceSpanCount: 0,
      status: 'ACTIVE',
    });
    const previewId = (preview.json['preview'] as { previewId: string }).previewId;

    // Idempotent replay: the same request returns the stored preview.
    const replay = await postJson(core, commandHeaders, '/api/v1/exports/preview', {
      requestId: 'request-1',
      includeEvidence: false,
    });
    expect((replay.json['preview'] as { previewId: string }).previewId).toBe(previewId);

    // A write without the CSRF token never reaches the owner.
    const noCsrf = Object.fromEntries(Object.entries(commandHeaders).filter(([name]) => name !== 'x-sapilume-csrf'));
    const rejected = await postJson(core, noCsrf, '/api/v1/exports', {
      previewRequestId: 'request-1',
    });
    expect(rejected.status).toBe(403);

    const destination = join(destinationRoot, 'export-out');
    const started = await postJson(core, commandHeaders, '/api/v1/exports', {
      previewRequestId: 'request-1',
      destinationPath: destination,
    });
    expect(started.status).toBe(200);
    expect(started.json['status']).toMatchObject({ state: 'RUNNING' });

    const terminal = await awaitTerminalStatus(core, readHeaders);
    expect(terminal).toMatchObject({
      state: 'COMPLETED',
      path: destination,
      cognitionCount: 1,
      evidenceSpanCount: 0,
    });
    const manifest = JSON.parse(readFileSync(join(destination, 'manifest.json'), 'utf8')) as {
      cognitionCount: number;
      files: { path: string }[];
    };
    expect(manifest.cognitionCount).toBe(1);
    expect(manifest.files.map((file) => file.path)).toEqual(['cognitions/cognition-1.md']);
    expect(readFileSync(join(destination, 'cognitions', 'cognition-1.md'), 'utf8')).toContain('route level cognition');

    // The confirmed preview is consumed for every later start.
    const consumed = await postJson(core, commandHeaders, '/api/v1/exports', {
      previewRequestId: 'request-1',
      destinationPath: join(destinationRoot, 'second'),
    });
    expect(consumed.status).toBe(409);
    expect(consumed.json).toEqual({
      error: { code: 'EXPORT_PREVIEW_CONSUMED', details: { reason: 'CONSUMED' } },
    });
  });

  it('publishes evidence files when includeEvidence is requested', async () => {
    const { core, readHeaders, commandHeaders, destinationRoot, seedCognitions } = await fixture();
    const file = await commitFileFixture(core.stack.sourceEvidence, {
      importRequestId: 'import-alpha',
      fileOriginId: 'origin-alpha',
      userId: core.stack.userControl.getState().userId,
      mode: 'IMPORT_ONLY',
      displayName: 'alpha.md',
      permissionGeneration: 0,
      originalBytes: Buffer.from('route evidence body', 'utf8'),
      target: null,
      receivedAtMs: 5,
    });
    seedCognitions([
      {
        cognitionId: 'cognition-grounded',
        statement: 'grounded by evidence',
        basisSpanRefs: [
          {
            evidenceSpanId: file.evidenceSpanId,
            sourceRevisionId: file.sourceRevisionId,
            sourceId: file.sourceId,
          },
        ],
      },
    ]);

    const preview = await postJson(core, commandHeaders, '/api/v1/exports/preview', {
      requestId: 'request-evidence',
      includeEvidence: true,
    });
    expect(preview.json['preview']).toMatchObject({
      cognitionCount: 1,
      evidenceSpanCount: 1,
    });
    const destination = join(destinationRoot, 'with-evidence');
    await postJson(core, commandHeaders, '/api/v1/exports', {
      previewRequestId: 'request-evidence',
      destinationPath: destination,
    });
    const terminal = await awaitTerminalStatus(core, readHeaders);
    expect(terminal).toMatchObject({ state: 'COMPLETED', evidenceSpanCount: 1 });
    expect(readFileSync(join(destination, 'evidence', `${file.sourceId}.md`), 'utf8')).toContain('route evidence body');
  });

  it('maps drift, expiry, unknown previews and collisions to typed statuses', async () => {
    const { core, commandHeaders, destinationRoot, seedCognition } = await fixture();
    seedCognition('cognition-1', 'one');

    const unknown = await postJson(core, commandHeaders, '/api/v1/exports', {
      previewRequestId: 'never-created',
    });
    expect(unknown.status).toBe(404);
    expect(unknown.json).toEqual({ error: { code: 'EXPORT_PREVIEW_NOT_FOUND' } });

    const driftedPreview = await postJson(core, commandHeaders, '/api/v1/exports/preview', {
      requestId: 'request-drift',
      includeEvidence: false,
    });
    expect(driftedPreview.status).toBe(200);
    seedCognition('cognition-2', 'two');
    const drifted = await postJson(core, commandHeaders, '/api/v1/exports', {
      previewRequestId: 'request-drift',
      destinationPath: join(destinationRoot, 'drifted'),
    });
    expect(drifted.status).toBe(409);
    expect(drifted.json).toEqual({
      error: { code: 'EXPORT_PREVIEW_DRIFTED', details: { reason: 'DRIFTED' } },
    });

    const expiringPreview = await postJson(core, commandHeaders, '/api/v1/exports/preview', {
      requestId: 'request-expired',
      includeEvidence: false,
    });
    const expiredId = (expiringPreview.json['preview'] as { previewId: string }).previewId;
    core.stack.db.run(`UPDATE dl_export_previews SET created_at_ms = 1, expires_at_ms = 2 WHERE preview_id = ?`, expiredId);
    const expired = await postJson(core, commandHeaders, '/api/v1/exports', {
      previewRequestId: 'request-expired',
      destinationPath: join(destinationRoot, 'expired'),
    });
    expect(expired.status).toBe(410);
    expect(expired.json).toEqual({
      error: { code: 'EXPORT_PREVIEW_EXPIRED', details: { reason: 'EXPIRED' } },
    });

    const collisionPreview = await postJson(core, commandHeaders, '/api/v1/exports/preview', {
      requestId: 'request-collision',
      includeEvidence: false,
    });
    expect(collisionPreview.status).toBe(200);
    const colliding = join(destinationRoot, 'already-there');
    mkdirSync(colliding, { recursive: true });
    writeFileSync(join(colliding, 'keep.txt'), 'untouched');
    const collision = await postJson(core, commandHeaders, '/api/v1/exports', {
      previewRequestId: 'request-collision',
      destinationPath: colliding,
    });
    expect(collision.status).toBe(400);
    expect(collision.json).toEqual({ error: { code: 'EXPORT_DESTINATION_INVALID' } });
    expect(readFileSync(join(colliding, 'keep.txt'), 'utf8')).toBe('untouched');

    const idleCancel = await postJson(core, commandHeaders, '/api/v1/exports/current/cancel', {});
    expect(idleCancel.status).toBe(409);
    expect(idleCancel.json).toEqual({ error: { code: 'EXPORT_NOT_RUNNING' } });
  });

  it('cancels an in-flight export and publishes nothing', async () => {
    const { core, readHeaders, commandHeaders, destinationRoot, seedCognitions } = await fixture();
    seedCognitions(
      Array.from({ length: 3_000 }, (_, index) => ({
        cognitionId: `cognition-${index}`,
        statement: `cancel fixture statement ${index} ${'x'.repeat(128)}`,
      })),
    );
    const preview = await postJson(core, commandHeaders, '/api/v1/exports/preview', {
      requestId: 'request-cancel',
      includeEvidence: false,
    });
    expect((preview.json['preview'] as { cognitionCount: number }).cognitionCount).toBe(3_000);

    const destination = join(destinationRoot, 'cancelled-export');
    const started = await postJson(core, commandHeaders, '/api/v1/exports', {
      previewRequestId: 'request-cancel',
      destinationPath: destination,
    });
    expect(started.status).toBe(200);
    const cancelled = await postJson(core, commandHeaders, '/api/v1/exports/current/cancel', {});
    expect(cancelled.status).toBe(200);

    const terminal = await awaitTerminalStatus(core, readHeaders);
    expect(terminal.state).toBe('CANCELLED');
    expect(existsSync(destination)).toBe(false);
  }, 60_000);
});
