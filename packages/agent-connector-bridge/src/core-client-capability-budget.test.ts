import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import {
  AGENT_CONNECTOR_CONTRACT_VERSION,
  AGENT_CONNECTOR_WIRE_MAX_BYTES,
  agentConnectorCapabilityFingerprint,
} from '@sapilume/contracts/agent-connector-contract';
import { RUNTIME_DESCRIPTOR_FILENAME } from '@sapilume/contracts/runtime-descriptor';
import { AgentConnectorCoreClient } from './core-client.js';

const roots: string[] = [];
const servers: Server[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

async function fixture(platform: 'darwin' | 'win32', body: string) {
  const server = createServer((request, response) => {
    request.resume();
    request.on('end', () => {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(request.url === '/health/live' ? JSON.stringify({ status: 'ok', runtimeId: 'budget-runtime' }) : body);
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  const root = mkdtempSync(join(tmpdir(), 'sapilume-native-budget-'));
  roots.push(root);
  writeFileSync(
    join(root, RUNTIME_DESCRIPTOR_FILENAME),
    JSON.stringify({
      schemaVersion: 2,
      runtimeId: 'budget-runtime',
      installationId: 'installation',
      bootstrapCredentialAccount: 'isolated-account',
      pid: process.pid,
      port,
      canonicalUrl: `http://127.0.0.1:${port}/`,
      startedAtMs: 1,
    }),
    { mode: 0o600 },
  );
  return AgentConnectorCoreClient.connect({ dataDir: root, platform, credentialReader: async () => 'x'.repeat(32) });
}
const executionId = randomUUID();
const request = {
  agentType: 'codex',
  surfaceId: 'tui',
  connectorInstallationId: 'installation',
  capabilityFingerprint: agentConnectorCapabilityFingerprint({ agentType: 'codex', surfaceId: 'tui' }),
  runId: 'run',
  tool: 'STATUS' as const,
  target: { kind: 'EXECUTION' as const, executionId },
};

it.each(['darwin', 'win32'] as const)(
  'reads a bounded larger native result through the original %s client without enlarging ordinary responses',
  async (platform) => {
    const text = 'x'.repeat(300_000);
    const body = JSON.stringify({
      contractVersion: AGENT_CONNECTOR_CONTRACT_VERSION,
      outcome: 'STATUS',
      detailCode: null,
      requestId: null,
      executionId,
      problemId: randomUUID(),
      revision: 1,
      renderedText: 'LIMITED: read the full generated Source.',
      result: {
        state: 'SUCCEEDED',
        methodVersion: 'BUILTIN_BASELINE_V2',
        outcomeState: 'UNKNOWN',
        evidenceRefs: [],
        observation: null,
        output: { role: 'AGENT_GENERATED', text, sourceRef: { sourceId: 'source', sourceRevisionId: 'revision', evidenceSpanId: 'span' } },
      },
    });
    const client = await fixture(platform, body);
    expect((await client.exchangeCapability(request, 'isolated-binding')).result?.output?.text).toBe(text);
    await expect(client.status('codex')).rejects.toMatchObject({ code: 'CORE_RESPONSE_TOO_LARGE' });
  },
);

it.each(['darwin', 'win32'] as const)('rejects native bytes beyond the common wire bound over %s before JSON decoding', async (platform) => {
  const client = await fixture(platform, 'x'.repeat(AGENT_CONNECTOR_WIRE_MAX_BYTES + 1));
  await expect(client.exchangeCapability(request, 'isolated-binding')).rejects.toMatchObject({ code: 'CORE_RESPONSE_TOO_LARGE' });
});

it.each(['darwin', 'win32'] as const)('keeps the exact ordinary and capability byte limits through the %s client', async (platform) => {
  const status = JSON.stringify({
    contractVersion: 17,
    agentType: 'codex',
    registration: null,
    state: null,
    reasonCode: null,
    binding: 'missing',
    sessionGeneration: null,
  });
  const capability = JSON.stringify({
    contractVersion: 17,
    outcome: 'UNSUPPORTED',
    detailCode: null,
    requestId: null,
    executionId: null,
    problemId: null,
    revision: null,
    result: null,
    renderedText: null,
  });
  for (const offset of [-1, 0, 1]) {
    const ordinary = await fixture(platform, status.padEnd(256 * 1024 + offset, ' '));
    if (offset > 0) await expect(ordinary.status('codex')).rejects.toMatchObject({ code: 'CORE_RESPONSE_TOO_LARGE' });
    else expect((await ordinary.status('codex')).binding).toBe('missing');
    const large = await fixture(platform, capability.padEnd(AGENT_CONNECTOR_WIRE_MAX_BYTES + offset, ' '));
    if (offset > 0) await expect(large.exchangeCapability(request, 'isolated-binding')).rejects.toMatchObject({ code: 'CORE_RESPONSE_TOO_LARGE' });
    else expect((await large.exchangeCapability(request, 'isolated-binding')).outcome).toBe('UNSUPPORTED');
  }
});
