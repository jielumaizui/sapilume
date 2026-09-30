import { isIP } from 'node:net';

export interface AuthorizedPublicUrl {
  readonly url: URL;
  readonly address: string;
  readonly family: 4 | 6;
}

export class PublicWebPolicyError extends Error {
  constructor(readonly code: string) {
    super(code);
    this.name = 'PublicWebPolicyError';
  }
}

export function ipv4Number(address: string): number | null {
  if (isIP(address) !== 4) return null;
  const parts = address.split('.').map(Number);
  return (((parts[0]! << 24) >>> 0) + (parts[1]! << 16) + (parts[2]! << 8) + parts[3]!) >>> 0;
}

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
