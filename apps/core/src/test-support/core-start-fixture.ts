import { request } from 'node:http';
import type { RequestOptions } from 'node:http';
import { createServer } from 'node:net';
import type { AddressInfo } from 'node:net';
import { hasAgentProvider, type AgentListEntry } from '../gateway/local-agent-gateway/agent-connection-contract.js';

export interface TestHttpResult {
  readonly status: number;
  readonly headers: Record<string, string | string[] | undefined>;
  readonly body: string;
}

interface LoopbackHttpInput {
  readonly port: number;
  readonly path: string;
  readonly method?: string;
  readonly headers?: Record<string, string>;
  readonly body?: string;
}

export const NOT_DETECTED_PROBE = {
  probeCodex: () =>
    Promise.resolve({
      cli: { version: null, error: null },
      desktop: { version: null, error: null },
      ideExtensionDetected: false,
      ideExtensionError: null,
      codexInstallationId: null,
      codexInstallationIdError: null,
    }),
};

export const PLUGIN_NOT_INSTALLED_PROBE = {
  probeCodexPlugin: () =>
    Promise.resolve({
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

export const CLINE_NOT_DETECTED_PROBE = {
  probeCline: () =>
    Promise.resolve({
      cli: { version: null, error: null },
      installationId: null,
      installationIdError: null,
    }),
};

export const CLINE_PLUGIN_NOT_INSTALLED_PROBE = {
  probeClinePlugin: () =>
    Promise.resolve({
      configured: false,
      definitionDigest: null,
      error: null,
    }),
};

export const OPENCLAW_NOT_DETECTED_PROBE = {
  probeOpenClaw: () =>
    Promise.resolve({
      cli: { version: null, error: null },
      installationId: null,
      installationIdError: null,
    }),
};

export const OPENCLAW_PLUGIN_NOT_INSTALLED_PROBE = {
  probeOpenClawPlugin: () =>
    Promise.resolve({
      configured: false,
      definitionDigest: null,
      error: null,
    }),
};

export function requireAgentProvider(agents: readonly AgentListEntry[], agentType: string) {
  const entry = agents.find((agent) => agent.agentType === agentType);
  if (entry === undefined || !hasAgentProvider(entry)) {
    throw new Error(`${agentType} provider is unavailable`);
  }
  return entry.provider;
}

export function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.listen(0, '127.0.0.1', () => {
      const port = (server.address() as AddressInfo).port;
      server.close(() => resolve(port));
    });
    server.on('error', reject);
  });
}

function executeHttp(target: RequestOptions, body?: string | Buffer): Promise<TestHttpResult> {
  return new Promise((resolve, reject) => {
    const pending = request(target, (response) => {
      const chunks: Buffer[] = [];
      response.on('data', (chunk: Buffer) => chunks.push(chunk));
      response.on('end', () =>
        resolve({
          status: response.statusCode ?? 0,
          headers: response.headers,
          body: Buffer.concat(chunks).toString('utf8'),
        }),
      );
    });
    pending.on('error', reject);
    if (body !== undefined) pending.write(body);
    pending.end();
  });
}

export function loopbackHttp(input: LoopbackHttpInput): Promise<TestHttpResult> {
  return executeHttp(
    {
      hostname: '127.0.0.1',
      port: input.port,
      path: input.path,
      method: input.method ?? 'GET',
      headers: input.headers,
      agent: false,
    },
    input.body,
  );
}

export function urlHttp(method: string, url: string, headers: Record<string, string> = {}, body?: string | Buffer): Promise<TestHttpResult> {
  const target = new URL(url);
  return executeHttp(
    {
      method,
      headers,
      agent: false,
      protocol: target.protocol,
      hostname: target.hostname,
      port: target.port,
      path: `${target.pathname}${target.search}`,
    },
    body,
  );
}
