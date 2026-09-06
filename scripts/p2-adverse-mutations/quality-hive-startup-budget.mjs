export const mutations = [
  {
    name: 'Quality/Hive CURRENT exits before the elapsed hard gate',
    target: 'apps/core/performance/read-model-performance-runtime.ts',
    search:
      '    if (elapsedMs > budgetMs) {\n' +
      '      throw new Error(`quality evaluation starved the Hive reading surface after ${elapsedMs}ms`);\n' +
      '    }\n' +
      "    if (readiness === 'CURRENT') return;",
    replacement:
      "    if (readiness === 'CURRENT') return;\n" +
      '    if (elapsedMs > budgetMs) {\n' +
      '      throw new Error(`quality evaluation starved the Hive reading surface after ${elapsedMs}ms`);\n' +
      '    }',
    suite: 'src/architecture/p2-quality-performance-owner.test.ts',
    testNamePattern: 'rejects a CURRENT response that arrives after the elapsed budget',
  },
  {
    name: 'Quality/Hive FAILED readiness loses its explicit failure owner',
    target: 'apps/core/performance/read-model-performance-runtime.ts',
    search: "    if (readiness === 'FAILED') throw new Error('Quality/Hive readiness reported FAILED');",
    replacement: '',
    suite: 'src/architecture/p2-quality-performance-owner.test.ts',
    testNamePattern: 'preserves FAILED as a convergence failure even after the elapsed budget',
  },
  {
    name: 'Quality/Hive treats any non-failed readiness as converged',
    target: 'apps/core/performance/read-model-performance-runtime.ts',
    search: "    if (readiness === 'CURRENT') return;",
    replacement: "    if (readiness !== 'FAILED') return;",
    suite: 'src/architecture/p2-quality-performance-owner.test.ts',
    testNamePattern: 'rejects a read model that does not converge within the elapsed budget',
  },
  {
    name: 'Quality/Hive performance case bypasses the canonical startup gate',
    target: 'apps/core/performance/p2-cognition-quality.test.ts',
    search: '      await waitForHiveCurrentWithinBudget(core, HIVE_STARTUP_BUDGET_MS);',
    replacement: '      await Promise.resolve();',
    suite: 'src/architecture/p2-platform-owner-boundaries.test.ts',
    testNamePattern: 'keeps the Quality/Hive startup elapsed gate ahead of the successful exit',
  },
];
