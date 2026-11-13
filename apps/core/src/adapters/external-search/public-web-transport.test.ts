import { EventEmitter } from 'node:events';
import type { ClientRequest, IncomingMessage } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { beforeEach, describe, expect, it, type Mock, vi } from 'vitest';
import { GuardedPublicWebFetchAdapter } from './guarded-public-web-fetch-adapter.js';
import { NodePublicWebTransport } from './public-web-transport.js';

vi.mock('node:https', () => ({ request: vi.fn() }));
beforeEach(() => vi.clearAllMocks());

class FakeRequest extends EventEmitter {
  readonly writes: Buffer[] = [];
  ends = 0;
  onEnd: (() => void) | null = null;

  setTimeout(): this {
    return this;
  }
  write(body: Buffer): boolean {
    this.writes.push(Buffer.from(body));
    return true;
  }
  end(): this {
    this.ends += 1;
    this.onEnd?.();
    return this;
  }
  destroy(error?: Error): this {
    if (error !== undefined) this.emit('error', error);
    return this;
  }
}

function fixture() {
  const request = new FakeRequest();
  const controller = new AbortController();
  let respond: ((response: IncomingMessage) => void) | null = null;
  const mock = httpsRequest as unknown as Mock;
  mock.mockImplementation((_url: URL, _options: unknown, handler: (response: IncomingMessage) => void) => {
    respond = handler;
    return request as unknown as ClientRequest;
  });
  const transport = new NodePublicWebTransport(
    async () => [{ address: '93.184.216.34', family: 4 }],
    async () => ({ kind: 'DIRECT' }),
  );
  const response = (peerAddress: string, headers: Record<string, string> = {}, end = true) => {
    const incoming = Object.assign(new EventEmitter(), {
      statusCode: 200,
      headers,
      socket: { remoteAddress: peerAddress },
      destroy: () => undefined,
    }) as unknown as IncomingMessage;
    if (respond === null) throw new Error('REQUEST_NOT_STARTED');
    respond(incoming);
    if (end) incoming.emit('end');
    return incoming;
  };
  const send = transport.request({
    url: 'https://example.com/search',
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: Buffer.from('synthetic query'),
    maximumResponseBytes: 1024,
    timeoutMs: 1000,
    policy: { allowedPorts: [443], hostAllowlist: ['example.com'] },
    signal: controller.signal,
  });
  return { request, mock, response, send, controller };
}

describe('public HTTPS transport pinned peer', () => {
  it('reports a syntactically valid HTTP destination as not sent without opening a socket', async () => {
    const result = await new NodePublicWebTransport().request({
      url: 'http://example.com/page',
      method: 'GET',
      headers: {},
      body: null,
      maximumResponseBytes: 1024,
      timeoutMs: 1000,
      policy: { allowedPorts: [443], hostAllowlist: [] },
    });
    expect(result).toEqual({ outcome: 'FAILED', sendFact: 'NOT_SENT', error: expect.objectContaining({ code: 'PUBLIC_WEB_URL_REJECTED' }) });
    expect(httpsRequest).not.toHaveBeenCalled();
  });

  it.each(['write', 'end'] as const)('retains the original synchronous %s error and uncertain send fact', async (method) => {
    const { request, mock, send } = fixture();
    await vi.waitFor(() => expect(mock).toHaveBeenCalledOnce());
    const error = Object.assign(new Error('synthetic write failure'), { code: 'SYNTHETIC_WRITE_FAILURE' });
    vi.spyOn(request, method).mockImplementation(() => {
      throw error;
    });
    const socket = Object.assign(new EventEmitter(), { connecting: true, remoteAddress: '93.184.216.34', authorized: true });
    expect(() => request.emit('socket', socket)).not.toThrow();
    const result = await send;
    expect(result).toEqual({ outcome: 'FAILED', sendFact: 'UNKNOWN', error });
    if (result.outcome !== 'FAILED') throw new Error('EXPECTED_FAILED');
    expect(result.error).toBe(error);
  });

  it.each(['header-limit', 'data-limit', 'stream-error', 'abort'] as const)('keeps confirmed response facts after %s', async (failure) => {
    const { request, mock, response, send, controller } = fixture();
    await vi.waitFor(() => expect(mock).toHaveBeenCalledOnce());
    const socket = Object.assign(new EventEmitter(), { connecting: true, remoteAddress: '93.184.216.34', authorized: true });
    request.emit('socket', socket);
    const incoming = response('93.184.216.34', failure === 'header-limit' ? { 'content-length': '1025' } : {}, false);
    const error = Object.assign(new Error('synthetic body failure'), { code: 'SYNTHETIC_BODY_FAILURE' });
    if (failure === 'data-limit') incoming.emit('data', Buffer.alloc(1025));
    if (failure === 'stream-error') incoming.emit('error', error);
    if (failure === 'abort') {
      const options = mock.mock.calls[0]![1] as { signal: AbortSignal };
      options.signal.addEventListener('abort', () => request.destroy(error), { once: true });
      controller.abort();
    }
    const result = await send;
    expect(result).toMatchObject({ outcome: 'FAILED', sendFact: 'RESPONSE_RECEIVED' });
    if (result.outcome !== 'FAILED') throw new Error('EXPECTED_FAILED');
    if (failure === 'stream-error') expect(result.error).toBe(error);
    else expect(result.error).toMatchObject({ code: failure === 'abort' ? 'PUBLIC_WEB_ABORTED' : 'PUBLIC_WEB_RESPONSE_TOO_LARGE' });
    expect(request.ends).toBe(1);
  });

  it('does not confirm an untrusted response peer or revise a settled failure on late headers', async () => {
    const { request, mock, response, send } = fixture();
    await vi.waitFor(() => expect(mock).toHaveBeenCalledOnce());
    request.emit('socket', Object.assign(new EventEmitter(), { connecting: true, remoteAddress: '93.184.216.34', authorized: true }));
    response('127.0.0.1');
    const result = await send;
    expect(result).toEqual({ outcome: 'FAILED', sendFact: 'UNKNOWN', error: expect.objectContaining({ code: 'PUBLIC_WEB_PEER_MISMATCH' }) });
    response('93.184.216.34');
    expect(await send).toBe(result);
    expect(result).toMatchObject({ sendFact: 'UNKNOWN' });
  });

  it('rejects forbidden headers before selecting a route or resolving DNS', async () => {
    const resolve = vi.fn(async () => [{ address: '198.18.0.48', family: 4 as const }]);
    const route = vi.fn(async () => ({ kind: 'DIRECT' as const }));
    await expect(
      new NodePublicWebTransport(resolve, route).request({
        url: 'https://example.com/search',
        method: 'GET',
        headers: { Cookie: 'synthetic=1' },
        body: null,
        maximumResponseBytes: 1024,
        timeoutMs: 1000,
        policy: { allowedPorts: [443], hostAllowlist: ['example.com'] },
      }),
    ).resolves.toEqual({
      outcome: 'FAILED',
      sendFact: 'NOT_SENT',
      error: expect.objectContaining({ code: 'PUBLIC_WEB_HEADER_REJECTED', message: 'PUBLIC_WEB_HEADER_REJECTED' }),
    });
    expect(route).not.toHaveBeenCalled();
    expect(resolve).not.toHaveBeenCalled();
    expect(httpsRequest).not.toHaveBeenCalled();
  });

  it('re-resolves a same-origin redirect and refuses its second-hop private address before opening a socket', async () => {
    const resolve = vi
      .fn()
      .mockResolvedValueOnce([{ address: '93.184.216.34', family: 4 }])
      .mockResolvedValueOnce([{ address: '93.184.216.34', family: 4 }])
      .mockResolvedValueOnce([{ address: '169.254.169.254', family: 4 }]);
    const mock = httpsRequest as unknown as Mock;
    mock.mockImplementation((url: URL, _options: unknown, respond: (response: IncomingMessage) => void) => {
      const request = new FakeRequest();
      request.onEnd = () => {
        const redirect = url.pathname === '/start';
        const incoming = Object.assign(new EventEmitter(), {
          statusCode: url.pathname === '/robots.txt' ? 404 : redirect ? 302 : 200,
          headers: redirect
            ? { location: '/final' }
            : { 'content-type': 'text/plain', link: '<https://creativecommons.org/publicdomain/zero/1.0/>; rel="license"' },
          socket: { remoteAddress: '93.184.216.34' },
          destroy: () => undefined,
        }) as unknown as IncomingMessage;
        queueMicrotask(() => {
          respond(incoming);
          incoming.emit('end');
        });
      };
      queueMicrotask(() => {
        const socket = Object.assign(new EventEmitter(), { connecting: true, remoteAddress: '93.184.216.34', authorized: false });
        request.emit('socket', socket);
        socket.emit('connect');
        socket.authorized = true;
        socket.emit('secureConnect');
      });
      return request as unknown as ClientRequest;
    });
    const adapter = new GuardedPublicWebFetchAdapter(new NodePublicWebTransport(resolve, async () => ({ kind: 'DIRECT' })), null);
    await expect(
      adapter.fetch({
        url: 'https://example.com/start',
        policy: { allowedPorts: [443], hostAllowlist: ['example.com'] },
        allowedMediaTypes: ['text/plain'],
        maximumBytes: 1024,
        maximumRedirects: 2,
        signal: new AbortController().signal,
      }),
    ).resolves.toEqual({
      outcome: 'FAILED',
      code: 'PUBLIC_WEB_DNS_REJECTED',
      sendFact: 'RESPONSE_RECEIVED',
      transportFailure: { error: expect.objectContaining({ code: 'PUBLIC_WEB_DNS_REJECTED' }) },
    });
    expect(resolve).toHaveBeenCalledTimes(3);
    expect(mock).toHaveBeenCalledTimes(2);
  });

  it('expires a DNS lookup that never resolves before any socket or request is created', async () => {
    const transport = new NodePublicWebTransport(
      async () => await new Promise<never>(() => undefined),
      async () => ({ kind: 'DIRECT' }),
    );
    await expect(
      transport.request({
        url: 'https://example.com/search',
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: Buffer.from('synthetic query'),
        maximumResponseBytes: 1024,
        timeoutMs: 50,
        policy: { allowedPorts: [443], hostAllowlist: ['example.com'] },
      }),
    ).resolves.toEqual({
      outcome: 'FAILED',
      sendFact: 'NOT_SENT',
      error: expect.objectContaining({ code: 'PUBLIC_WEB_TIMEOUT', message: 'PUBLIC_WEB_TIMEOUT' }),
    });
    expect(httpsRequest).not.toHaveBeenCalled();
  }, 1_000);

  it('uses the same wall-clock deadline after TLS when a server never finishes its response', async () => {
    const { request, mock, send } = fixture();
    await vi.waitFor(() => expect(mock).toHaveBeenCalledOnce());
    const options = mock.mock.calls[0]![1] as { signal: AbortSignal };
    options.signal.addEventListener('abort', () => request.destroy(new Error('HTTPS_ABORTED')), { once: true });
    const socket = Object.assign(new EventEmitter(), { connecting: true, remoteAddress: '93.184.216.34', authorized: false });
    request.emit('socket', socket);
    socket.emit('connect');
    socket.authorized = true;
    socket.emit('secureConnect');
    expect(request.ends).toBe(1);
    await expect(send).resolves.toEqual({
      outcome: 'FAILED',
      sendFact: 'UNKNOWN',
      error: expect.objectContaining({ code: 'PUBLIC_WEB_TIMEOUT', message: 'PUBLIC_WEB_TIMEOUT' }),
    });
  }, 2_000);

  it('never writes a request body before the socket peer matches the resolved address', async () => {
    const { request, mock, send } = fixture();
    await vi.waitFor(() => expect(mock).toHaveBeenCalledOnce());
    const socket = Object.assign(new EventEmitter(), { connecting: true, remoteAddress: '127.0.0.1', authorized: false });
    request.emit('socket', socket);
    expect(request.writes).toEqual([]);
    expect(request.ends).toBe(0);
    socket.emit('connect');
    await expect(send).resolves.toEqual({
      outcome: 'FAILED',
      sendFact: 'NOT_SENT',
      error: expect.objectContaining({ code: 'PUBLIC_WEB_PEER_MISMATCH', message: 'PUBLIC_WEB_PEER_MISMATCH' }),
    });
    expect(request.writes).toEqual([]);
    expect(request.ends).toBe(0);
  });

  it('sends only after the pinned peer check succeeds', async () => {
    const { request, mock, response, send } = fixture();
    await vi.waitFor(() => expect(mock).toHaveBeenCalledOnce());
    const socket = Object.assign(new EventEmitter(), { connecting: true, remoteAddress: '93.184.216.34', authorized: false });
    request.emit('socket', socket);
    expect(request.writes).toEqual([]);
    socket.emit('connect');
    expect(request.writes).toEqual([]);
    socket.authorized = true;
    socket.emit('secureConnect');
    expect(request.writes.map((body) => body.toString('utf8'))).toEqual(['synthetic query']);
    expect(request.ends).toBe(1);
    response('93.184.216.34');
    await expect(send).resolves.toMatchObject({ outcome: 'RESPONSE', response: { statusCode: 200, peerAddress: '93.184.216.34' } });
  });

  it('rejects an unverified TLS session even when the TCP peer matches', async () => {
    const { request, mock, send } = fixture();
    await vi.waitFor(() => expect(mock).toHaveBeenCalledOnce());
    const socket = Object.assign(new EventEmitter(), { connecting: true, remoteAddress: '93.184.216.34', authorized: false });
    request.emit('socket', socket);
    socket.emit('connect');
    socket.emit('secureConnect');
    await expect(send).resolves.toEqual({
      outcome: 'FAILED',
      sendFact: 'NOT_SENT',
      error: expect.objectContaining({ code: 'PUBLIC_WEB_TLS_UNVERIFIED', message: 'PUBLIC_WEB_TLS_UNVERIFIED' }),
    });
    expect(request.writes).toEqual([]);
    expect(request.ends).toBe(0);
  });
});
