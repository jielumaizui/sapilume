export const mutations = [
  {
    name: 'file preparation waits after cheap spans without exhausting its work slice',
    target: 'apps/core/src/modules/source-evidence/source-file-commit-service.ts',
    search: 'performance.now() - sliceStartedAt >= SPAN_PREPARATION_SLICE_MS',
    replacement: 'true',
    suite: 'src/adapters/sqlite/global-source-evidence.test.ts',
    testNamePattern: 'prepares cheap file spans without fixed-count timer waits',
  },
  {
    name: 'file preparation never yields after exhausting its work slice',
    target: 'apps/core/src/modules/source-evidence/source-file-commit-service.ts',
    search: 'performance.now() - sliceStartedAt >= SPAN_PREPARATION_SLICE_MS',
    replacement: 'false',
    suite: 'src/adapters/sqlite/global-source-evidence.test.ts',
    testNamePattern: 'yields during expensive file preparation before reaching a span-count batch',
  },
];
