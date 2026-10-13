# 2026-10-13 dependency security remediation

Baseline: `ad0d5373`; branch: `codex/dependency-security-20261013`.
Input: desktop `Sapilume-45项依赖漏洞核查与修复建议-2026-10-13.md`.
Fixed denominator: 45 alert locations; duplicate advisories remain separate locations.
Status: IN_PROGRESS. No full-gate or native platform PASS claimed.

## Boundaries and deletion ledger

- Shared product/runtime: Fastify/multipart, MCP stdio, smol-toml. The complete TOML parser is consumed by the Windows Codex policy; POSIX section probing remains unchanged.
- Shared build/coverage: source-map-js through PostCSS and magicast.
- Windows test assets: independent Cline/OpenClaw frozen npm graphs; their upstream code is cross-platform. Existing Mac and Windows receipts retain their historical identities.
- Delete superseded vulnerable lock instances where parent constraints permit. Do not add overrides, wrappers, provider removal, retries or relaxed thresholds.
- Windows x64 native preflight and Agent cells require a Windows execution host. Mac unit tests of Windows policies are not Windows-native evidence.

## Frozen alert ledger

| Alert | Package | Status |
|---|---|---|
| #90 | `@modelcontextprotocol/sdk` 1.30.0 | FIXED_LOCAL |
| #89 | `proxy-addr` 2.0.7 | FIXED_LOCAL |
| #88 | `@modelcontextprotocol/sdk` 1.30.0 | FIXED_LOCAL |
| #87 | `@simple-git/argv-parser` 1.1.1 | BLOCKED_UPSTREAM |
| #86 | `simple-git` 3.36.0 | BLOCKED_UPSTREAM |
| #85 | `simple-git` 3.36.0 | BLOCKED_UPSTREAM |
| #84 | `simple-git` 3.36.0 | BLOCKED_UPSTREAM |
| #83 | `proxy-addr` 2.0.7 | FIXED_LOCAL |
| #82 | `@fastify/busboy` 2.1.1 | BLOCKED_UPSTREAM |
| #81 | `@modelcontextprotocol/sdk` 1.30.0 | FIXED_LOCAL |
| #80 | `smol-toml` 1.8.0 | FIXED_LOCAL |
| #79 | `source-map-js` 1.2.1 | FIXED_LOCAL |
| #78 | `proxy-addr` 2.0.7 | FIXED_LOCAL |
| #77 | `@fastify/busboy` 3.2.0 | FIXED_LOCAL |
| #76 | `smol-toml` 1.8.0 | FIXED_LOCAL |
| #75 | `fast-uri` 3.1.7 | FIXED_LOCAL |
| #74 | `ip-address` 10.7.0 | FIXED_LOCAL |
| #73 | `ip-address` 10.7.0 | FIXED_LOCAL |
| #72 | `brace-expansion` 5.0.9 | FIXED_LOCAL |
| #71 | `brace-expansion` 5.0.9 | FIXED_LOCAL |
| #70 | `brace-expansion` 5.0.9 | FIXED_LOCAL |
| #69 | `@fastify/busboy` 2.1.1 | BLOCKED_UPSTREAM |
| #68 | `node-forge` 1.4.0 | BLOCKED_UPSTREAM |
| #67 | `fast-uri` 3.1.7 | FIXED_LOCAL |
| #66 | `ip-address` 10.7.0 | FIXED_LOCAL |
| #65 | `ip-address` 10.7.0 | FIXED_LOCAL |
| #64 | `undici` 5.29.0（另有 6.28.1 / 7.29.1） | BLOCKED_UPSTREAM |
| #63 | `@fastify/busboy` 3.2.0 | FIXED_LOCAL |
| #62 | `@fastify/busboy` 3.2.0 | FIXED_LOCAL |
| #61 | `fastify` 5.12.4 | FIXED_LOCAL |
| #60 | `hono` 4.13.5 | FIXED_LOCAL |
| #53 | `@ai-sdk/provider-utils` 5.0.0（另有 3.0.37 / 4.0.51 / 5.0.40） | BLOCKED_UPSTREAM |
| #42 | `undici` 5.29.0（另有 6.28.1 / 7.29.1） | BLOCKED_UPSTREAM |
| #41 | `undici` 5.29.0（另有 6.28.1 / 7.29.1） | BLOCKED_UPSTREAM |
| #40 | `undici` 5.29.0（另有 6.28.1 / 7.29.1） | BLOCKED_UPSTREAM |
| #39 | `undici` 5.29.0（另有 6.28.1 / 7.29.1） | BLOCKED_UPSTREAM |
| #38 | `undici` 5.29.0（另有 6.28.1 / 7.29.1） | BLOCKED_UPSTREAM |
| #37 | `undici` 5.29.0（另有 6.28.1 / 7.29.1） | BLOCKED_UPSTREAM |
| #36 | `undici` 5.29.0（另有 6.28.1 / 7.29.1） | BLOCKED_UPSTREAM |
| #35 | `@opentelemetry/core` 2.6.1（另有 2.11.0） | BLOCKED_UPSTREAM |
| #34 | `undici` 5.29.0（另有 6.28.1 / 7.29.1） | BLOCKED_UPSTREAM |
| #33 | `undici` 5.29.0（另有 6.28.1 / 7.29.1） | BLOCKED_UPSTREAM |
| #32 | `undici` 5.29.0（另有 6.28.1 / 7.29.1） | BLOCKED_UPSTREAM |
| #31 | `undici` 5.29.0（另有 6.28.1 / 7.29.1） | BLOCKED_UPSTREAM |
| #30 | `undici` 5.29.0（另有 6.28.1 / 7.29.1） | BLOCKED_UPSTREAM |

## Upstream blockers (verified 2026-10-13)

22 locations remain blocked through their actual parents; no override is a substitute for an upstream compatible release.

- #84–87: Cline core 0.0.82 and latest 0.0.92 pin simple-git 3.36.0. Owner must migrate to simple-git 4.0.2 / argv-parser 2.0.1.
- #30–34, #36–42, #64, #69, #82: Dify 1.1.1 -> provider-utils 3.x -> undici ^5.29.0 -> busboy 2.x. Latest compatible branches still resolve vulnerable implementations. Requires Dify/provider-utils HTTP migration preserving streaming.
- #53: Cline llms pins Langfuse 5.9.1 -> otel 1.0.2 -> ai 7.0.2 -> provider-utils 5.0.0, each exact. Langfuse 5.10.0+ has migrated, but Cline has not. This is an additional parent-lock blocker beyond the original report's recommendation.
- #35: Cline core uses exporter/SDK ^0.214.0, whose exporter pins core 2.6.1. Requires a coherent upstream OTel release upgrade (exporter 0.219.0 first uses core 2.8.0).
- #68: node-forge latest 1.4.0; GHSA first_patched_version=null; upstream PR 1152 is open/unmerged. No released fix.

Sources: [Cline core](https://registry.npmjs.org/@cline/core/0.0.92), [Cline llms](https://registry.npmjs.org/@cline/llms/0.0.92), [Dify](https://registry.npmjs.org/dify-ai-provider/1.1.1), [Langfuse](https://registry.npmjs.org/@langfuse/vercel-ai-sdk/5.9.1), [OTel exporter](https://registry.npmjs.org/@opentelemetry/exporter-logs-otlp-http/0.214.0), [Forge advisory](https://github.com/advisories/GHSA-86w9-cpqp-85rv), [Forge PR](https://github.com/digitalbazaar/forge/pull/1152).

## Cluster verification

A HTTP: Fastify 5.12.5, multipart remains 9.4.0, busboy 3.2.2. Reviewed normal parent-range resolution (AJV compiler/router/queue/address dependencies updated within Fastify ranges); old Fastify/busboy instances absent. Build PASS; real HTTP security, source routes, ingestion and office import: 4 files / 47 tests PASS. Prototype-named part headers preserve valid import; encoded CRLF filename is rejected; Unicode import succeeds after rejection. No production wrapper or limit changes.
B TOML: smol-toml 1.9.0 replaces 1.8.0 without parser wrappers. Reviewed manifest/lock-only runtime change. Codex probe + installer + Windows publication contracts: 94 PASS / 98 existing platform skips. The 60,000-key input stays below 1 MiB and passes the unchanged 2 s / 128 MiB regression bounds through the Windows-policy parser. Mac native hook test passes; skipped Windows-native paths remain unverified.

C MCP: root test SDK and production Codex Connector SDK both use 1.32.1; Hono 4.13.7 and proxy-addr 2.0.8 are the only root instances. Normal SDK parent ranges resolve Express 5.3.0. Reviewed production stdio usage and lock graph; connector build PASS, connector 78 PASS / 3 existing platform skips, real Core/Context/capability/stdio integration 22 PASS. Local mirror/offline metadata initially retained proxy-addr 2.0.7; final graph resolved from fresh official npm metadata in an isolated manifest workspace.

D source maps: both PostCSS and magicast resolve source-map-js 1.2.2; reviewed parent-compatible Vite 7.3.7/PostCSS 8.5.30 resolution. Removed unused glob/nanoid overrides after confirming no glob consumer and nanoid 3.3.20 without overrides. Build and unchanged bundle budget PASS (initial JS gzip 142913 bytes); build/source-map contracts 6 PASS; connector coverage 78 PASS / 3 existing skips. Malicious indexed offsets are rejected by both real consumer paths; valid indexed mappings remain readable. Initial regression fixture incorrectly round-tripped an indexed consumer through an unrelated generator API; corrected to assert actual consumer mapping and offset validation, preserving the failure log.

E Cline: retained 3.0.61 and refreshed only seven packages in the frozen graph (SDK, Express, Express rate limit, content disposition, proxy-addr, fast-uri, ip-address). Reviewed the complete diff; the inventory digest is repinned in the canonical installer. Frozen isolated Mac install and CLI version 3.0.61 PASS; installer/inventory/receipt contracts 17 PASS; history/import/plugin/profile contracts 30 PASS. The original inventory mismatch correctly failed before the new digest was bound. Windows-native cell remains unverified; all 22 upstream blockers remain present and explicit.

G OpenClaw: selected the first stable release that pins fixed MCP, 2026.9.9 (2026.9.5–9.8 still pin 1.30.0). Normal graph resolves SDK 1.31.0, proxy-addr 2.0.8, fast-uri 3.1.8, ip-address 10.7.4 and brace-expansion 5.0.12. Both platform native version expectations, catalog and compatibility policy move together. Official published types preserve agent_turn_prepare/agent_end/session_end and transcript v4/retained v3; history algorithm and reader identity remain unchanged. Frozen isolated Mac install, native version, plugin list, production install/repair/uninstall owners PASS. Adapter/catalog/composition 186 PASS / 2 existing Windows skips, connector 12 PASS, inventory/Mac plan 24 PASS. Malicious brace cases finish in 108 ms / 28 MB heap within a 128 MiB child heap and 3 s watchdog. No Windows-native or Mac nine-cell PASS is claimed.

Official npm bulk advisory recheck: root 0, OpenClaw 0, Cline 22 advisories (the recorded blockers only); no additional advisory was returned. See the bounded evidence JSON alongside this report. Cline connector additionally passed 22 tests.

## Final denominator

After all available repairs and blocker dispositions: build/typecheck, root test, E2E then coverage, source quality, global invariants/adverse, platform reliability, performance, standing. Native Mac and Windows outcomes must be recorded separately for the exact final candidate.
