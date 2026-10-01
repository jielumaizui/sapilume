import { runP2SourceAdverseMutationGate } from './p2-adverse-mutation-runner.mjs';

runP2SourceAdverseMutationGate([
  {
    name: 'P6_M04_HOST_CALLBACK_EXPOSED',
    target: 'apps/core/src/adapters/capability-runtime/quickjs-guest.ts',
    search: 'const context = runtime.newContext();',
    replacement: `const context = runtime.newContext();
      const host = context.newFunction('host', () => context.newString('HOST_CAPABILITY'));
      context.setProp(context.global, 'host', host); host.dispose();`,
    compiled: true,
    suite: 'src/adapters/capability-runtime/quickjs-runtime.test.ts',
    testNamePattern: 'exposes no process, IO, module loader, callback or network capability',
    failurePattern: /Tests\s+1 failed/u,
  },
  {
    name: 'P6_M04_GUEST_DEADLINE_REMOVED',
    target: 'apps/core/src/adapters/capability-runtime/quickjs-guest.ts',
    search: 'interrupted = performance.now() >= deadline;',
    replacement: 'interrupted = performance.now() >= deadline + 60_000;',
    compiled: true,
    suite: 'src/adapters/capability-runtime/quickjs-runtime.test.ts',
    testNamePattern: 'interrupts guest work within its two-second deadline',
    failurePattern: /Tests\s+1 failed/u,
  },
  {
    name: 'P6_M04_GUEST_OUTPUT_BOUND_REMOVED',
    target: 'apps/core/src/adapters/capability-runtime/quickjs-bootstrap.ts',
    search: "if (units > 1024 * 1024) throw 'INVALID_OUTPUT';",
    replacement: "if (units > 64 * 1024 * 1024) throw 'INVALID_OUTPUT';",
    suite: 'src/adapters/capability-runtime/quickjs-bootstrap.test.ts',
    testNamePattern: 'rejects an oversized serialization inside the actual guest',
    failurePattern: /Tests\s+1 failed/u,
  },
]);
