import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { openControlCenter } from '../../composition/control-center-launcher.js';
import { scanSupportBundle } from '../../composition/support-redaction.js';
import { startCore, type RunningCore } from '../../composition/root.js';
import { FakePlatformAdapter } from '../../platform/platform-adapter.js';
import { freePort, loopbackHttp as http } from '../../test-support/core-start-fixture.js';
import { ISOLATED_AGENT_PROBES } from '../../test-support/isolated-agent-probes.mjs';

const directories: string[] = [];
const cores: RunningCore[] = [];
afterEach(async () => {
  if (process.platform === 'win32') {
    const failures: unknown[] = [];
    for (const core of cores.splice(0).reverse()) {
      try {
        await core.close();
      } catch (error) {
        failures.push(error);
      }
    }
    for (const root of directories.splice(0).reverse()) {
      try {
        rmSync(root, { recursive: true, force: true });
      } catch (error) {
        failures.push(error);
      }
    }
    if (failures.length > 0) throw new AggregateError(failures, 'diagnostics routes fixture cleanup failed');
    return;
  }
  while (cores.length > 0) await cores.pop()?.close();
  while (directories.length > 0) rmSync(directories.pop()!, { recursive: true, force: true });
});

async function fixture() {
  const dataDir = mkdtempSync(join(tmpdir(), 'sapilume-diagnostics-http-'));
  directories.push(dataDir);
  const outputDir = mkdtempSync(join(tmpdir(), 'sapilume-diagnostics-support-'));
  directories.push(outputDir);
  const uiDir = join(dataDir, 'ui');
  mkdirSync(uiDir);
  writeFileSync(join(uiDir, 'index.html'), '<title>Sapilume</title>');
  const platform = new FakePlatformAdapter(dataDir);
  const core = await startCore({
    dataDir,
    uiDir,
    platform,
    port: await freePort(),
    autoOpen: false,
    ...ISOLATED_AGENT_PROBES,
  });
  cores.push(core);
  const canonical = new URL(core.url);
  const opened = await openControlCenter({ runtimeRoot: dataDir }, platform);
  const ticket = new URLSearchParams(new URL(opened.openUrl).hash.slice(1)).get('sapilume-bootstrap');
  if (ticket === null) throw new Error('missing ticket');
  const bootstrap = await http({
    port: core.port,
    path: '/api/v1/session/bootstrap',
    method: 'POST',
    headers: { host: canonical.host, origin: canonical.origin, 'content-type': 'application/json' },
    body: JSON.stringify({ ticket }),
  });
  const session = JSON.parse(bootstrap.body) as { sessionToken: string; csrfToken: string };
  const readHeaders = {
    host: canonical.host,
    origin: canonical.origin,
    'x-sapilume-web-session': session.sessionToken,
  };
  return {
    core,
    outputDir,
    readHeaders,
    commandHeaders: { ...readHeaders, 'content-type': 'application/json', 'x-sapilume-csrf': session.csrfToken },
  };
}

describe('unique diagnostics routes', () => {
  it('reads current storage facts and runs bounded cleanup through the web mutation guard', async () => {
    const { core, readHeaders, commandHeaders } = await fixture();
    const measured = await http({ port: core.port, path: '/api/v1/diagnostics/storage', headers: commandHeaders });
    expect(measured.status, measured.body).toBe(200);
    const summary = JSON.parse(measured.body) as {
      measuredAtMs: number;
      databaseBytes: number;
      availableDiskBytes: number;
      warningBudgetGiB: number;
      warningActive: boolean;
      counts: Record<string, number>;
      expiredPackCount: number;
    };
    expect(summary.measuredAtMs).toBeGreaterThan(0);
    expect(summary.databaseBytes).toBeGreaterThan(0);
    expect(summary.availableDiskBytes).toBeGreaterThan(0);
    expect(summary.warningBudgetGiB).toBe(0);
    expect(summary.warningActive).toBe(false);
    expect(summary.counts).toMatchObject({ sources: 0, cognitions: 0, runs: 0, packs: 0, evaluations: 0, samples: 0 });
    expect(summary.expiredPackCount).toBe(0);
    expect(summary).toHaveProperty('lastCleanup', null);
    const rejected = await http({
      port: core.port,
      path: '/api/v1/diagnostics/storage/cleanup',
      method: 'POST',
      headers: { ...readHeaders, 'content-type': 'application/json' },
      body: '{}',
    });
    expect(rejected.status).toBe(403);
    const cleaned = await http({ port: core.port, path: '/api/v1/diagnostics/storage/cleanup', method: 'POST', headers: commandHeaders, body: '{}' });
    expect(cleaned.status, cleaned.body).toBe(200);
    expect(JSON.parse(cleaned.body)).toMatchObject({ expiredPacksRemoved: 0, evolutionHistory: 'SPACE' });
    expect(core.stack.db.get('SELECT kind, summary FROM app_activity_log WHERE kind = ?', 'STORAGE_CLEANUP')).toEqual({
      kind: 'STORAGE_CLEANUP',
      summary: 'expiredPacks=0; evolutionHistory=SPACE',
    });
    const after = await http({ port: core.port, path: '/api/v1/diagnostics/storage', headers: commandHeaders });
    expect(JSON.parse(after.body)).toMatchObject({ lastCleanup: { expiredPacksRemoved: 0, evolutionHistory: 'SPACE' } });
  });

  it('keeps summary cheap and makes full checks plus support creation explicit', async () => {
    const { core, outputDir, readHeaders, commandHeaders } = await fixture();
    const summary = await http({ port: core.port, path: '/api/v1/diagnostics/f1', headers: readHeaders });
    expect(summary.status).toBe(200);
    expect(JSON.parse(summary.body)).toHaveProperty('readModels');

    const full = await http({
      port: core.port,
      path: '/api/v1/diagnostics/recheck',
      method: 'POST',
      headers: commandHeaders,
      body: '{}',
    });
    expect(full.status).toBe(200);
    expect(JSON.parse(full.body)).toMatchObject({
      status: 'WARN',
      checks: [{ checkId: 'ONLINE_SUMMARY', status: 'PASS' }, { reasonCode: 'ACTIVE_PAIR_REQUIRED' }],
    });

    const preview = await http({
      port: core.port,
      path: '/api/v1/diagnostics/support/preview',
      method: 'POST',
      headers: commandHeaders,
      body: '{}',
    });
    expect(preview.status).toBe(200);
    const previewBody = JSON.parse(preview.body) as { previewId: string; maximumBytes: number };
    expect(previewBody).toMatchObject({ maximumBytes: 4 * 1024 * 1024 });

    const missingDestination = await http({
      port: core.port,
      path: '/api/v1/diagnostics/support/create',
      method: 'POST',
      headers: commandHeaders,
      body: JSON.stringify({ previewId: previewBody.previewId }),
    });
    expect(missingDestination.status).toBe(400);

    const destinationPath = join(outputDir, 'support.json');
    const created = await http({
      port: core.port,
      path: '/api/v1/diagnostics/support/create',
      method: 'POST',
      headers: commandHeaders,
      body: JSON.stringify({ previewId: previewBody.previewId, destinationPath }),
    });
    expect(created.status).toBe(200);
    const result = JSON.parse(created.body) as { path: string; bytes: number };
    const bytes = readFileSync(result.path);
    expect(bytes.length).toBe(result.bytes);
    expect(() => scanSupportBundle(bytes)).not.toThrow();
  });

  it('rejects unauthenticated reads and commands', async () => {
    const { core } = await fixture();
    const preview = await http({
      port: core.port,
      path: '/api/v1/diagnostics/support/preview',
      method: 'POST',
      body: '{}',
    });
    expect(preview.status).not.toBe(200);
    const create = await http({
      port: core.port,
      path: '/api/v1/diagnostics/support/create',
      method: 'POST',
      body: '{}',
    });
    expect(create.status).not.toBe(200);
  });
});
