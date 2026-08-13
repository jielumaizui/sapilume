import dns from 'node:dns';

/**
 * macOS has no wildcard localhost DNS, while Chromium resolves *.localhost
 * natively. The performance harness drives the real Core over HTTP from Node
 * against the installation-scoped sapilume-*.localhost canonical origin, so
 * this shim answers those names with the loopback address inside the test
 * process only. Host/Origin headers are derived from the URL authority and
 * reach the Core's canonical-host guard byte-for-byte unchanged; only name
 * resolution is shimmed, mirroring the browser's built-in *.localhost rule.
 */
const originalLookup = dns.lookup.bind(dns);

type LookupCallback = (
  error: NodeJS.ErrnoException | null,
  address: string | dns.LookupAddress[],
  family?: number,
) => void;

const loopbackLookup = ((
  hostname: string,
  options: unknown,
  callback?: LookupCallback,
): void => {
  let opts: dns.LookupOptions = {};
  let cb = callback;
  if (typeof options === 'function') {
    cb = options as LookupCallback;
  } else if (typeof options === 'number') {
    opts = { family: options };
  } else if (typeof options === 'object' && options !== null) {
    opts = options as dns.LookupOptions;
  }
  if (!hostname.endsWith('.localhost') || cb === undefined) {
    if (cb === undefined) return originalLookup(hostname, opts as never) as never;
    return originalLookup(hostname, opts as never, cb as never) as never;
  }
  if (opts.family === 6) {
    if (opts.all === true) cb(null, [{ address: '::1', family: 6 }]);
    else cb(null, '::1', 6);
    return;
  }
  if (opts.all === true) cb(null, [{ address: '127.0.0.1', family: 4 }]);
  else cb(null, '127.0.0.1', 4);
}) as typeof dns.lookup;

dns.lookup = loopbackLookup;
