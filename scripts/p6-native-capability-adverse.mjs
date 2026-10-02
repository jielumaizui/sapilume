import { runP2SourceAdverseMutationGate } from './p2-adverse-mutation-runner.mjs';

runP2SourceAdverseMutationGate([
  {
    name: 'P6_M07_AGENT_REPORT_SETTLES_USER_OUTCOME',
    target: 'apps/core/src/application/native-capability-commands.ts',
    search: "if (role === 'USER')\n          this.deps.commands.reportOutcome",
    replacement: "if (role === 'USER' || role === 'AGENT_GENERATED')\n          this.deps.commands.reportOutcome",
    compiled: true,
    suite: 'src/adapters/agent-connector/agent-connector-capability-exchange.test.ts',
    testNamePattern: 'keeps captured agent reports unverified',
    failurePattern: /Tests\s+1 failed/u,
  },
  {
    name: 'P6_M07_ENDED_RUN_ACCEPTS_PENDING_REQUEST',
    target: 'apps/core/src/application/native-capability-commands.ts',
    search: "if (run.state !== 'OPEN' || run.stopObservedAtMs !== null) return 'CAPABILITY_RUN_ENDED';",
    replacement: "if (run.state === 'OPEN' && run.stopObservedAtMs !== null) return 'CAPABILITY_RUN_ENDED';",
    compiled: true,
    suite: 'src/adapters/agent-connector/agent-connector-capability-exchange.test.ts',
    testNamePattern: 'invalidates pending on end and never fabricates',
    failurePattern: /Tests\s+1 failed/u,
  },
]);
