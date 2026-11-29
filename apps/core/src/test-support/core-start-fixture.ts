import type { ClientRequest, IncomingMessage, RequestOptions } from 'node:http';
import { request } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createServer } from 'node:net';
import { type AgentListEntry, hasAgentProvider } from '../gateway/local-agent-gateway/agent-connection-contract.js';
import { ISOLATED_AGENT_PROBES } from './isolated-agent-probes.mjs';

export interface TestHttpResult {
  readonly status: number;
  readonly headers: Record<string, string | string[] | undefined>;
  readonly body: string;
}

export const TEST_HTTP_DEADLINE_MS = 30_000;
export const TEST_HTTP_MAX_RESPONSE_BYTES = 16 * 1024 * 1024;

export type TestHttpErrorCode =
  | 'TEST_HTTP_ABORTED'
  | 'TEST_HTTP_DEADLINE_EXCEEDED'
  | 'TEST_HTTP_REQUEST_FAILED'
  | 'TEST_HTTP_RESPONSE_ABORTED'
  | 'TEST_HTTP_RESPONSE_FAILED'
  | 'TEST_HTTP_RESPONSE_TOO_LARGE';

export class TestHttpError extends Error {
  constructor(
    readonly code: TestHttpErrorCode,
    cause?: unknown,
  ) {
    super(code);
    this.name = 'TestHttpError';
    if (cause !== undefined) this.cause = cause;
  }
}

export interface TestHttpControls {
  readonly signal?: AbortSignal;
  readonly deadlineMs?: number;
  readonly maximumResponseBytes?: number;
}

interface LoopbackHttpInput extends TestHttpControls {
  readonly port: number;
  readonly path: string;
  readonly method?: string;
  readonly headers?: Record<string, string>;
  readonly body?: string;
}

export const NOT_DETECTED_PROBE = ISOLATED_AGENT_PROBES.codexProbe;
export const PLUGIN_NOT_INSTALLED_PROBE = ISOLATED_AGENT_PROBES.codexPluginProbe;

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
      server.close((error) => {
        if (process.platform === 'win32' && error !== undefined) reject(error);
        else resolve(port);
      });
    });
    server.on('error', reject);
  });
}

function executeHttp(target: RequestOptions, body?: string | Buffer, controls: TestHttpControls = {}): Promise<TestHttpResult> {
  const deadlineMs = controls.deadlineMs ?? TEST_HTTP_DEADLINE_MS;
  const maximumResponseBytes = controls.maximumResponseBytes ?? TEST_HTTP_MAX_RESPONSE_BYTES;
  if (!Number.isSafeInteger(deadlineMs) || deadlineMs <= 0 || !Number.isSafeInteger(maximumResponseBytes) || maximumResponseBytes <= 0) {
    return Promise.reject(new TestHttpError('TEST_HTTP_REQUEST_FAILED'));
  }
  if (controls.signal?.aborted === true) return Promise.reject(new TestHttpError('TEST_HTTP_ABORTED', controls.signal.reason));

  return new Promise((resolve, reject) => {
    let settled = false;
    let response: IncomingMessage | null = null;
    let pending: ClientRequest;
    let deadline: NodeJS.Timeout;
    const cleanup = (): void => {
      clearTimeout(deadline);
      controls.signal?.removeEventListener('abort', abort);
    };
    const fail = (error: TestHttpError): void => {
      if (settled) return;
      settled = true;
      cleanup();
      response?.destroy();
      pending.destroy();
      reject(error);
    };
    const abort = (): void => fail(new TestHttpError('TEST_HTTP_ABORTED', controls.signal?.reason));

    pending = request(target, (incoming) => {
      response = incoming;
      const chunks: Buffer[] = [];
      let bytes = 0;
      incoming.on('data', (chunk: Buffer | string) => {
        if (settled) return;
        const buffered = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        bytes += buffered.length;
        if (bytes > maximumResponseBytes) {
          fail(new TestHttpError('TEST_HTTP_RESPONSE_TOO_LARGE'));
          return;
        }
        chunks.push(buffered);
      });
      incoming.on('error', (error) => fail(new TestHttpError('TEST_HTTP_RESPONSE_FAILED', error)));
      incoming.on('aborted', () => fail(new TestHttpError('TEST_HTTP_RESPONSE_ABORTED')));
      incoming.on('close', () => {
        if (!settled && !incoming.complete) fail(new TestHttpError('TEST_HTTP_RESPONSE_ABORTED'));
      });
      incoming.on('end', () => {
        if (settled) return;
        if (!incoming.complete) {
          fail(new TestHttpError('TEST_HTTP_RESPONSE_ABORTED'));
          return;
        }
        settled = true;
        cleanup();
        resolve({
          status: incoming.statusCode ?? 0,
          headers: incoming.headers,
          body: Buffer.concat(chunks).toString('utf8'),
        });
      });
    });
    pending.on('error', (error) => fail(new TestHttpError('TEST_HTTP_REQUEST_FAILED', error)));
    deadline = setTimeout(() => fail(new TestHttpError('TEST_HTTP_DEADLINE_EXCEEDED')), deadlineMs);
    controls.signal?.addEventListener('abort', abort, { once: true });
    try {
      if (body !== undefined) pending.write(body);
      pending.end();
    } catch (error) {
      fail(new TestHttpError('TEST_HTTP_REQUEST_FAILED', error));
    }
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
    input,
  );
}

export function loopbackUrlHttp(
  method: string,
  url: string,
  headers: Record<string, string> = {},
  body?: string | Buffer,
  controls: TestHttpControls = {},
): Promise<TestHttpResult> {
  const target = new URL(url);
  if (target.protocol !== 'http:' || (target.hostname !== '127.0.0.1' && target.hostname !== 'localhost' && !target.hostname.endsWith('.localhost'))) {
    return Promise.reject(new TestHttpError('TEST_HTTP_REQUEST_FAILED'));
  }
  // Exercise the server's canonical Host check on a direct loopback socket.
  return executeHttp(
    {
      method,
      headers: { host: target.host, ...headers },
      agent: false,
      hostname: '127.0.0.1',
      port: target.port,
      path: `${target.pathname}${target.search}`,
    },
    body,
    controls,
  );
}
