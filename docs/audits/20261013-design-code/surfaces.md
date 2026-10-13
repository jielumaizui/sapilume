# Surface alignment audit (read-only)

Product `dd0827e6bf9e5b03a1f54c06fd39807a2a872300`; blueprint `a8b57c788614ee92c318d35a62e89e90686c1b67`.

This is static source/contract inspection with reproducible failure scenarios. No current-candidate browser suite, native platform suite, profile interaction, or remote call was run. Route registration/owner inventory is in `/tmp/sapilume-audit-surfaces-routes.md` (all route files). Presence of tests is listed as coverage, not PASS.

## Confirmed findings

### SURF-01 — P6 declared observation URL has no producer or consumer (documentation contract)
- Blueprint P6 detailed design §14.1, line 551 declares `POST /api/v1/problems/:id/observations` with only generic expected revision.
- Actual canonical route: `apps/core/src/adapters/loopback-http/capability-routes.ts:125` `/api/v1/capability-executions/:id/continue`; browser producer `apps/control-center/src/api/capability-client.ts:105` uses same. It binds execution ID, problem ID, requestRef, expectedExecutionRevision and expectedProblemRevision.
- The declared `/problems/:id/observations` is absent repo-wide. Following the design URL returns 404. Plan continuation contract already requires both identities and revisions (§P6-01 command table).
- Repair design entry to existing single continuation endpoint and full exact-CAS contract. Do not add compatibility route or second owner.

### SURF-02 — L3 workflow retry creates a second problem/source and loses accepted request identity (P2)
- `apps/control-center/src/pages/LearningMethodPanel.tsx:35-52`: every Start click generates fresh IDs for BOTH `create` and `learn`; stores neither created ProblemThread nor request IDs.
- Scenario A: problem creation succeeds, learning admission fails (e.g. budget/readiness changed) → Retry creates another USER Source + ProblemThread with the same goal. Scenario B: learning command committed but HTTP response lost → Retry creates another problem then submits a different request instead of resolving/replaying original acceptance. Server `CapabilityLearning.accept`, `apps/core/src/modules/evolution/capability-learning.ts:137-148`, deduplicates only same caller+requestId and digest, so cannot protect this UI.
- Blueprint P6 §14.1 explicit requestId, §13.5 no new attempt bypass, §17 honest owner state/retry; P6 §8 learning method uses the same actual attempt owner.
- Minimal fix: retain a command snapshot with stable problem-create ID, created problem, and learn ID until successful acknowledgement; replay exact payload on uncertain retry. Reset only when user edits goal/window to a genuinely new command, taking care to avoid orphan duplicates from unchanged goal plus changed evaluation window. Keep Core authority.
- Test needed: create-success/learn-failure retry calls create once and learn with same request ID/exact goal refs; unknown-create result retry same create ID; unknown-learn result retry same learning ID. Current LearningMethodPanel test covers happy start only.

### SURF-03 — Workshop learning window changes reuse an old requestId with different payload (P2)
- `apps/control-center/src/features/cognition-workshop/ProblemAnalysisPanel.tsx:231-236` window select only calls `setEvaluationWindowDays`; lines 248-260 retain `learningRequest.current` after failure and clear only on success.
- Repro: choose 30 days, start learning, response lost after commit; select 7 days, click again. Same requestId + new evaluationWindowDays reaches owner and throws `CAPABILITY_LEARNING_REQUEST_CONFLICT` at capability-learning.ts:147. Further retries remain stuck; only selecting a different problem clears request ID. Unlike question/source/method inputs, this input does not invalidate command identity.
- Fix bind retry IDs to frozen payload; changed window must create a new command identity while exact unchanged retries reuse ID. Test lost-response then changed window; test unchanged-window retries preserve ID.
- Same root family as SURF-02, can fix together as coherent UI command identity repair without a new state owner.

## UI page → route → owner topology

All pages are registered in `apps/control-center/src/app/route-registry.ts`; browser transport is `src/api/transport.ts`, web session/CSRF owner is existing server session boundary. All HTTP functions in sibling route inventory are registered by `apps/core/src/adapters/loopback-http/server.ts:258-280`.

| Page / route | UI/client entry | HTTP route families | canonical owner |
|---|---|---|---|
| Garden `/` | GardenPage, SessionProvider, AppShell | session/system/discovery | composed read projection, UC/AR/CG/SE; no UI business state |
| Sources `/sources` | SourcesPage, sources-client, directory-bindings-client, conversation-history-client | sources, directory-bindings, conversation-history, export | SE via sourceCommands; history adapters; DL grant/delete; export/application coordination |
| Workshop `/workshop` | CognitionWorkshopPage, ProblemAnalysisPanel, judgment-client, workshop-client, capability-client | workshop, judgment, problems, capability-executions | CG candidates/review/problem; Action execution; CapabilityCommands orchestration; SE USER/output sources |
| Hive `/hive` | CognitionHivePage, hive-client | hive | CG canonical Cognition; Context read eligibility |
| Agents `/agents` | features/agents/AgentsPage, agent-runtime-client, user-control-client | agent-runtime, user-control, connector internal routes | UC registration/preferences; AR Run/exposure; native adapter observation; DL permissions |
| Improvements `/improvements` | ImprovementsPage, CapabilityLearningDetail, LearningMethodPanel, ProductChangePanel; evolution/capability clients | evolution, capability-learning routes, capability activation | EV learning/evaluation/slot; UC choices; Action same executor |
| Data privacy `/data-privacy` | DataPrivacyPage, data-lifecycle-client, portable-archive-client | data-lifecycle, portable-archive, portable-restore | DL grants/delete/archive; existing restore exclusivity/application coordinator |
| System `/system` | SystemPage, diagnostics-client/system-client | diagnostics/system | lifecycle/configuration/diagnostics existing owner |
| Settings `/settings` | features/settings/SettingsPage, AutonomySetupPanel, ModelRolesPanel; autonomy/model/user clients | autonomy/user-control/system | UC envelope/mode; DL exact grants; remote model profile owner; no duplicate enabled switch |
| Shared Inspector/search | InspectorProvider, AppShell, EvidenceAnswerResults, context-client | context/hive/sources/runtime/capability status | Context selector; owner-specific read projections |

Checked key P6 rendering: AnalysisResultView limits initial claims to 3, still renders all conditions/counterevidence/unresolved/limits; ResultViewSpec uses typed fields, React text, no arbitrary HTML/JS; result evidence navigates exact Source span. Generated tables bound displayed rows to 50. CapabilityStatus read route invokes only readStatus. Browser and Codex use application capability owner, not a second executor. Need fresh a11y/zoom/E2E result after fixes; static inspection does not prove all layouts.

## Six-adapter differences and traced common boundaries

| Adapter | native ingress | history truth | surface / refresh / P6 capability |
|---|---|---|---|
| Codex | hook-main + official MCP stdio mcp-main | app-server thread read plus exact native rollout source (not another agent); exact native session/turn | tui; EXPLICIT_MCP_TOOL; capabilityExecution=true, four registered tools |
| Claude Code | hook-main native hooks | transcript JSONL parsed into one exact native session, bounded file identity | tui; NONE refresh; capabilityExecution=false |
| OpenClaw | plugin `before_prompt_build` / `agent_end` / `session_end` native hooks | public SDK access from installed OpenClaw plus CLI sessions inventory | im-gateway; NONE; false |
| Hermes | bridge session-start/end, user-prompt/assistant-stop callbacks | documented public JSONL session export, explicitly not state.db | tui; NONE; false |
| OpenCode | native plugin event callbacks | CLI `session list --format json` and exact `export <session>` | tui; NONE; false |
| Cline | native plugin callbacks | public session manifest and exact messages_path; no SQLite cache | tui; NONE; false |

Adapter sources: `apps/core/src/adapters/<agent>/<agent>-agent-adapter.ts`, `<agent>-native-history-source.ts`, respective `apps/<agent>-connector/src` entrypoints. Common plugin adapter shares connector/session mechanics only; descriptors remain per adapter. `AgentConnectorService.exchangeCapability` authenticates current binding before support check and delegates to NativeCapabilityCommands only when descriptor supports it. Four non-Codex plugin adapters declare no capabilities; Claude also false. Codex tool inputs are schemas from contracts, propagated through current binding secret + installation + fingerprint, not shell/program/path execution.

Cline potential nested symlink issue was investigated and rejected: safe-files delegates reads to root-anchored native no-follow descriptor traversal, not merely final O_NOFOLLOW. Existing test explicitly supports regular nested directory. Do not 'fix' based only on lexical safeChild.

## Platform/tooling boundaries inspected

Windows receipt gates explicitly require win32/x64; no ARM64 denominator introduced. Existing six-native integration tests and windows orchestrator are evidence mechanisms, not current proof. Core/bridge native file helpers use shared root-anchored safe file owner. Current local dependency reports already identify Cline-owned blocked findings and should not be erased or treated as platform completion. Current Windows/remote/real-user effectiveness is not proven by this audit.

## Remaining validation scope (not code findings)

A static audit of UI routes, shared native admission, history source contracts and selected failure paths cannot assert every branch in all nine pages and six external programs was exercised. Follow-up regression should run focused UI command identity tests, capability HTTP tests and native binding/contract tests in normal isolated test environment; parent determines complete maintenance gate denominator. No fresh platform access was requested by this subtask.

## Follow-up: complete P6 command-recovery family (supersedes naive reset-ID suggestions above)

Changing an ID when editing an unresolved command is NOT sufficient: a prior accepted attempt may still be running. Until unknown acceptance is resolved, keep its immutable payload and provide an explicit recover/read action; do not silently send a new attempt from changed form fields.

### SURF-04 — observation retry can be reclassified as outcome; outcome retries change CAS payload (P1)
`ProblemAnalysisPanel.tsx:169-190` retains only `answerRequest.current`. `command` error handler rereads current problem/status (lines 123-136). `saveAnswer` chooses CONTINUE versus OUTCOME from *current* status and rebuilds revisions from current problem. If a continuation committed but its response was lost, subsequent analysis may reach SUCCEEDED. The textarea still holds the observation; clicking the now-outcome button submits that observation as USER task outcome under the same ID. This can wrongly mark the user's goal SATISFIED/UNSATISFIED if that observation contains matching text. Even plain outcome response loss increments the problem revision; retry has same requestId but different expectedProblemRevision, so fingerprint validation at `capability-commands.ts:395-397` rejects it. Continuation replay also requires exact fingerprint (`capability-commands.ts:315-320`). Fix freeze tagged endpoint+payload; do not infer pending operation type from new status.

### SURF-05 — ProductChangePanel cannot replay successful but unreadable continuation (P2)
`ProductChangePanel.tsx:69-88` generates a new requestId for each submit, retaining stale `detail.revision` after catch. Owner `adapters/sqlite/capability-product-changes.ts:78-82` recognizes exact prior request before CAS, but the new ID misses replay and hits revision conflict. This is a terminal REQUIRES_PRODUCT_CHANGE view, so no automatic polling repairs it. `Download` happens to reread detail, but is not a recovery flow. Freeze exact continuation and replay; recover owner view before new edits.

### SURF-06 — Autonomy setup gets stuck on stale revision after uncertain save or external edit (P2)
`AutonomySetupPanel.tsx:72-91` keeps old `view` on failure, has no autonomy reread action; mount-only read means every further save reuses stale expectedRevision. `application/autonomy-setup.ts:71` CAS occurs before delegated command handling, so even same commandId is not sufficient for replay. Recovery must read canonical `/autonomy`, present current configured/effective state and preserve unsaved draft for explicit reconfirmation; don't silently overwrite newer owner settings. After known successful reread, update baseline revisions; if unknown saved state differs, make user review current vs draft rather than claim failure or auto-reapply permissions. Existing 'refresh active models' only reloads profiles, not autonomy.

### Additional buttons traced; scope distinctions
- `LearningMethodPanel.rollback` (line 63) new commandId + stale slot revision after response loss; existing Refresh button allows manual recovery. Same exact snapshot/read-after-unknown fix is desirable in this batch; no second rollback should be inferred from Retry. EV rollback has command receipt before CAS (`evolution-learning-method.ts:76-87`).
- `CapabilityLearningDetail.activate` generates new ID (line 91), but catch refreshes canonical learning detail (lines 98-101); current state/active guards prevent blind stale replay. Do not classify as duplicate-effect bug. Optional consistent pending snapshot if needed; no standalone proven finding.
- `CapabilityLearningDetail.stop` refreshes on error; cancellation has CAS/status instead of request ID. Owner read recovery is appropriate; do not invent new command IDs.
- `ImprovementEvaluationDetail` capability activation (lines 163-170) generates new ID; parent `ImprovementsPage.mutate` catch doesn't refresh (lines 281-283). EV activation has exact command receipt before CAS, so stale retry conflicts. Add to SURF-05 recovery family (readback or exact command replay); not a duplicate activation since slot/UC CAS protects owner.
- `ProblemAnalysisPanel.create` stores create ID but input edits clear it while prior acceptance can be unknown. `analyze` likewise only stores ID and method edits clear it. Both should retain exact pending snapshot and resolve unknown acceptance before accepting an edited new command. `readProblem` can positively resolve analyze by latestExecution.requestId, but must not reinterpret a different latest execution as that receipt. New-problem create has no current selected problem until response is recovered, so same create-ID replay is essential.
- Existing non-P6 `EvaluationCreationActions` retains payload-keyed pending command but changes key with owner revisions. Do not automatically expand all historical Evolution UI without concrete failure; parent may group narrower confirmed P6 buttons.

## Minimal coherent implementation design

Use component-local refs/state for pending *transport command*, not new database/state owner. A discriminated immutable pending snapshot contains command kind, exact IDs/revisions/payload, and whether acceptance is unknown. No generic durable job manager.

1. First click captures payload+UUID once. Retry invokes that exact object, independent of current form values/status.
2. Unknown transport outcome (`ApiCommandOutcomeUnknown`, or `ApiRequestTimeout.outcomeMayBeCommitted`) leaves snapshot; disable new command/edit submission until explicit recovery (exact replay where owner supports it). Form may retain a separate unsent draft, but cannot replace pending identity.
3. On exact receipt, clear pending, update/read owner state and clear only the original successful form input. Only then let changed draft become a genuinely new user command. For learning, show recovered attempt and navigate; do not immediately dispatch a second attempt just because draft changed.
4. For L3 two-step command, keep problem-create snapshot and acknowledged ProblemThread separate from learn snapshot. If learn definitively rejects, retain acknowledged problem; new evaluation-window intent can reuse that same exact goal problem and get a new learn ID only after prior learning acceptance is resolved. If goal changes explicitly after resolution, create a new problem. Unknown problem creation replays original create ID before anything else.
5. For observation/outcome, snapshot is `{kind:'CONTINUE', executionId, input}` or `{kind:'OUTCOME', problemId, input}`. UI labels and Retry depend on pending kind; don't convert previous observation into a newly available outcome. Replay will succeed on Core's existing stored digest even if current state/revision advanced.
6. For Autonomy, use read/review recovery because outer application CAS currently precludes same-ID replay. Never equate view equality alone with receipt or force overwrite grants; show saved current state and require normal explicit confirmation for a changed draft.
7. Do not persist sensitive goal/answer content into localStorage just to survive navigation. Remount loses UI pending state; existing owner list/state remains authoritative. Tests should at least cover within-mounted recovery; if product requires reload recovery, design explicit non-content receipt lookup first rather than add plaintext persistence.

## Executable regression approach (existing harness)

Existing happy-dom test helpers are in `LearningMethodPanel.test.tsx` (mount/act/input setter), `ProblemAnalysisPanel.test.tsx`, `ProductChangePanel.test.tsx`, `AutonomySetupPanel.test.tsx`, `ImprovementCapabilityActivation.test.tsx`. Avoid `mockRejectedValue(new Error('network'))` alone: simulate a committed server record before throwing `new ApiCommandOutcomeUnknown(path, new TypeError('response lost'))`.

Use a per-test `Map<requestId,{payload,result}>` fake owner in client spies. First call validates and stores exact cloned payload+result, then throws transport outcome unknown. Subsequent same-ID+same-payload returns stored result; same-ID+changed-payload throws `ApiCommandError(...,409,...)`; new IDs increment side effect counter. For create count USER/problem records; for learn count attempts; for outcome count accepted outcomes. Have `problem/status` reads reflect the *committed* revision/state before Retry. This reproduces actual server behavior instead of merely testing UUID equality.

Required cases:
- L3 unknown create → retry creates exactly one problem; learn only after exact create recovery.
- L3 create succeeds, learn definitive admission reject → retry reuse original problem; no duplicate USER Source.
- L3 unknown learn → retry resolves same attempt even if opportunity now busy; no new attempt/new problem.
- Unknown learn then change days/goal → cannot submit new payload until pending command resolved; recovered attempt displayed; explicit new operation afterward uses appropriate new ID and same problem when goal unchanged.
- Workshop unknown outcome with server revision increment → exact replay, one outcome; no conflict from fresh expectedProblemRevision.
- Workshop unknown continuation with status advanced SUCCEEDED → recovery still calls continue, outcome spy untouched, no false satisfaction attribution; answer only clears on acknowledged continuation.
- Product continuation unknown → exact replay returns existing continuation despite newer revision.
- Capability activation unknown → same receipt or canonical readback; no endless stale CAS retries.
- Autonomy unknown save → read current state, preserve unsaved draft, no automatic additional configure/grants; subsequent explicit reviewed save uses fresh revisions.

A transport integration complement can use real `browserSessionTransport.command` with mocked fetch that commits fake owner then rejects while reading response body, ensuring ApiCommandOutcomeUnknown wrapper is exercised; no real network/profile/fee required. Existing Core tests already establish exact replay and CAS behavior; add focused Core coverage only if owner changes are actually made.


## Repair handoff (2026-10-13)
SURF-02..06 repaired in current shared working tree: component-local exact command recovery retains the submitted endpoint/input/IDs until known, disables draft edits while unknown; L3 retries reuse acknowledged ProblemThread; ProductChange, observation/outcome, activation and rollback share this rule. Autonomy failures require explicit reread plus confirmation, never an automatic grant replay. Focused 27 UI cases passed; activation extraction was rechecked 2/2.

COG-01 evaluation contribution: EFFECT_KIND_V1 structural repetition, C/ablation three trials for direct/transitive infer and one for deterministic graphs. Eight training groups are averaged across their repeats; producer repair feedback retains all repeats. Frozen effectEnvelope chooses DETERMINISTIC_ONLY or BOUNDED_MODEL before generation, with worst TASK cost 181 or 649 and outer L3 cost 13051 or 46747, inherited by child evaluation/retries. Candidate and evaluator reject effects exceeding the frozen envelope; trial owner adds the runtime guard. Default 30 days/daily8 remains deterministic/feasible; 90 days/daily8 permits bounded model candidates. Core tsc and scoped Biome passed; actual EV owner tests 2/2 and source EV/protocol/envelope tests 24/24 passed. L3 generation5/work4 passed; long comparison result pending at this checkpoint. No commit by this agent; parent owns final candidate validation and commit.

Final focused update: stable-dist L3 comparison 4/4 passed (full six training leaves, 24 independent comparisons, activation, subsequent learned producer use, rollback; 267s long case). Earlier activation-null result occurred while the runtime candidate was being rebuilt; retain it as an invalidated test run, not product failure or PASS. Legacy protocol/snapshot tests now seed old data before restoring immutable triggers, then exercise canonical owners: old BUILDING settles without send; old active returns to BASELINE via startup recovery; original PASS/detail/attempt and protocol JSON/digest remain readable/unchanged. Required new protocol fields are intentionally not synthesized into old evidence; structural snapshot promptVersion remains readable while current resolver still requires exact current V5 identity.


Parent evidence boundary: the first activation-null run overlapped a Core rebuild, so its candidate was not stable. The later stable run passed; no separate captured fingerprint comparison establishes that overlap as the sole failure cause. Preserve the first run as inconclusive and do not claim a product root-cause fix from the rerun alone. Final activation/lifecycle complete files passed 15/15, including the two corrected historical-fixture tests.
