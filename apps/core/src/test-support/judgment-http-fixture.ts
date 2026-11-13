import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ModelTransport } from '../adapters/cognition-model/cognition-json-adapter.js';
import type { PublicWebTransport } from '../adapters/external-search/public-web-transport.js';
import { openControlCenter } from '../composition/control-center-launcher.js';
import { type RunningCore, type StartCoreOptions, startCore } from '../composition/root.js';
import type { ConversationHistoryReader } from '../modules/source-evidence/source-conversation-history-contract.js';
import { FakePlatformAdapter } from '../platform/platform-adapter.js';
import { freePort, loopbackHttp as http } from './core-start-fixture.js';
import { ISOLATED_AGENT_PROBES } from './isolated-agent-probes.mjs';

// Resolve the compiled module during test collection, before per-case deadlines.
const productionStart = (await import('../../dist/composition/root.js')).startCore as unknown as typeof startCore;

export const judgmentHttpPayload = {
  trigger: {
    decisionDomain: 'dependency choices',
    situationSummary: 'Choose a production dependency',
    requiredCues: ['maintenance history', 'exit cost'],
    excludedCues: ['popularity alone'],
  },
  judgmentMoves: [{ kind: 'CHECK', prompt: 'Check maintenance history', materiality: 'REQUIRED' }],
  evidenceRequirements: [
    {
      role: 'SUPPORT',
      description: 'Use primary maintenance records',
      acceptableSourceKindIds: ['FILE', 'USER_COMMAND'],
      minIndependentGroups: 1,
      requiresObjectiveObservation: false,
    },
  ],
  applicability: {
    summary: 'Production dependency choices',
    activities: ['software design'],
    objects: ['dependencies'],
    toolsTechnologies: [],
    environments: ['production'],
    audiences: [],
  },
  recommendedObservation: 'Review the latest two release cycles',
} as const;

export async function startJudgmentHttpFixture(
  roots: string[],
  cores: RunningCore[],
  publicWebTransport?: PublicWebTransport,
  modelTransport?: ModelTransport,
  builtUiDir?: string,
  conversationHistoryReaders?: readonly ConversationHistoryReader[],
  runtimePlatformPolicy?: StartCoreOptions['runtimePlatformPolicy'],
) {
  const root = mkdtempSync(join(tmpdir(), 'sapilume-judgment-http-'));
  roots.push(root);
  const dataDir = join(root, 'data');
  const uiDir = builtUiDir ?? join(root, 'ui');
  if (builtUiDir === undefined) {
    mkdirSync(uiDir, { recursive: true });
    writeFileSync(join(uiDir, 'index.html'), '<!doctype html><title>Sapilume</title>');
  }
  const platform = new FakePlatformAdapter(dataDir);
  const core = await productionStart({
    dataDir,
    uiDir,
    platform,
    port: await freePort(),
    autoOpen: false,
    publicWebTransport,
    modelTransport,
    conversationHistoryReaders,
    runtimePlatformPolicy,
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
