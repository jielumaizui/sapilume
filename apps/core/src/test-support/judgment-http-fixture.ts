import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { PublicWebTransport } from '../adapters/external-search/public-web-transport.js';
import type { ModelTransport } from '../adapters/cognition-model/openai-compatible-adapter.js';
import { openControlCenter } from '../composition/control-center-launcher.js';
import { type RunningCore, startCore } from '../composition/root.js';
import { FakePlatformAdapter } from '../platform/platform-adapter.js';
import { freePort, loopbackHttp as http } from './core-start-fixture.js';
import { ISOLATED_AGENT_PROBES } from './isolated-agent-probes.mjs';

export async function startJudgmentHttpFixture(
  roots: string[],
  cores: RunningCore[],
  publicWebTransport?: PublicWebTransport,
  modelTransport?: ModelTransport,
) {
  const root = mkdtempSync(join(tmpdir(), 'sapilume-judgment-http-'));
  roots.push(root);
  const dataDir = join(root, 'data');
  const uiDir = join(root, 'ui');
  mkdirSync(uiDir, { recursive: true });
  writeFileSync(join(uiDir, 'index.html'), '<!doctype html><title>Sapilume</title>');
  const platform = new FakePlatformAdapter(dataDir);
  const core = await startCore({
    dataDir,
    uiDir,
    platform,
    port: await freePort(),
    autoOpen: false,
    publicWebTransport,
    modelTransport,
    ...ISOLATED_AGENT_PROBES,
  });
  cores.push(core);
  const canonical = new URL(core.url);
  const opened = await openControlCenter({ runtimeRoot: dataDir }, platform);
  const ticket = new URLSearchParams(new URL(opened.openUrl).hash.slice(1)).get('sapilume-bootstrap');
  if (ticket === null) throw new Error('missing browser ticket');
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
    platform,
    readHeaders,
    commandHeaders: {
      ...readHeaders,
      'content-type': 'application/json',
      'x-sapilume-csrf': session.csrfToken,
    },
  };
}
