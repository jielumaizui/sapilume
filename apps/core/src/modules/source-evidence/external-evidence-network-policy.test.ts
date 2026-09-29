import { describe, expect, it } from 'vitest';
import { authorizePublicHttpsUrl, isGlobalPublicUnicastAddress } from '../../adapters/external-search/public-web-transport.js';

describe('external evidence network policy', () => {
  it.each([
    '0.0.0.0',
    '10.0.0.1',
    '100.64.0.1',
    '127.0.0.1',
    '169.254.169.254',
    '172.16.0.1',
    '192.168.1.1',
    '192.0.2.1',
    '198.18.0.1',
    '198.51.100.1',
    '203.0.113.1',
    '224.0.0.1',
    '255.255.255.255',
    '::',
    '::1',
    '::ffff:127.0.0.1',
    '64:ff9b:1:7f00:0:100::',
    '100::1',
    '2001:db8::1',
    'fc00::1',
    'fe80::1',
    'fe81::1',
    'ff00::1',
  ])('rejects special-use address %s', (address) => {
    expect(isGlobalPublicUnicastAddress(address)).toBe(false);
  });

  it.each(['8.8.8.8', '1.1.1.1', '2606:4700:4700::1111'])('accepts global public unicast address %s', (address) => {
    expect(isGlobalPublicUnicastAddress(address)).toBe(true);
  });

  it('requires HTTPS, no credentials, and a permitted port', async () => {
    const resolve = async () => [{ address: '93.184.216.34', family: 4 as const }];
    await expect(authorizePublicHttpsUrl('http://example.com/', { allowedPorts: [443], hostAllowlist: [] }, resolve)).rejects.toThrow(
      'PUBLIC_WEB_URL_REJECTED',
    );
    await expect(authorizePublicHttpsUrl('https://user@example.com/', { allowedPorts: [443], hostAllowlist: [] }, resolve)).rejects.toThrow(
      'PUBLIC_WEB_URL_REJECTED',
    );
    await expect(authorizePublicHttpsUrl('https://example.com:444/', { allowedPorts: [443], hostAllowlist: [] }, resolve)).rejects.toThrow(
      'PUBLIC_WEB_URL_REJECTED',
    );
    for (const url of ['https://example.com:@127.0.0.1/path', 'https://[@127.0.0.1/path']) {
      await expect(authorizePublicHttpsUrl(url, { allowedPorts: [443], hostAllowlist: ['example.com'] }, resolve)).rejects.toThrow('PUBLIC_WEB_URL_REJECTED');
    }
  });

  it('rejects the whole destination when any resolved address is non-public', async () => {
    await expect(
      authorizePublicHttpsUrl('https://example.com/', { allowedPorts: [443], hostAllowlist: [] }, async () => [
        { address: '93.184.216.34', family: 4 },
        { address: '127.0.0.1', family: 4 },
      ]),
    ).rejects.toThrow('PUBLIC_WEB_DNS_REJECTED');
  });

  it('normalizes IDNA and enforces the exact host allowlist', async () => {
    const authorized = await authorizePublicHttpsUrl('https://EXAMPLE.com/path?q=1', { allowedPorts: [443], hostAllowlist: ['example.com'] }, async () => [
      { address: '93.184.216.34', family: 4 },
    ]);
    expect(authorized.url.href).toBe('https://example.com/path?q=1');
    expect(authorized.address).toBe('93.184.216.34');
    await expect(
      authorizePublicHttpsUrl('https://other.example/', { allowedPorts: [443], hostAllowlist: ['example.com'] }, async () => [
        { address: '93.184.216.34', family: 4 },
      ]),
    ).rejects.toThrow('PUBLIC_WEB_HOST_DENIED');
  });
});
