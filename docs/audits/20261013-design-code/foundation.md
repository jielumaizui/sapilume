# Foundation audit (read-only)

Input: product dd0827e6bf9e5b03a1f54c06fd39807a2a872300; blueprint a8b57c788614ee92c318d35a62e89e90686c1b67. No repository edits. Synthetic temporary filesystem only; no profiles, model/network use, or heavy gates. This report is an inspected-owner audit, not a claim that every line or all runtime denominators passed.

## Confirmed findings

### FND-01 (P2): directory consent preview does not enforce the scanner's no-follow identity boundary

Requirement: canonical P2 detailed design §3/P2-01 says file/history readers are owner-local, no-follow, byte/count bounded. Source preview itself claims identical no-follow discipline at source-directory-scan-fs.ts:275–278. Effective actual scan already enforces DirectoryScanAnchor/native directoryScan owner.

Reachability: POST directory-bindings preview route -> application/source-directory-sync.ts:22 -> SourceDirectorySync.previewDirectoryBinding (source-directory-bindings.ts:128–147) -> previewDirectoryTree.

Defect: source-directory-scan-fs.ts:301 calls path-based `readdir`; :315 lstat of child occurs before :324 recursively reopening the child by path. A directory replaced by symlink after lstat is followed. RootDev/rootIno captured at source-directory-bindings.ts:130 are returned in the DTO but never enforced during traversal. This gives a misleading authorization preview of files outside the selected root (counts only, not content disclosure); actual scan is safer and can disagree with preview.

Repro: `/tmp/sapilume-preview-race-repro.mjs`, run with this checkout's locked Node 24.19.0, current dist module, real temp folders and injected lstat completion boundary. Root contains an empty child; outside folder contains one synthetic `.md`. Replace child by symlink to outside after its lstat resolves. Actual output: `{"swapped":true,"result":{"totalFiles":1,"totalDirectories":1,"supportedFiles":1,"unsupportedFiles":0,"oversizeFiles":0,"unreadableDirectories":0,"truncated":false},"outsideWasCounted":true}`. No confidential content used. Dist current function matches inspected source but this is a focused reproduction, not full current build validation.

Minimal repair: reuse existing native directoryScan + DirectoryScanAnchor identity owner for preview; pass captured root identity, hold ancestor chain, reject drift/links/reparse, always close handles. Do not add another no-follow wrapper. Regression: root/child swap, unreadable folder, abort after I/O including empty folder, file type swap, zero leaked handles; existing directory binding tests retain all coverage.

### FND-02 (P2): preview entry budget is applied after unbounded directory materialization

Same owner as FND-01 but separate acceptance property. source-directory-scan-fs.ts:301 builds an entire `Dirent[]` before checking maxEntries at :310. Large flat directory therefore allocates/enumerates all names even though SourceDirectorySync advertises 50,000 bounded entries (:30–31). Deep recursion retains each parent array. Cancellation checks occur only after readdir completes. This is deterministically established by code; no enormous directory created.

Repair with FND-01: bounded native pages, consume budget before requesting further pages, do not accumulate all names or reuse current enumerateDirectory (which intentionally freezes full scan inventory). Return truncated when remaining enumeration exists; tests should instrument page calls and prove no full materialization/extra traversal beyond budget. No timeout/threshold relaxation.

### FND-03 (P2): portable archive passphrase rejects canonically equivalent Unicode instead of normalizing it

Normative P2-06C—I detailed design §3.6 states Unicode NFC then UTF-8. Its implementation plan line 290 explicitly says `passphrase：NFC 后 UTF-8；保留首尾空白；拒绝 NUL；最少 12 个 Unicode code points，最多 1024 UTF-8 bytes`.

Production modules/data-lifecycle/portable-archive-passphrase.ts:7 rejects `value.normalize('NFC') !== value`; composition/portable-archive-format.ts:130–132 validates then encodes raw bytes. API portable-archive.ts:78 and portable-restore.ts:6 share that predicate; no other passphrase normalization found in core/control-center. Export/restore thus reject a visually identical password entered in decomposed form (common cross-platform input distinction).

Focused locked-Node reproduction: valid('e\\u0301'.repeat(12)) -> false; valid(input.normalize('NFC')) -> true; normalizedScalars = 12. Existing format test's 6 decomposed characters remain too short after normalization and do not test the valid 12-character case.

Repair: normalize once at the canonical shared passphrase boundary (after validating valid Unicode/NUL); apply scalar/byte budgets to NFC form; KDF must consume NFC bytes. Preserve leading/trailing spaces. Ensure reader, writer, UI/API predicates agree. Do not change wire constants, vectors, KDF, or existing NFC password bytes. Regression: >=12 decomposed scalar equivalents produce same key/archive readability as NFC; short normalized form rejected; NUL/lone surrogate/oversize preserved.

## Requirement/owner/consumer coverage map

- P1 §7 stable file Source, atomic revision/import replay and parser metadata: inspected application/source-ingestion.ts, source-file-commit-service.ts, source-parsers.ts. Real route/application/owner handoff and CAS/replay present; source file comment says original bytes retained though commit persists canonical payload plus original hash/length (minor misleading comment; adjust if editing this owner). Associated tests global-source-ingestion.test.ts / global-source-evidence.test.ts / office-file-import.test.ts.
- P1 §7.3 folders: source-evidence.ts update/delete/move use repository transaction, revision checks, assertSourceFolderAncestry; no Source deletion in folder delete. Associated global-source-evidence tests.
- P1 §7.2 exact quotes: source-evidence.ts:605–670 enforces >=3 Unicode scalars, canonical index readiness, transaction, max2 byte occurrences, tombstone barrier and final eligible quote verification. Existing exact quote owner retained, no payload fallback found here.
- P1 §9 deletion: application/source-deletion-command.ts preview freezes source/Cognition head set and full materialized list, CAS check; data-lifecycle.ts stores generations/tombstone/participant work; core-stack.ts:106 wires EV, capability learning, Context, Action, Problems, Source in order; source-evidence-deletion.ts removes payload and derived capability outputs; source-capability-lineage.ts checks flattened ancestor exact refs, lifecycle, tombstone and expiry. No confirmed additional deviation in these inspected paths. global-data-lifecycle.test.ts and global-source-cascade.test.ts are relevant required regressions if touched.
- P2 directory scan: existing actual scanner pins identities with DirectoryScanAnchor and platform directoryScan; per-file bounded read validates before/after; preview is divergent path (FND-01/02). Existing preview tests test abort, not replacement/bounded enumeration.
- P1 §14 model security/P2-02: model-processing-authorization.ts demands exact provider/profileGeneration/role/purpose/destination and active/verified capability fingerprint; model-input-permission.ts freezes every source's actual grant with generation; remote-model-transport.ts checks HTTPS frozen destination, manual redirects, timer/AbortController, Content-Length and streamed 2MiB limit, fatal UTF-8, sanitized errors. Credentials cleanup uses owner-local claim/retry; no generic job state owner. Model profile state entry methods identified; not all long smoke/activation branches independently rerun.
- P1 browser isolation: server.ts actual Host/origin/session/CSRF hooks, direct-loopback exceptions credential-scoped and internal routes separate, CSP/nosniff/no-referrer/frame denial. Route-specific read authentication and every new P6 route require other audit slice coverage.
- P2 portable archive: read reader resource/EOF checks, format/KDF admission, platform snapshot/staging cleanup strategy, empty-target exact schema classification and seed checks, trust policy strict SCJ1/key/resource validation. FND-03 confirmed. Existing format/files/platform/restore/crash/adverse tests provide associated validation entrypoints, not current executed PASS.

## Boundaries/gaps

No platform or full performance revalidation performed. Did not read all 133 lifecycle/portable/package/diagnostic composition files end-to-end; entry/critical-boundary review above is bounded, so parent must not call this alone an exhaustive every-branch certification. Historical/current Windows/native/runtime and external evidence remain separate. Do not count the five missing historical Git objects or unavailable external results as newly discovered implementation bugs.
