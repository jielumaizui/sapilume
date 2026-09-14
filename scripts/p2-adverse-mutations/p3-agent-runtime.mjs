export const mutations = [
  {
    name: 'P3 Context final commit rechecks the exact current grant',
    target: 'apps/core/src/adapters/sqlite/context-repository.ts',
    search: "       WHERE use_kind = 'CONTEXT_DELIVERY' AND state = 'granted'\n",
    replacement: "       WHERE use_kind = 'CONTEXT_DELIVERY' AND 1 = 1\n",
    suite: 'src/modules/context/global-context.test.ts',
    testNamePattern: 'rejects a prepared Pack at the final Context owner check when the exact grant is revoked',
  },
  {
    name: 'P3 Run tombstone blocks late native recreation',
    target: 'apps/core/src/composition/core-stack.ts',
    search: '    (runKey) => dataLifecycle.agentRunDeletionBarrier(runKey) !== null,',
    replacement: '    () => false,',
    suite: 'src/adapters/loopback-http/agent-runtime-routes.test.ts',
    testNamePattern: 'reads a bounded Run history and deletes through the DL tombstone before blocking late recreation',
  },
  {
    name: 'P3 Context replay requires the exact native turn',
    target: 'apps/core/src/adapters/agent-connector/agent-connector-context-exchange.ts',
    search: '      record.nativeTurnId !== request.nativeTurnId ||',
    replacement: '      false ||',
    suite: 'src/adapters/agent-connector/agent-connector-binding.integration.test.ts',
    testNamePattern: 'never replays a frozen Context pack after its Context grant is revoked',
  },
  {
    name: 'P3 Context deadline rolls back a Pack written before Run settlement',
    target: 'apps/core/src/modules/context/context.ts',
    search: `      const result = committer(current);
      this.assertBeforeDeadline(current.deadlineMs);
      return result;`,
    replacement: `      const result = committer(current);
      return result;`,
    suite: 'src/modules/context/global-context.test.ts',
    testNamePattern: 'rolls back a pack and its run commit when the cooperative deadline is crossed',
  },
];
