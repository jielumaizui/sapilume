# COG-01 repair handoff (production frozen)

## Canonical changes
- Generated TASK_METHOD wire + immutable schema now admit read_evidence / select_context / infer / compute / invoke_capability / request_observation / emit_result, bounded forward edges and conditional edges. Static dominators reject input paths that may be skipped; branch values must match output schema.
- Action executes real owner nodes. Generic inference uses the real configured remote adapter with typed output schema, actual physical attempts, usage, permissions, and atomic model-result/artifact/advance commit. Same execution root + child has two-call budget. TRAIN/EVAL effects use original EV physical ledger, no production Source/CG writes; context is explicitly empty and observations UNAVAILABLE.
- Nested invocation no longer privately loops in one claim: global bounded node cursor advances through child claims, MODEL lane resolves root/child infer, exact completed child artifacts survive restart, parent resumes same READY claim. Old reserveNestedStep/commitNestedStep and private invoke path removed.
- Real task context request identity includes node and attempt; multiple select_context nodes cannot collide. All continuation cuts enter permission/source checks.
- Task/child final Source node identity is actual emitter; Source observation label uses explicit role, status selects exact output/observation refs. No hardcoded 4/6 presentation.
- New 0061 expands bounded Action model/output node identities and continuation sequence; preserves rows. No historical SQL changed. Schema61 metadata published (final current schema62 parent-owned).
- EV effect envelope/repeat/cost work belongs to audit_surfaces; pure default stays finite181, 90day declared envelope supports model graph; old qualification does not become new evidence. Build prompt constant V5 producer no hardcodedV4 left.

## Tests (locked Node24.19.0, isolated profiles, synthetic transport)
- Unified Core package build chain PASS (2026-10-13, ~20:32 local); build after source changes before tests.
- /tmp/cog-final-focused.log: 7 files, 59/59 PASS (generated workflow3, nested12, TASK13, continuation3, lifecycle13, revision10, trial5).
- Coverage includes real remote JSON adapter, actual TRAIN/EVAL/TASK, context/infer/conditional/observation continuation, zero production rows for protected purposes, nested MODEL lane, same-execution physical budget, pure-envelope rejection, two-call hard stop, nested restart/idempotency, original lifecycle/deletion/permission/recovery.
- Scoped Biome check --write PASS. Full root gates belong to parent; not run by this agent.

## Final additional closure
- 0061 also rebuilds cg_problem_observation_requests: request identity/history preserved, one OPEN request per execution enforced with partial unique index, multiple ANSWERED rows admitted.
- Continuation sequence now records parent_cut_id as well as parent digest. Generic integration performs two distinct observations and retains both accepted USER refs.
- CG Source deletion projection only reopens a waiting thread for the deleted OPEN request, never an older ANSWERED request. Tested directly at CG owner; full source deletion may independently invalidate the Action, which is not claimed otherwise.
- Final Core tsc compilation PASS; /tmp/cog-multi-final.log 3/3 generated workflow tests PASS after last production change. Original continuation3/3 and migration2/2 PASS in immediately preceding focused run.
- Restore classification PASS: 214 objects, 308 indexes/triggers. git diff --check PASS.
- All production editing frozen and parent has dist/build ownership for full root gates and local commit. No commit made by this agent.
