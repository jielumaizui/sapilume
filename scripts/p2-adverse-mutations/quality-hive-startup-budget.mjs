export const mutations = [
  ...(process.platform === 'win32'
    ? [
        {
          name: 'Windows performance child observes close from spawn',
          target: 'apps/core/performance/read-model-performance-runtime.ts',
          search: "  const closed = new Promise<void>((resolve) => child.once('close', (code) => {",
          replacement: "  const closed = new Promise<void>((resolve) => child.once('exit', (code) => {",
          suite: 'src/architecture/p2-windows-performance-child.test.ts',
          testNamePattern: 'waits past exit for close and shares repeated close calls',
        },
        {
          name: 'Windows performance child retains IPC close failure',
          target: 'apps/core/performance/read-model-performance-runtime.ts',
          search: '            failures.push(error);',
          replacement: '            void error;',
          suite: 'src/architecture/p2-windows-performance-child.test.ts',
          testNamePattern: 'retains an IPC close error',
        },
        {
          name: 'Windows RSS query keeps empty stdout invalid',
          target: 'apps/core/performance/process-memory.ts',
          search: "  if (process.platform === 'win32' && !/^\\d+$/u.test(output.trim())) throw new Error(`invalid Core RSS sample: ${output}`);",
          replacement: '',
          suite: 'src/architecture/p2-windows-process-memory.test.ts',
          testNamePattern: 'rejects invalid sample',
        },
        {
          name: 'Windows RSS query waits for close rather than exit',
          target: 'apps/core/performance/process-memory.ts',
          search: "      child.once('close', (code) => {",
          replacement: "      child.once('exit', (code) => {",
          suite: 'src/architecture/p2-windows-process-memory.test.ts',
          testNamePattern: 'waits for close and includes stdout arriving after exit',
        },
        {
          name: 'Windows failed lag startup still settles the RSS sampler',
          target: 'apps/core/performance/read-model-performance-runtime.ts',
          search: "  if (process.platform !== 'win32') await core.startLagMeasurement();",
          replacement: '  await core.startLagMeasurement();',
          suite: 'src/architecture/p2-quality-performance-owner.test.ts',
          testNamePattern: 'settles an in-flight RSS sample after lag startup fails',
        },
        {
          name: 'Windows sampler failure preserves the measurement failure',
          target: 'apps/core/performance/read-model-performance-runtime.ts',
          search: "      if (process.platform === 'win32' && measurementFailed) {",
          replacement: '      if (false) {',
          suite: 'src/architecture/p2-quality-performance-owner.test.ts',
          testNamePattern: 'settles an in-flight RSS sample after lag startup fails',
        },
      ]
    : []),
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
