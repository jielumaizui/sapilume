export const DENOMINATOR_PLATFORM_MUTATIONS = Object.freeze([
  {
    order: 44,
    mutation: ['macOS-real contract test omitted', 'package.json', ' scripts/macos-real-scope.test.mjs', ''],
  },
  {
    order: 143,
    mutation: [
      'canonical lifecycle owner denominator omitted',
      'scripts/p2-lifecycle-gate.mjs',
      "  'src/composition/core-stack-lifecycle.test.ts',\n  'src/composition/online-backup-restore.test.ts',\n",
      '',
    ],
  },
  {
    order: 144,
    mutation: ['portable export recovery denominator omitted', 'scripts/p2-portable-gate.mjs', "  'src/composition/portable-archive-recovery.test.ts',\n", ''],
  },
  {
    order: 107,
    mutation: ['platform performance omitted', 'package.json', ' && pnpm test:performance:p2-platform-reliability', ''],
  },
  {
    order: 108,
    mutation: ['portable performance child omitted', 'scripts/p2-platform-reliability-gate.mjs', "'p2-portable-gate.mjs',", ''],
  },
  {
    order: 109,
    mutation: ['lifecycle performance child omitted', 'scripts/p2-platform-reliability-gate.mjs', "'p2-lifecycle-gate.mjs',", ''],
  },
  {
    order: 110,
    mutation: ['restore performance child omitted', 'scripts/p2-platform-reliability-gate.mjs', "'p2-restore-gate.mjs',", ''],
  },
  {
    order: 111,
    mutation: ['package performance child omitted', 'scripts/p2-platform-reliability-gate.mjs', "'p2-package-gate.mjs',", ''],
  },
  {
    order: 112,
    mutation: ['diagnostics performance child omitted', 'scripts/p2-platform-reliability-gate.mjs', "'p2-diagnostics-gate.mjs'", ''],
  },
  {
    order: 113,
    mutation: [
      'platform CLI tests regain file concurrency',
      'scripts/p2-platform-reliability-gate.mjs',
      "runtime.checked('--test', '--test-concurrency=1', ...PLATFORM_TESTS)",
      "runtime.checked('--test', ...PLATFORM_TESTS)",
    ],
  },
  {
    order: 114,
    mutation: [
      'portable toolchain tests regain file concurrency',
      'scripts/p2-portable-gate.mjs',
      "checked('--test', '--test-concurrency=1', ...TOOLCHAIN_TEST_FILES)",
      "checked('--test', ...TOOLCHAIN_TEST_FILES)",
    ],
  },
  {
    order: 115,
    mutation: ['platform closure omitted', 'scripts/p2-06-local-gate.mjs', "['check:p2-platform-reliability'],", ''],
  },
]);
