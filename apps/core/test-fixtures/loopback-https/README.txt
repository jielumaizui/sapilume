Test-only self-signed certificate for loopback HTTPS fixtures (CN=localhost,
SAN localhost/127.0.0.1/::1, valid 2026-08-14—2036-08-11). It exists so the
P2-02A remote-only model contract can be exercised over real loopback TLS in
unit/integration/e2e tests without opening any http hole in production code.
Never used by production; never trusted outside test harnesses.
