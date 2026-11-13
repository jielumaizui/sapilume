import { readFileSync } from 'node:fs';
import { createServer as createHttpsServer, type Server as HttpsServer } from 'node:https';
import { createConnection, createServer as createTcpServer, type Socket, type Server as TcpServer } from 'node:net';
import { join } from 'node:path';
import { getCACertificates, setDefaultCACertificates } from 'node:tls';
import { afterEach, describe, expect, it } from 'vitest';
import { macProxyRoute, type PublicWebRoute, systemPublicWebRoute, windowsProxyRoute } from './public-web-proxy.js';
import { NodePublicWebTransport } from './public-web-transport.js';

const testCertificate = readFileSync(join(import.meta.dirname, '../../../test-fixtures/loopback-https/cert.pem'), 'utf8');
const cloudflareCertificate = readFileSync(join(import.meta.dirname, '../../../test-fixtures/loopback-https/cloudflare-cert.pem'), 'utf8');
const testKey = readFileSync(join(import.meta.dirname, '../../../test-fixtures/loopback-https/key.pem'), 'utf8');
const originalCas = getCACertificates('default');
const connections = new WeakMap<TcpServer | HttpsServer, Set<Socket>>();

afterEach(() => setDefaultCACertificates(originalCas));

function portOf(server: TcpServer | HttpsServer): number {
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('TEST_SERVER_NOT_LISTENING');
  return address.port;
}

async function listen<T extends TcpServer | HttpsServer>(server: T): Promise<T> {
  const sockets = new Set<Socket>();
  connections.set(server, sockets);
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return server;
}

async function close(server: TcpServer | HttpsServer): Promise<void> {
  for (const socket of connections.get(server) ?? []) socket.destroy();
  await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
}

function transport(route: PublicWebRoute): NodePublicWebTransport {
  return new NodePublicWebTransport(
    async () => [{ address: '93.184.216.34', family: 4 }],
    async () => route,
  );
}

function input(host = 'localhost') {
  return {
    url: `https://${host}/page`,
    method: 'POST' as const,
    headers: { 'content-type': 'text/plain' },
    body: Buffer.from('synthetic public request'),
    maximumResponseBytes: 1024,
    timeoutMs: 2_000,
    policy: { allowedPorts: [443], hostAllowlist: [host] },
  };
}

describe('system public Web proxy selection', () => {
  it('uses direct routing without a proxy and rejects conflicting or credentialed environment routes', async () => {
    const target = new URL('https://example.com/');
    await expect(systemPublicWebRoute(target, {}, 'linux')).resolves.toEqual({ kind: 'DIRECT' });
    await expect(systemPublicWebRoute(target, { HTTPS_PROXY: 'http://127.0.0.1:8080' }, 'linux')).resolves.toEqual({
      kind: 'HTTP_CONNECT',
      proxy: new URL('http://127.0.0.1:8080'),
    });
    await expect(systemPublicWebRoute(target, { HTTPS_PROXY: 'http://127.0.0.1:8080', https_proxy: 'http://127.0.0.1:8081' }, 'linux')).rejects.toThrow(
      'PUBLIC_WEB_PROXY_CONFIG_CONFLICT',
    );
    await expect(systemPublicWebRoute(target, { HTTPS_PROXY: 'http://user:password@127.0.0.1:8080' }, 'linux')).rejects.toThrow(
      'PUBLIC_WEB_PROXY_CONFIG_INVALID',
    );
  });

  it('keeps direct mode for a user without a proxy and chooses macOS HTTPS before SOCKS', () => {
    expect(macProxyRoute('<dictionary> { HTTPSEnable : 0 SOCKSEnable : 0 }')).toEqual({ kind: 'DIRECT' });
    expect(
      macProxyRoute('  HTTPSEnable : 1\n  HTTPSProxy : 127.0.0.1\n  HTTPSPort : 17891\n  SOCKSEnable : 1\n  SOCKSProxy : 127.0.0.1\n  SOCKSPort : 17891'),
    ).toEqual({
      kind: 'HTTP_CONNECT',
      proxy: new URL('http://127.0.0.1:17891'),
    });
    expect(macProxyRoute('  SOCKSEnable : 1\n  SOCKSProxy : 127.0.0.1\n  SOCKSPort : 1080')).toEqual({
      kind: 'SOCKS5',
      proxy: new URL('socks5://127.0.0.1:1080'),
    });
    expect(macProxyRoute('  HTTPSEnable : 1\n  HTTPSProxy : ::1\n  HTTPSPort : 17891')).toEqual({
      kind: 'HTTP_CONNECT',
      proxy: new URL('http://[::1]:17891'),
    });
  });

  it('rejects ambiguous auto proxy and invalid manual configuration', () => {
    expect(() => macProxyRoute('  ProxyAutoConfigEnable : 1\n  HTTPSEnable : 1\n  HTTPSProxy : 127.0.0.1\n  HTTPSPort : 8080')).toThrow(
      'PUBLIC_WEB_PROXY_AUTO_UNSUPPORTED',
    );
    expect(() => macProxyRoute('  HTTPSEnable : 1\n  HTTPSProxy : 127.0.0.1')).toThrow('PUBLIC_WEB_PROXY_CONFIG_INVALID');
    expect(windowsProxyRoute('{"ProxyEnable":1,"ProxyServer":"https=127.0.0.1:8080;socks=127.0.0.1:1080"}', 'https://example.com/')).toEqual({
      kind: 'HTTP_CONNECT',
      proxy: new URL('http://127.0.0.1:8080'),
    });
    expect(windowsProxyRoute('{"ProxyEnable":0,"AutoDetect":1,"ResolvedProxy":"https://example.com/"}', 'https://example.com/')).toEqual({
      kind: 'DIRECT',
    });
    expect(windowsProxyRoute('{"ProxyEnable":0,"AutoDetect":1,"ResolvedProxy":"http://127.0.0.1:8080/"}', 'https://example.com/')).toEqual({
      kind: 'HTTP_CONNECT',
      proxy: new URL('http://127.0.0.1:8080/'),
    });
    expect(() => windowsProxyRoute('{"ProxyEnable":1,"AutoConfigURL":"http://pac.local/p.pac"}', 'https://example.com/')).toThrow(
      'PUBLIC_WEB_PROXY_AUTO_UNSUPPORTED',
    );
  });
});

describe('pinned public Web proxy tunnel', () => {
  it('resolves fake-IP DNS through the selected proxy, pins the public answer, and rejects unsafe answers', async () => {
    setDefaultCACertificates([...originalCas, testCertificate, cloudflareCertificate]);
    const queries: string[] = [];
    let answer = '93.184.216.34';
    let malformed = false;
    const dns = await listen(
      createHttpsServer({ key: testKey, cert: cloudflareCertificate }, (request, response) => {
        const url = new URL(request.url ?? '/', 'https://cloudflare-dns.com');
        queries.push(url.searchParams.get('type') ?? '');
        const type = url.searchParams.get('type') === 'AAAA' ? 28 : 1;
        response.writeHead(200, { 'content-type': 'application/dns-json' }).end(
          JSON.stringify({
            Status: 0,
            Question: [{ name: malformed ? 'other.example.' : 'localhost.', type }],
            Answer: type === 1 ? [{ name: 'localhost.', type, data: answer }] : [],
          }),
        );
      }),
    );
    let targetRequests = 0;
    const target = await listen(
      createHttpsServer({ key: testKey, cert: testCertificate }, async (request, response) => {
        targetRequests += 1;
        for await (const _chunk of request) {
          // Consume the synthetic request body.
        }
        response.writeHead(200).end('public result');
      }),
    );
    const connections: string[] = [];
    const proxy = await listen(
      createTcpServer((client) => {
        client.once('data', (header) => {
          const destination = /^CONNECT (\S+) HTTP\/1\.1/u.exec(header.toString('latin1'))?.[1];
          if (destination === undefined) return client.destroy();
          connections.push(destination);
          const port = destination === '1.1.1.1:443' ? portOf(dns) : destination === '93.184.216.34:443' ? portOf(target) : null;
          if (port === null) return client.destroy();
          const upstream = createConnection(port, '127.0.0.1', () => {
            client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
            client.pipe(upstream).pipe(client);
          });
          upstream.on('error', () => client.destroy());
        });
      }),
    );
    try {
      const route = { kind: 'HTTP_CONNECT' as const, proxy: new URL(`http://127.0.0.1:${portOf(proxy)}`) };
      const fakeTransport = new NodePublicWebTransport(
        async () => [{ address: '198.18.0.48', family: 4 }],
        async () => route,
      );
      await expect(fakeTransport.request(input())).resolves.toMatchObject({
        outcome: 'RESPONSE',
        response: { statusCode: 200, body: Buffer.from('public result') },
      });
      expect([...queries].sort()).toEqual(['A', 'AAAA']);
      expect(connections).toEqual(['1.1.1.1:443', '1.1.1.1:443', '93.184.216.34:443']);
      expect(targetRequests).toBe(1);

      await expect(
        new NodePublicWebTransport(
          async () => [{ address: '198.18.0.48', family: 4 }],
          async () => ({ kind: 'DIRECT' }),
        ).request(input()),
      ).resolves.toEqual({
        outcome: 'FAILED',
        sendFact: 'NOT_SENT',
        error: expect.objectContaining({ code: 'PUBLIC_WEB_DNS_REJECTED', message: 'PUBLIC_WEB_DNS_REJECTED' }),
      });
      await expect(
        new NodePublicWebTransport(
          async () => [
            { address: '198.18.0.48', family: 4 },
            { address: '127.0.0.1', family: 4 },
          ],
          async () => route,
        ).request(input()),
      ).resolves.toEqual({
        outcome: 'FAILED',
        sendFact: 'NOT_SENT',
        error: expect.objectContaining({ code: 'PUBLIC_WEB_DNS_REJECTED', message: 'PUBLIC_WEB_DNS_REJECTED' }),
      });
      expect(queries).toHaveLength(2);

      answer = '127.0.0.1';
      await expect(fakeTransport.request(input())).resolves.toEqual({
        outcome: 'FAILED',
        sendFact: 'NOT_SENT',
        error: expect.objectContaining({ code: 'PUBLIC_WEB_DNS_REJECTED', message: 'PUBLIC_WEB_DNS_REJECTED' }),
      });
      expect(targetRequests).toBe(1);
      malformed = true;
      await expect(fakeTransport.request(input())).resolves.toEqual({
        outcome: 'FAILED',
        sendFact: 'NOT_SENT',
        error: expect.objectContaining({ code: 'PUBLIC_WEB_DOH_REJECTED', message: 'PUBLIC_WEB_DOH_REJECTED' }),
      });
      expect(targetRequests).toBe(1);
    } finally {
      await close(proxy);
      await close(target);
      await close(dns);
    }
  });

  it('CONNECTs to the authorized IP and verifies the original TLS hostname before sending a body', async () => {
    setDefaultCACertificates([...originalCas, testCertificate]);
    let requestBody = '';
    const target = await listen(
      createHttpsServer({ key: testKey, cert: testCertificate }, async (request, response) => {
        for await (const chunk of request) requestBody += chunk.toString();
        response.writeHead(200, { 'content-type': 'text/plain' }).end('synthetic result');
      }),
    );
    let connectLine = '';
    const proxy = await listen(
      createTcpServer((client) => {
        client.once('data', (header) => {
          connectLine = header.toString('latin1').split('\r\n', 1)[0]!;
          const upstream = createConnection(portOf(target), '127.0.0.1', () => {
            client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
            client.pipe(upstream).pipe(client);
          });
          upstream.on('error', () => client.destroy());
        });
      }),
    );
    try {
      const response = await transport({ kind: 'HTTP_CONNECT', proxy: new URL(`http://127.0.0.1:${portOf(proxy)}`) }).request(input());
      expect(connectLine).toBe('CONNECT 93.184.216.34:443 HTTP/1.1');
      expect(requestBody).toBe('synthetic public request');
      expect(response.outcome).toBe('RESPONSE');
      if (response.outcome !== 'RESPONSE') throw response.error;
      expect(response.response.body.toString()).toBe('synthetic result');
      expect(response.response.peerAddress).toBe('127.0.0.1');
    } finally {
      await close(proxy);
      await close(target);
    }
  });

  it('uses SOCKS5 without sending the hostname or request body to the proxy handshake', async () => {
    setDefaultCACertificates([...originalCas, testCertificate]);
    const target = await listen(
      createHttpsServer({ key: testKey, cert: testCertificate }, async (request, response) => {
        for await (const _chunk of request) {
          // Consume the synthetic request so the response completes.
        }
        response.writeHead(200).end('socks result');
      }),
    );
    let destination = '';
    const proxy = await listen(
      createTcpServer((client) => {
        let greetingDone = false;
        client.on('data', (bytes) => {
          if (typeof bytes === 'string') throw new Error('proxy fixture requires binary socket data');
          if (!greetingDone) {
            expect(bytes).toEqual(Buffer.from([5, 1, 0]));
            greetingDone = true;
            client.write(Buffer.from([5, 0]));
            return;
          }
          client.removeAllListeners('data');
          expect(bytes.subarray(0, 4)).toEqual(Buffer.from([5, 1, 0, 1]));
          destination = `${[...bytes.subarray(4, 8)].join('.')}:${bytes.readUInt16BE(8)}`;
          const upstream = createConnection(portOf(target), '127.0.0.1', () => {
            client.write(Buffer.from([5, 0, 0, 1, 127, 0, 0, 1, 0, 0]));
            client.pipe(upstream).pipe(client);
          });
          upstream.on('error', () => client.destroy());
        });
      }),
    );
    try {
      const response = await transport({ kind: 'SOCKS5', proxy: new URL(`socks5://127.0.0.1:${portOf(proxy)}`) }).request(input());
      expect(destination).toBe('93.184.216.34:443');
      expect(response.outcome).toBe('RESPONSE');
      if (response.outcome !== 'RESPONSE') throw response.error;
      expect(response.response.body.toString()).toBe('socks result');
    } finally {
      await close(proxy);
      await close(target);
    }
  });

  it('fails closed when the selected proxy cannot connect', async () => {
    const reserved = await listen(createTcpServer());
    const closedPort = portOf(reserved);
    await close(reserved);
    await expect(transport({ kind: 'HTTP_CONNECT', proxy: new URL(`http://127.0.0.1:${closedPort}`) }).request(input())).resolves.toEqual({
      outcome: 'FAILED',
      sendFact: 'NOT_SENT',
      error: expect.any(Error),
    });
  });

  it('rejects a private or mixed target DNS answer before contacting the proxy', async () => {
    let connectionsSeen = 0;
    const proxy = await listen(
      createTcpServer(() => {
        connectionsSeen += 1;
      }),
    );
    try {
      const route = { kind: 'HTTP_CONNECT' as const, proxy: new URL(`http://127.0.0.1:${portOf(proxy)}`) };
      for (const addresses of [
        [{ address: '169.254.169.254', family: 4 as const }],
        [
          { address: '93.184.216.34', family: 4 as const },
          { address: '127.0.0.1', family: 4 as const },
        ],
      ]) {
        const guarded = new NodePublicWebTransport(
          async () => addresses,
          async () => route,
        );
        await expect(guarded.request(input())).resolves.toEqual({
          outcome: 'FAILED',
          sendFact: 'NOT_SENT',
          error: expect.objectContaining({ code: 'PUBLIC_WEB_DNS_REJECTED', message: 'PUBLIC_WEB_DNS_REJECTED' }),
        });
      }
      expect(connectionsSeen).toBe(0);
    } finally {
      await close(proxy);
    }
  });

  it('times out a stalled CONNECT response without sending the request body or opening a direct socket', async () => {
    let bytesSeen = '';
    const proxy = await listen(
      createTcpServer((client) =>
        client.on('data', (bytes) => {
          bytesSeen += bytes.toString('latin1');
        }),
      ),
    );
    try {
      await expect(
        transport({ kind: 'HTTP_CONNECT', proxy: new URL(`http://127.0.0.1:${portOf(proxy)}`) }).request({
          ...input(),
          timeoutMs: 60,
        }),
      ).resolves.toEqual({
        outcome: 'FAILED',
        sendFact: 'NOT_SENT',
        error: expect.objectContaining({ code: 'PUBLIC_WEB_TIMEOUT', message: 'PUBLIC_WEB_TIMEOUT' }),
      });
      expect(bytesSeen).toContain('CONNECT 93.184.216.34:443');
      expect(bytesSeen).not.toContain('synthetic public request');
    } finally {
      await close(proxy);
    }
  });

  it('does not send the request body when the target certificate names a different host', async () => {
    setDefaultCACertificates([...originalCas, testCertificate]);
    let requests = 0;
    const target = await listen(
      createHttpsServer({ key: testKey, cert: testCertificate }, (_request, response) => {
        requests += 1;
        response.end('unexpected');
      }),
    );
    const proxy = await listen(
      createTcpServer((client) => {
        client.once('data', () => {
          const upstream = createConnection(portOf(target), '127.0.0.1', () => {
            client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
            client.pipe(upstream).pipe(client);
          });
          upstream.on('error', () => client.destroy());
        });
      }),
    );
    try {
      await expect(transport({ kind: 'HTTP_CONNECT', proxy: new URL(`http://127.0.0.1:${portOf(proxy)}`) }).request(input('example.com'))).resolves.toEqual({
        outcome: 'FAILED',
        sendFact: 'NOT_SENT',
        error: expect.any(Error),
      });
      expect(requests).toBe(0);
    } finally {
      await close(proxy);
      await close(target);
    }
  });
});
