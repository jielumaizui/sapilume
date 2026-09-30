import { lookup as nodeLookup } from 'node:dns/promises';
import { request as httpsRequest } from 'node:https';
import { isIP } from 'node:net';
import type { Duplex } from 'node:stream';
import type { TLSSocket } from 'node:tls';
import { openPublicWebProxyTunnel, type PublicWebRoute, systemPublicWebRoute } from './public-web-proxy.js';

export interface PublicAddress {
  readonly address: string;
  readonly family: 4 | 6;
}

export type PublicAddressResolver = (hostname: string) => Promise<readonly PublicAddress[]>;

export interface PublicWebPolicy {
  readonly allowedPorts: readonly number[];
  readonly hostAllowlist: readonly string[];
}

export interface AuthorizedPublicUrl {
  readonly url: URL;
  readonly address: string;
  readonly family: 4 | 6;
}

export interface PublicWebTransportRequest {
  readonly url: string;
  readonly method: 'GET' | 'POST';
  readonly headers: Readonly<Record<string, string>>;
  readonly body: Buffer | null;
  readonly maximumResponseBytes: number;
  readonly timeoutMs: number;
  readonly policy: PublicWebPolicy;
  readonly signal?: AbortSignal;
}

export interface PublicWebTransportResponse {
  readonly statusCode: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: Buffer;
  readonly url: string;
  readonly peerAddress: string;
}

export interface PublicWebTransport {
  request(input: PublicWebTransportRequest): Promise<PublicWebTransportResponse>;
}

export class PublicWebPolicyError extends Error {
  constructor(readonly code: string) {
    super(code);
    this.name = 'PublicWebPolicyError';
  }
}

function ipv4Number(address: string): number | null {
  if (isIP(address) !== 4) return null;
  const parts = address.split('.').map(Number);
  return (((parts[0]! << 24) >>> 0) + (parts[1]! << 16) + (parts[2]! << 8) + parts[3]!) >>> 0;
}

function ipv4InCidr(value: number, network: string, prefix: number): boolean {
  const base = ipv4Number(network);
  if (base === null) return false;
  const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0;
  return (value & mask) === (base & mask);
}

const BLOCKED_IPV4: readonly [string, number][] = [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.88.99.0', 24],
  ['192.168.0.0', 16],
  ['192.175.48.0', 24],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
];

export function ipv6Number(address: string): bigint | null {
  if (isIP(address) !== 6) return null;
  let normalized = address.toLowerCase();
  const zone = normalized.indexOf('%');
  if (zone >= 0) return null;
  const ipv4Tail = /(?:^|:)(\d+\.\d+\.\d+\.\d+)$/u.exec(normalized)?.[1];
  if (ipv4Tail !== undefined) {
    const ipv4 = ipv4Number(ipv4Tail);
    if (ipv4 === null) return null;
    normalized = normalized.slice(0, -ipv4Tail.length) + `${((ipv4 >>> 16) & 0xffff).toString(16)}:${(ipv4 & 0xffff).toString(16)}`;
  }
  const halves = normalized.split('::');
  if (halves.length > 2) return null;
  const left = halves[0] === '' ? [] : halves[0]!.split(':');
  const right = halves.length === 1 || halves[1] === '' ? [] : halves[1]!.split(':');
  const missing = 8 - left.length - right.length;
  if ((halves.length === 1 && missing !== 0) || (halves.length === 2 && missing < 1)) return null;
  const groups = [...left, ...Array.from({ length: missing }, () => '0'), ...right];
  if (groups.length !== 8 || groups.some((group) => !/^[0-9a-f]{1,4}$/u.test(group))) return null;
  return groups.reduce((value, group) => (value << 16n) | BigInt(Number.parseInt(group, 16)), 0n);
}

function ipv6InCidr(value: bigint, network: string, prefix: number): boolean {
  const base = ipv6Number(network);
  if (base === null) return false;
  const shift = BigInt(128 - prefix);
  return value >> shift === base >> shift;
}

const BLOCKED_IPV6: readonly [string, number][] = [
  ['::', 128],
  ['::1', 128],
  ['::ffff:0:0', 96],
  ['64:ff9b:1::', 48],
  ['100::', 64],
  ['2001::', 23],
  ['2001:db8::', 32],
  ['2002::', 16],
  ['3fff::', 20],
  ['5f00::', 16],
  ['fc00::', 7],
  ['fe80::', 10],
  ['ff00::', 8],
];

/** Conservative RFC 6890 predicate: ambiguity is rejected, never routed. */
export function isGlobalPublicUnicastAddress(address: string): boolean {
  const ipv4 = ipv4Number(address);
  if (ipv4 !== null) return !BLOCKED_IPV4.some(([network, prefix]) => ipv4InCidr(ipv4, network, prefix));
  const ipv6 = ipv6Number(address);
  if (ipv6 === null || !ipv6InCidr(ipv6, '2000::', 3)) return false;
  return !BLOCKED_IPV6.some(([network, prefix]) => ipv6InCidr(ipv6, network, prefix));
}

function canonicalHost(value: string): string {
  const normalized = new URL(`https://${value}`).hostname.toLowerCase();
  return normalized.startsWith('[') && normalized.endsWith(']') ? normalized.slice(1, -1) : normalized;
}

function parsePublicHttpsUrl(value: string, policy: PublicWebPolicy): URL {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new PublicWebPolicyError('PUBLIC_WEB_URL_REJECTED');
  }
  const hostname = canonicalHost(url.hostname);
  const effectivePort = url.port === '' ? 443 : Number(url.port);
  if (
    url.protocol !== 'https:' ||
    url.username !== '' ||
    url.password !== '' ||
    url.hash !== '' ||
    hostname.includes('%') ||
    !Number.isSafeInteger(effectivePort) ||
    !policy.allowedPorts.includes(effectivePort)
  )
    throw new PublicWebPolicyError('PUBLIC_WEB_URL_REJECTED');
  const allowedHosts = policy.hostAllowlist.map(canonicalHost);
  if (allowedHosts.length > 0 && !allowedHosts.includes(hostname)) throw new PublicWebPolicyError('PUBLIC_WEB_HOST_DENIED');
  return url;
}

export async function authorizePublicHttpsUrl(
  value: string,
  policy: PublicWebPolicy,
  resolve: PublicAddressResolver = async (hostname) => {
    const rows = await nodeLookup(hostname, { all: true, verbatim: true });
    return rows.flatMap((row) => (row.family === 4 || row.family === 6 ? [{ address: row.address, family: row.family }] : []));
  },
): Promise<AuthorizedPublicUrl> {
  const url = parsePublicHttpsUrl(value, policy);
  const hostname = canonicalHost(url.hostname);
  const literalFamily = isIP(hostname);
  const addresses: readonly PublicAddress[] =
    literalFamily === 4 || literalFamily === 6 ? [{ address: hostname, family: literalFamily }] : await resolve(hostname);
  if (
    addresses.length === 0 ||
    addresses.some(
      (entry) => (entry.family !== 4 && entry.family !== 6) || isIP(entry.address) !== entry.family || !isGlobalPublicUnicastAddress(entry.address),
    )
  )
    throw new PublicWebPolicyError('PUBLIC_WEB_DNS_REJECTED');
  const selected = addresses[0]!;
  return { url, address: selected.address, family: selected.family };
}

function isFakeIp(address: PublicAddress): boolean {
  const value = ipv4Number(address.address);
  return address.family === 4 && value !== null && ipv4InCidr(value, '198.18.0.0', 15);
}

async function resolveThroughCloudflare(
  hostname: string,
  route: Exclude<PublicWebRoute, { kind: 'DIRECT' }>,
  timeoutMs: number,
  signal: AbortSignal,
): Promise<readonly PublicAddress[]> {
  const transport = new NodePublicWebTransport(
    async () => [{ address: '1.1.1.1', family: 4 }],
    async () => route,
  );
  const requests = [
    { type: 'A', family: 4 },
    { type: 'AAAA', family: 6 },
  ] as const;
  const answerSets = await Promise.all(
    requests.map(async ({ type, family }) => {
      const url = new URL('https://cloudflare-dns.com/dns-query');
      url.searchParams.set('name', hostname);
      url.searchParams.set('type', type);
      const response = await transport.request({
        url: url.href,
        method: 'GET',
        headers: { accept: 'application/dns-json' },
        body: null,
        maximumResponseBytes: 16 * 1024,
        timeoutMs,
        policy: { allowedPorts: [443], hostAllowlist: ['cloudflare-dns.com'] },
        signal,
      });
      if (response.statusCode !== 200 || !response.headers['content-type']?.toLowerCase().startsWith('application/dns-json')) {
        throw new PublicWebPolicyError('PUBLIC_WEB_DOH_REJECTED');
      }
      let result: unknown;
      try {
        result = JSON.parse(response.body.toString('utf8'));
      } catch {
        throw new PublicWebPolicyError('PUBLIC_WEB_DOH_REJECTED');
      }
      if (typeof result !== 'object' || result === null) throw new PublicWebPolicyError('PUBLIC_WEB_DOH_REJECTED');
      const data = result as { Status?: unknown; Question?: unknown; Answer?: unknown };
      const recordType = family === 4 ? 1 : 28;
      const question = Array.isArray(data.Question) ? (data.Question[0] as { name?: unknown; type?: unknown } | undefined) : undefined;
      if (
        data.Status !== 0 ||
        !Array.isArray(data.Question) ||
        data.Question.length !== 1 ||
        typeof question?.name !== 'string' ||
        question.name.replace(/\.$/u, '').toLowerCase() !== hostname ||
        question.type !== recordType ||
        (data.Answer !== undefined && !Array.isArray(data.Answer))
      )
        throw new PublicWebPolicyError('PUBLIC_WEB_DOH_REJECTED');
      const addresses: PublicAddress[] = [];
      for (const answer of (data.Answer ?? []) as unknown[]) {
        if (typeof answer !== 'object' || answer === null) throw new PublicWebPolicyError('PUBLIC_WEB_DOH_REJECTED');
        const record = answer as { type?: unknown; data?: unknown };
        if (record.type !== recordType) continue;
        if (typeof record.data !== 'string' || isIP(record.data) !== family) throw new PublicWebPolicyError('PUBLIC_WEB_DOH_REJECTED');
        addresses.push({ address: record.data, family });
      }
      return addresses;
    }),
  );
  const addresses = answerSets.flat();
  if (addresses.length === 0) throw new PublicWebPolicyError('PUBLIC_WEB_DOH_REJECTED');
  return addresses;
}

async function withAbort<T>(work: Promise<T>, signal: AbortSignal, abortError: () => Error): Promise<T> {
  if (signal.aborted) throw abortError();
  let onAbort: (() => void) | null = null;
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => reject(abortError());
    signal.addEventListener('abort', onAbort, { once: true });
  });
  try {
    return await Promise.race([work, aborted]);
  } finally {
    if (onAbort !== null) signal.removeEventListener('abort', onAbort);
  }
}

function comparableAddress(address: string): string {
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/iu.exec(address)?.[1];
  return mapped ?? address.toLowerCase();
}

/** One-hop TLS transport. Redirect authorization belongs to the fetch adapter. */
export class NodePublicWebTransport implements PublicWebTransport {
  constructor(
    private readonly resolve: PublicAddressResolver = async (hostname) => {
      const rows = await nodeLookup(hostname, { all: true, verbatim: true });
      return rows.flatMap((row) => (row.family === 4 || row.family === 6 ? [{ address: row.address, family: row.family }] : []));
    },
    private readonly route: (url: URL) => Promise<PublicWebRoute> = systemPublicWebRoute,
  ) {}

  async request(input: PublicWebTransportRequest): Promise<PublicWebTransportResponse> {
    if (!Number.isSafeInteger(input.maximumResponseBytes) || input.maximumResponseBytes < 1 || !Number.isSafeInteger(input.timeoutMs) || input.timeoutMs < 1)
      throw new PublicWebPolicyError('PUBLIC_WEB_LIMIT_INVALID');
    const deadline = AbortSignal.timeout(input.timeoutMs);
    const signal = input.signal === undefined ? deadline : AbortSignal.any([input.signal, deadline]);
    const abortError = () => new PublicWebPolicyError(deadline.aborted ? 'PUBLIC_WEB_TIMEOUT' : 'PUBLIC_WEB_ABORTED');
    if (signal.aborted) throw abortError();
    const url = parsePublicHttpsUrl(input.url, input.policy);
    const forbiddenHeaders = ['cookie', 'proxy-authorization', 'proxy-connection'];
    if (Object.keys(input.headers).some((name) => forbiddenHeaders.includes(name.toLowerCase()))) {
      throw new PublicWebPolicyError('PUBLIC_WEB_HEADER_REJECTED');
    }
    const route = await withAbort(this.route(url), signal, abortError);
    const authorized = await withAbort(
      authorizePublicHttpsUrl(input.url, input.policy, async (hostname) => {
        const addresses = await this.resolve(hostname);
        return route.kind !== 'DIRECT' && addresses.length > 0 && addresses.every(isFakeIp)
          ? await resolveThroughCloudflare(hostname, route, input.timeoutMs, signal)
          : addresses;
      }),
      signal,
      abortError,
    );
    if (signal.aborted) throw abortError();
    return await new Promise<PublicWebTransportResponse>((resolve, reject) => {
      let settled = false;
      const fail = (error: Error): void => {
        if (settled) return;
        settled = true;
        reject(signal.aborted ? abortError() : error);
      };
      let proxyPeer: string | null = null;
      const matchesPeer = (remoteAddress: string | undefined): remoteAddress is string => {
        const expected = route.kind === 'DIRECT' ? authorized.address : proxyPeer;
        return remoteAddress !== undefined && expected !== null && comparableAddress(remoteAddress) === comparableAddress(expected);
      };
      const request = httpsRequest(
        authorized.url,
        {
          method: input.method,
          headers: input.headers,
          agent: route.kind === 'DIRECT' ? false : undefined,
          createConnection:
            route.kind === 'DIRECT'
              ? undefined
              : (_options, callback) => {
                  void openPublicWebProxyTunnel(route, authorized, signal).then(
                    (socket) => {
                      proxyPeer = socket.remoteAddress ?? null;
                      callback(null, socket);
                    },
                    (error: Error) => callback(error, null as unknown as Duplex),
                  );
                  return undefined;
                },
          family: authorized.family,
          servername: authorized.url.hostname,
          lookup: (_hostname, _options, callback) => callback(null, authorized.address, authorized.family),
          rejectUnauthorized: true,
          signal,
        },
        (response) => {
          if (signal.aborted) {
            response.destroy();
            fail(abortError());
            return;
          }
          const remoteAddress = response.socket.remoteAddress;
          if (!matchesPeer(remoteAddress)) {
            response.destroy();
            fail(new PublicWebPolicyError('PUBLIC_WEB_PEER_MISMATCH'));
            return;
          }
          const contentLength = Number(response.headers['content-length']);
          if (Number.isFinite(contentLength) && contentLength > input.maximumResponseBytes) {
            response.destroy();
            fail(new PublicWebPolicyError('PUBLIC_WEB_RESPONSE_TOO_LARGE'));
            return;
          }
          const chunks: Buffer[] = [];
          let length = 0;
          response.on('data', (chunk: Buffer) => {
            length += chunk.length;
            if (length > input.maximumResponseBytes) {
              response.destroy();
              fail(new PublicWebPolicyError('PUBLIC_WEB_RESPONSE_TOO_LARGE'));
              return;
            }
            chunks.push(Buffer.from(chunk));
          });
          response.once('error', fail);
          response.once('end', () => {
            if (settled) return;
            if (signal.aborted) {
              fail(abortError());
              return;
            }
            settled = true;
            const headers: Record<string, string> = {};
            for (const [name, raw] of Object.entries(response.headers)) {
              if (raw !== undefined) headers[name.toLowerCase()] = Array.isArray(raw) ? raw.join(', ') : raw;
            }
            resolve({
              statusCode: response.statusCode ?? 0,
              headers,
              body: Buffer.concat(chunks, length),
              url: authorized.url.href,
              peerAddress: remoteAddress,
            });
          });
        },
      );
      request.once('socket', (socket) => {
        const verifyPeer = (): boolean => {
          const remoteAddress = socket.remoteAddress;
          if (!matchesPeer(remoteAddress)) {
            request.destroy(new PublicWebPolicyError('PUBLIC_WEB_PEER_MISMATCH'));
            return false;
          }
          return true;
        };
        const sendAfterTls = (): void => {
          if (signal.aborted) {
            request.destroy(abortError());
            return;
          }
          if (settled || !verifyPeer()) return;
          if ((socket as TLSSocket).authorized !== true) {
            request.destroy(new PublicWebPolicyError('PUBLIC_WEB_TLS_UNVERIFIED'));
            return;
          }
          if (input.body !== null) request.write(input.body);
          request.end();
        };
        if (socket.connecting) socket.once('connect', verifyPeer);
        else if (!verifyPeer()) return;
        if ((socket as TLSSocket).authorized === true) sendAfterTls();
        else socket.once('secureConnect', sendAfterTls);
      });
      request.setTimeout(input.timeoutMs, () => request.destroy(new PublicWebPolicyError('PUBLIC_WEB_TIMEOUT')));
      request.once('error', fail);
    });
  }
}
