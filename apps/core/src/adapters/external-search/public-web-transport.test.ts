import { EventEmitter } from 'node:events';
import type { ClientRequest, IncomingMessage } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import { NodePublicWebTransport } from './public-web-transport.js';

vi.mock('node:https', () => ({ request: vi.fn() }));
beforeEach(() => vi.clearAllMocks());

class FakeRequest extends EventEmitter {
  readonly writes: Buffer[] = [];
  ends = 0;

  setTimeout(): this {
    return this;
  }
  write(body: Buffer): boolean {
    this.writes.push(Buffer.from(body));
    return true;
  }
  end(): this {
    this.ends += 1;
    return this;
  }
  destroy(error?: Error): this {
    if (error !== undefined) this.emit('error', error);
    return this;
  }
}

function fixture() {
  const request = new FakeRequest();
  let respond: ((response: IncomingMessage) => void) | null = null;
  const mock = httpsRequest as unknown as Mock;
  mock.mockImplementation((_url: URL, _options: unknown, handler: (response: IncomingMessage) => void) => {
    respond = handler;
    return request as unknown as ClientRequest;
  });
  const transport = new NodePublicWebTransport(async () => [{ address: '93.184.216.34', family: 4 }]);
  const response = (peerAddress: string) => {
    const incoming = Object.assign(new EventEmitter(), {
      statusCode: 200,
      headers: {},
      socket: { remoteAddress: peerAddress },
      destroy: () => undefined,
    }) as unknown as IncomingMessage;
    if (respond === null) throw new Error('REQUEST_NOT_STARTED');
    respond(incoming);
    incoming.emit('end');
  };
  const send = transport.request({
    url: 'https://example.com/search',
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: Buffer.from('synthetic query'),
    maximumResponseBytes: 1024,
    timeoutMs: 1000,
    policy: { allowedPorts: [443], hostAllowlist: ['example.com'] },
  });
  return { request, mock, response, send };
}

describe('public HTTPS transport pinned peer', () => {
  it('expires a DNS lookup that never resolves before any socket or request is created', async () => {
    const transport = new NodePublicWebTransport(async () => await new Promise<never>(() => undefined));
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
    ).rejects.toThrow('PUBLIC_WEB_TIMEOUT');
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
    await expect(send).rejects.toThrow('PUBLIC_WEB_TIMEOUT');
  }, 2_000);

  it('never writes a request body before the socket peer matches the resolved address', async () => {
    const { request, mock, send } = fixture();
    await vi.waitFor(() => expect(mock).toHaveBeenCalledOnce());
    const socket = Object.assign(new EventEmitter(), { connecting: true, remoteAddress: '127.0.0.1', authorized: false });
    request.emit('socket', socket);
    expect(request.writes).toEqual([]);
    expect(request.ends).toBe(0);
    socket.emit('connect');
    await expect(send).rejects.toThrow('PUBLIC_WEB_PEER_MISMATCH');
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
    await expect(send).resolves.toMatchObject({ statusCode: 200, peerAddress: '93.184.216.34' });
  });

  it('rejects an unverified TLS session even when the TCP peer matches', async () => {
    const { request, mock, send } = fixture();
    await vi.waitFor(() => expect(mock).toHaveBeenCalledOnce());
    const socket = Object.assign(new EventEmitter(), { connecting: true, remoteAddress: '93.184.216.34', authorized: false });
    request.emit('socket', socket);
    socket.emit('connect');
    socket.emit('secureConnect');
    await expect(send).rejects.toThrow('PUBLIC_WEB_TLS_UNVERIFIED');
    expect(request.writes).toEqual([]);
    expect(request.ends).toBe(0);
  });
});
