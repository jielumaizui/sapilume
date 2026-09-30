import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { isIP, connect as netConnect, type Socket } from 'node:net';
import { type TLSSocket, connect as tlsConnect } from 'node:tls';
import { promisify } from 'node:util';
import { type AuthorizedPublicUrl, ipv6Number, PublicWebPolicyError } from './public-web-transport.js';

const run = promisify(execFile);

type ProxyRoute = { readonly kind: 'HTTP_CONNECT' | 'SOCKS5'; readonly proxy: URL };
export type PublicWebRoute = { readonly kind: 'DIRECT' } | ProxyRoute;

function proxyUrl(value: string, defaultScheme = 'http:'): ProxyRoute {
  let url: URL;
  try {
    url = new URL(value.includes('://') ? value : `${defaultScheme}//${value}`);
  } catch {
    throw new PublicWebPolicyError('PUBLIC_WEB_PROXY_CONFIG_INVALID');
  }
  if (url.username || url.password || url.search || url.hash || (url.pathname !== '/' && url.pathname !== '') || !url.hostname) {
    throw new PublicWebPolicyError('PUBLIC_WEB_PROXY_CONFIG_INVALID');
  }
  const port = Number(url.port || (url.protocol === 'http:' ? 80 : url.protocol === 'https:' ? 443 : 0));
  if (!Number.isSafeInteger(port) || port < 1 || port > 65535) throw new PublicWebPolicyError('PUBLIC_WEB_PROXY_CONFIG_INVALID');
  if (url.protocol === 'http:' || url.protocol === 'https:') return { kind: 'HTTP_CONNECT', proxy: url };
  if (url.protocol === 'socks5:') return { kind: 'SOCKS5', proxy: url };
  throw new PublicWebPolicyError('PUBLIC_WEB_PROXY_UNSUPPORTED');
}

export function macProxyRoute(output: string): PublicWebRoute {
  const entries = new Map<string, string>();
  for (const line of output.split(/\r?\n/u)) {
    const match = /^\s*([A-Za-z]+)\s*:\s*(.*?)\s*$/u.exec(line);
    if (match) entries.set(match[1]!, match[2]!);
  }
  if (entries.get('ProxyAutoConfigEnable') === '1' || entries.get('ProxyAutoDiscoveryEnable') === '1') {
    throw new PublicWebPolicyError('PUBLIC_WEB_PROXY_AUTO_UNSUPPORTED');
  }
  if (entries.get('HTTPSEnable') === '1') {
    if (!entries.get('HTTPSProxy') || !entries.get('HTTPSPort')) throw new PublicWebPolicyError('PUBLIC_WEB_PROXY_CONFIG_INVALID');
    const host = entries.get('HTTPSProxy')!;
    return proxyUrl(`${isIP(host) === 6 ? `[${host}]` : host}:${entries.get('HTTPSPort')}`);
  }
  if (entries.get('SOCKSEnable') === '1') {
    if (!entries.get('SOCKSProxy') || !entries.get('SOCKSPort')) throw new PublicWebPolicyError('PUBLIC_WEB_PROXY_CONFIG_INVALID');
    const host = entries.get('SOCKSProxy')!;
    return proxyUrl(`${isIP(host) === 6 ? `[${host}]` : host}:${entries.get('SOCKSPort')}`, 'socks5:');
  }
  return { kind: 'DIRECT' };
}

export function windowsProxyRoute(output: string, targetOrigin: string): PublicWebRoute {
  let config: { ProxyEnable?: number; ProxyServer?: string; AutoConfigURL?: string; AutoDetect?: number; ResolvedProxy?: string };
  try {
    config = JSON.parse(output) as typeof config;
  } catch {
    throw new PublicWebPolicyError('PUBLIC_WEB_PROXY_CONFIG_INVALID');
  }
  if (config.AutoConfigURL) throw new PublicWebPolicyError('PUBLIC_WEB_PROXY_AUTO_UNSUPPORTED');
  if (config.AutoDetect === 1) {
    if (!config.ResolvedProxy) throw new PublicWebPolicyError('PUBLIC_WEB_PROXY_CONFIG_UNAVAILABLE');
    return config.ResolvedProxy === targetOrigin ? { kind: 'DIRECT' } : proxyUrl(config.ResolvedProxy);
  }
  if (config.ProxyEnable !== 1) return { kind: 'DIRECT' };
  const value = config.ProxyServer?.trim();
  if (!value) throw new PublicWebPolicyError('PUBLIC_WEB_PROXY_CONFIG_INVALID');
  if (!value.includes('=')) return proxyUrl(value);
  const entries = new Map(value.split(';').map((entry) => entry.trim().split('=', 2) as [string, string]));
  if (entries.has('https')) return proxyUrl(entries.get('https')!);
  if (entries.has('socks')) return proxyUrl(entries.get('socks')!, 'socks5:');
  throw new PublicWebPolicyError('PUBLIC_WEB_PROXY_CONFIG_INVALID');
}

function environmentProxyRoute(env: NodeJS.ProcessEnv): PublicWebRoute {
  const values = [env.HTTPS_PROXY, env.https_proxy, env.ALL_PROXY, env.all_proxy].filter((value): value is string => value !== undefined && value !== '');
  if (values.length === 0) return { kind: 'DIRECT' };
  const routes = values.map((value) => proxyUrl(value));
  if (routes.some((route) => route.kind !== routes[0]!.kind || route.proxy.href !== routes[0]!.proxy.href)) {
    throw new PublicWebPolicyError('PUBLIC_WEB_PROXY_CONFIG_CONFLICT');
  }
  return routes[0]!;
}

export async function systemPublicWebRoute(target: URL, env: NodeJS.ProcessEnv = process.env, platform = process.platform): Promise<PublicWebRoute> {
  const environment = environmentProxyRoute(env);
  let system: PublicWebRoute = { kind: 'DIRECT' };
  try {
    if (platform === 'darwin') {
      system = macProxyRoute((await run('scutil', ['--proxy'], { timeout: 2_000, maxBuffer: 32 * 1024 })).stdout);
    } else if (platform === 'win32') {
      const targetOrigin = `${target.origin}/`;
      const command =
        "$p=Get-ItemProperty -Path 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'; " +
        '$u=[Uri]$args[0]; $resolved=[System.Net.WebRequest]::GetSystemWebProxy().GetProxy($u); ' +
        '@{ProxyEnable=[int]$p.ProxyEnable;ProxyServer=[string]$p.ProxyServer;AutoConfigURL=[string]$p.AutoConfigURL;' +
        'AutoDetect=[int]$p.AutoDetect;ResolvedProxy=$resolved.AbsoluteUri} | ConvertTo-Json -Compress';
      system = windowsProxyRoute(
        (await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command, targetOrigin], { timeout: 5_000, maxBuffer: 32 * 1024 })).stdout,
        targetOrigin,
      );
    }
  } catch (error) {
    if (error instanceof PublicWebPolicyError) throw error;
    throw new PublicWebPolicyError('PUBLIC_WEB_PROXY_CONFIG_UNAVAILABLE');
  }
  if (system.kind !== 'DIRECT' && environment.kind !== 'DIRECT' && (system.kind !== environment.kind || system.proxy.href !== environment.proxy.href)) {
    throw new PublicWebPolicyError('PUBLIC_WEB_PROXY_CONFIG_CONFLICT');
  }
  return system.kind === 'DIRECT' ? environment : system;
}

async function readExactly(socket: Socket, length: number, signal: AbortSignal): Promise<Buffer> {
  let result = Buffer.alloc(0);
  while (result.length < length) {
    const chunk = socket.read(length - result.length) as Buffer | null;
    if (chunk !== null) {
      result = Buffer.concat([result, chunk]);
      continue;
    }
    await once(socket, 'readable', { signal });
  }
  return result;
}

async function connectProxy(route: ProxyRoute, signal: AbortSignal): Promise<Socket> {
  const host = route.proxy.hostname.replace(/^\[(.*)\]$/u, '$1');
  const port = Number(route.proxy.port || (route.proxy.protocol === 'https:' ? 443 : 80));
  const socket = route.proxy.protocol === 'https:' ? tlsConnect({ host, port, servername: host, rejectUnauthorized: true }) : netConnect({ host, port });
  const event = route.proxy.protocol === 'https:' ? 'secureConnect' : 'connect';
  try {
    await once(socket, event, { signal });
    if (route.proxy.protocol === 'https:' && (socket as TLSSocket).authorized !== true) {
      throw new PublicWebPolicyError('PUBLIC_WEB_PROXY_TLS_UNVERIFIED');
    }
    return socket;
  } catch (error) {
    socket.destroy();
    if (error instanceof PublicWebPolicyError || signal.aborted) throw error;
    throw new PublicWebPolicyError('PUBLIC_WEB_PROXY_UNAVAILABLE');
  }
}

async function httpConnect(socket: Socket, target: AuthorizedPublicUrl, signal: AbortSignal): Promise<void> {
  const destination = target.family === 6 ? `[${target.address}]:${target.url.port || '443'}` : `${target.address}:${target.url.port || '443'}`;
  socket.write(`CONNECT ${destination} HTTP/1.1\r\nHost: ${destination}\r\n\r\n`);
  const header: number[] = [];
  while (header.at(-4) !== 13 || header.at(-3) !== 10 || header.at(-2) !== 13 || header.at(-1) !== 10) {
    if (header.length >= 8_192) throw new PublicWebPolicyError('PUBLIC_WEB_PROXY_RESPONSE_INVALID');
    header.push((await readExactly(socket, 1, signal))[0]!);
  }
  if (!/^HTTP\/1\.[01] 200(?:\s|\r)/u.test(Buffer.from(header).toString('latin1').split('\r\n', 1)[0]!)) {
    throw new PublicWebPolicyError('PUBLIC_WEB_PROXY_CONNECT_REJECTED');
  }
}

async function socksConnect(socket: Socket, target: AuthorizedPublicUrl, signal: AbortSignal): Promise<void> {
  socket.write(Buffer.from([5, 1, 0]));
  const greeting = await readExactly(socket, 2, signal);
  if (greeting[0] !== 5 || greeting[1] !== 0) throw new PublicWebPolicyError('PUBLIC_WEB_PROXY_AUTH_UNSUPPORTED');
  const address = target.family === 4 ? Buffer.from(target.address.split('.').map(Number)) : Buffer.alloc(16);
  if (target.family === 6) {
    const number = ipv6Number(target.address);
    if (number === null) throw new PublicWebPolicyError('PUBLIC_WEB_PROXY_CONFIG_INVALID');
    for (let index = 0; index < 16; index += 1) address[index] = Number((number >> BigInt((15 - index) * 8)) & 255n);
  }
  if (address.length !== (target.family === 4 ? 4 : 16)) throw new PublicWebPolicyError('PUBLIC_WEB_PROXY_CONFIG_INVALID');
  const port = Number(target.url.port || 443);
  socket.write(Buffer.concat([Buffer.from([5, 1, 0, target.family === 4 ? 1 : 4]), address, Buffer.from([port >> 8, port & 255])]));
  const reply = await readExactly(socket, 4, signal);
  if (reply[0] !== 5 || reply[1] !== 0 || reply[2] !== 0) throw new PublicWebPolicyError('PUBLIC_WEB_PROXY_CONNECT_REJECTED');
  const size = reply[3] === 1 ? 4 : reply[3] === 4 ? 16 : reply[3] === 3 ? (await readExactly(socket, 1, signal))[0]! : 0;
  if (size === 0) throw new PublicWebPolicyError('PUBLIC_WEB_PROXY_RESPONSE_INVALID');
  await readExactly(socket, size + 2, signal);
}

export async function openPublicWebProxyTunnel(route: ProxyRoute, target: AuthorizedPublicUrl, signal: AbortSignal): Promise<TLSSocket> {
  const socket = await connectProxy(route, signal);
  let tunneled = false;
  try {
    if (route.kind === 'HTTP_CONNECT') await httpConnect(socket, target, signal);
    else await socksConnect(socket, target, signal);
    tunneled = true;
    const tls = tlsConnect({ socket, servername: target.url.hostname, rejectUnauthorized: true });
    await once(tls, 'secureConnect', { signal });
    if (!tls.authorized) throw new PublicWebPolicyError('PUBLIC_WEB_TLS_UNVERIFIED');
    return tls;
  } catch (error) {
    socket.destroy();
    if (error instanceof PublicWebPolicyError || signal.aborted) throw error;
    throw new PublicWebPolicyError(tunneled ? 'PUBLIC_WEB_TLS_UNVERIFIED' : 'PUBLIC_WEB_PROXY_UNAVAILABLE');
  }
}
