import { runP2SourceAdverseMutationGate } from './p2-adverse-mutation-runner.mjs';

// These mutations use the existing isolated runner and real P6 owner paths.
runP2SourceAdverseMutationGate([
  {
    name: 'P6_M01_TASK_PAYLOAD_CONFLICT_REMOVED',
    target: 'apps/core/src/application/capability-commands.ts',
    search: "if (prior.payloadDigest !== payloadDigest) throw new Error('CAPABILITY_TASK_REQUEST_CONFLICT');",
    replacement: "if (prior.payloadDigest.length === 0) throw new Error('CAPABILITY_TASK_REQUEST_CONFLICT');",
    compiled: true,
    suite: 'src/modules/action/action-acceptance.test.ts',
    testNamePattern: 'serializes twenty identical HTTP goals and tasks',
    failurePattern: /expected 202 to be 409/u,
  },
  {
    name: 'P6_M02_SENT_UNKNOWN_REPLAYED',
    target: 'apps/core/src/adapters/sqlite/action-execution-store.ts',
    search: "sent > 0 ? 'INTERRUPTED_UNKNOWN' : 'RUNNING',",
    replacement: "sent > 0 ? 'RUNNING' : 'RUNNING',",
    compiled: true,
    suite: 'src/modules/action/action-lifecycle.test.ts',
    testNamePattern: 'actual Core restart at SENT',
    failurePattern: /Tests\s+1 failed/u,
  },
  {
    name: 'P6_M03_WORKSHOP_GLOBAL_SEARCH_REQUIRED',
    target: 'apps/core/src/modules/context/worker/context-capability-eligibility.ts',
    search: "grant.use_kind !== 'CAPABILITY_EXECUTION'",
    replacement: "grant.use_kind !== 'GLOBAL_SEARCH'",
    compiled: true,
    suite: 'src/modules/action/action-acceptance.test.ts',
    testNamePattern: 'serializes twenty identical HTTP goals and tasks',
    failurePattern: /Tests\s+1 failed/u,
  },
]);
