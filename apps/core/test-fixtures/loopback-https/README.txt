Test-only self-signed HTTPS certificates; never use these certificates or the
shared fixture private key in production, or install them into the OS trust store.

cert.pem
  CN: localhost
  SAN: localhost, localhost.localdomain, 127.0.0.1, ::1
  Valid: 2026-08-14 12:32:54 UTC through 2036-08-11 12:32:54 UTC
  Used by loopback HTTPS model fixtures and local public-web proxy tests so the
  production HTTPS-only contract can be exercised without adding an HTTP bypass.

cloudflare-cert.pem
  CN / SAN: cloudflare-dns.com
  Valid: 2026-09-30 13:53:05 UTC through 2036-09-27 13:53:05 UTC
  Synthetic identity for the local DNS-over-HTTPS server in
  src/adapters/external-search/public-web-proxy.test.ts. It is not Cloudflare's
  production certificate and does not prove a live Cloudflare connection.

Both certificates use the committed test fixture key. The proxy test explicitly
adds certificates to its process-local TLS trust and restores the original trust
in afterEach. Other loopback fixtures pass the test CA through their harness.
Certificate changes must update the affected test consumers and this inventory.
