# 2026-10-13 dependency security remediation

Baseline: `ad0d5373`; branch: `codex/dependency-security-20261013`.
Input: desktop `Sapilume-45项依赖漏洞核查与修复建议-2026-10-13.md`.
Fixed denominator: 45 alert locations; duplicate advisories remain separate locations.
Status: AVAILABLE_REPAIRS_LOCALLY_VERIFIED / 22_UPSTREAM_BLOCKERS. Complete local denominator verified in segments on product `243b181ec1f46d0b1860fb5afa29c69cd4a47c7c`; the original aggregate remains interrupted and contains a standing failure. Native platform proof remains separate.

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

E Cline: retained 3.0.61 and refreshed only seven packages in the frozen graph (SDK, Express, Express rate limit, content disposition, proxy-addr, fast-uri, ip-address). Reviewed the complete diff; the inventory digest is repinned in the canonical installer. Frozen isolated Mac install and CLI version 3.0.61 PASS; installer/inventory/receipt contracts 17 PASS; history/import/plugin/profile contracts 30 PASS. The original inventory mismatch correctly failed before the new digest was bound. Windows-native cell remains unverified; all 22 upstream blockers remain present and explicit. The official Cline launcher selects a compiled Bun executable: these five alert closures prove the npm lock graph, not the dependency contents embedded in that binary. No global Agent installation was modified.

G OpenClaw: selected the first stable release that pins fixed MCP, 2026.9.9 (2026.9.5–9.8 still pin 1.30.0). Normal graph resolves SDK 1.31.0, proxy-addr 2.0.8, fast-uri 3.1.8, ip-address 10.7.4 and brace-expansion 5.0.12. Both platform native version expectations, catalog and compatibility policy move together. Official published types preserve agent_turn_prepare/agent_end/session_end and transcript v4/retained v3; history algorithm and reader identity remain unchanged. Frozen isolated Mac install, native version, plugin list, production install/repair/uninstall owners PASS. Adapter/catalog/composition 186 PASS / 2 existing Windows skips, connector 12 PASS, inventory/Mac plan 24 PASS. Malicious brace cases finish in 108 ms / 28 MB heap within a 128 MiB child heap and 3 s watchdog. No Windows-native or Mac nine-cell PASS is claimed.

Official npm bulk advisory recheck: root 0, OpenClaw 0, Cline 22 advisories (the recorded blockers only); no additional advisory was returned. See the bounded evidence JSON alongside this report. Cline connector additionally passed 22 tests.

## Final denominator

After all available repairs and blocker dispositions: build/typecheck, root test, E2E then coverage, source quality, global invariants/adverse, platform reliability, performance, standing. Native Mac and Windows outcomes must be recorded separately for the exact final candidate.

## Completed local verification and remaining boundaries

Tested product: `243b181ec1f46d0b1860fb5afa29c69cd4a47c7c`. The original `check:p2-06-local` run used blueprint `1bb0cc9c8632b7bb3df4195c3f2f5d426fb39306` and was paused by the user during global invariants (exit 130). It is **not a completed aggregate PASS**. Stages 0–13 passed; stage 14 standing was RED because the blueprint omitted the six ordered repair candidate receipts. An earlier progress statement incorrectly described standing as passed; inspection of the original log corrected it. The checker and product code were not changed: all six actual direct-commit/tree/execution-record identities were appended to the canonical blueprint repair chain. Standing then passed against corrected blueprint `ff183b8a22acb5ecc41e404755bd0d08436c6439`.

On resume, the entire interrupted global-invariant stage was rerun and passed (exit 0), followed by the previously unexecuted platform reliability stage (exit 0). Thus all 17 local stage denominators have passing evidence on the same product candidate, with a separately corrected blueprint metadata input for standing. This is segmented completion, not a relabelled R1 aggregate or a new unbroken 17-stage run.

- Root and coverage: Core 3399 PASS / 381 existing platform skips; UI 623 PASS; critical-owner coverage passed. E2E: 129 PASS / nine existing Windows-only skips.
- Original performance aggregate: 16/16 PASS. No threshold, corpus, sample count or feature was reduced. The 10 MiB hot HTTP import P95 was 74.003 ms, maximum RSS delta 17055744 bytes, lag P99 43.608 ms. Browser cold/hot routes, 1000-item keyboard/accessibility, Hive pan, lifecycle and all other original leaves passed.
- Global invariants: 342 passing mutation baselines across the main and seven P6 groups, 593 killed behavior mutations and three rejected coverage policies. The main group alone is 576 behavior mutations / three coverage policies. Final platform reliability killed three further behavior mutations. All original/restored hashes matched.
- Additional real HTTP boundary smoke: boundary length 8192 rejected with 400 in 4.49 ms; a subsequent ordinary import returned 200 in 11.29 ms. It uses production HTTP/Core composition with isolated synthetic data.
- Formal macOS nine-cell validation has not run for this candidate: AGENTS.md requires a new exact candidate/object plan and authorization before isolated Keychain/launchd execution. Ordinary Mac tests and isolated official Cline/OpenClaw CLI smoke passed. Windows x64 native execution requires a Windows host and remains unverified. Historical native receipts retain their original candidate identities.
- No push, remote CI, actual user profile/content, paid provider, production signing, cutover or release was performed. The 22 Cline upstream blockers remain open. Neither local tests nor npm audit prove bundled native executable internals or GitHub alert closure.

Bounded identities, stage mapping and raw-log SHA-256 values are in `dependency-security-remediation-20261013-evidence.json`. Compressed original logs and the unchanged performance receipt are archived in the blueprint under `04-P6执行证据/P6-07/dependency-security-20261013/`. Cluster logs and preserved unsuccessful resolution/test-fixture attempts remain under `tmp/dependency-security-20261013/`.


## 2026-10-13 dependency candidate macOS native validation

After the user approved the exact plan, the unchanged clean product `9c2b2a91b4e6e25ab6e05ff7bc881eeb0c86e2bd` (tree `7e1a4aae207c6b9657b88b0a289eb1be76d813dc`) with blueprint `9c5f55812e3b9de6ad1d64d64b433918623de953` completed one uninterrupted native Mac run: **9/9 cells PASS, exit 0**. Plan digest: `sha256:dd40a356ce87426d6ae169eb04322eb7c81b0a54bba82cb3abab0ba2ca7b1ecd`. This supersedes the pending Mac disposition above; historical local gate interruptions and Windows boundaries remain unchanged.

| Cell | Passed tests | Existing skipped tests |
| --- | ---: | ---: |
| Shared preflight | 5 | 0 |
| Core lifecycle/search safety | 123 | 7 |
| Control Center rendering/accessibility | 129 | 9 |
| Claude Code 2.1.231 | 53 | 11 |
| Codex 0.147.0 | 85 | 87 |
| OpenClaw 2026.9.9 | 166 | 0 |
| Hermes 0.20.0 | 28 | 32 |
| OpenCode 1.18.18 | 34 | 0 |
| Cline 3.0.61 | 43 | 0 |

The runner used macOS 15.7.4 ARM64 (24G517), locked Node 24.19.0 / pnpm 10.30.3, separate official Agent installations and synthetic profiles. No source/test/threshold changes or new skips were introduced. Existing skips belong to shared suites' platform conditions; they are not additional native Mac cell passes or Windows proof. The browser cell retained all 138 cases, including nine existing Windows-only skips, real Chrome zoom, accessibility, 10,000-entry/depth folder selectors and 30,000-row pagination.

Cleanup was verified after exit: the exact temp root, dedicated keychain and plist were absent; `launchctl print gui/501/com.sapilume.core.test.dependency-20261013-r1` exited 113 with the service absent. The tested checkout remained clean. Raw log SHA-256: `4ffadd1de6ae936ac1dcfc43de07359f7d6d66643ac81c95417c37038c0e9780`. Plan, result, preparation/version records and compressed logs are archived in blueprint `04-P6执行证据/P6-07/dependency-security-20261013/`.

This entry records exact-candidate Mac verification. Windows x64 native remains unverified; all 22 Cline upstream blockers remain open, and npm graph repairs do not attest dependencies embedded in the compiled Cline executable. No actual user profile/content, paid provider, push, remote CI, production signing, cutover or release was used. No production paths were replaced in this verification-only slice, so the old-path deletion ledger is not applicable.
