export const mutations = [
  {
    name: 'source delete status client uses the obsolete route spelling',
    target: 'apps/control-center/src/api/sources-client.ts',
    search: "  suffix: '/delete-status',",
    replacement: "  suffix: '/deletion-status',",
    package: '@sapilume/core',
    suite: 'src/architecture/p2-platform-owner-boundaries.test.ts',
    testNamePattern: 'keeps the empty-cascade E2E observer on the canonical source delete-status route',
  },
  {
    name: 'empty cascade E2E observer uses an invented status route',
    target: 'tests/e2e/f1-cognition-loop.spec.ts',
    search: '      pathname.endsWith(SOURCE_DELETE_STATUS_ROUTE.suffix) &&',
    replacement: "      pathname.endsWith('/deletion-status') &&",
    package: '@sapilume/core',
    suite: 'src/architecture/p2-platform-owner-boundaries.test.ts',
    testNamePattern: 'keeps the empty-cascade E2E observer on the canonical source delete-status route',
  },
  {
    name: 'source deletion UI forces a second post-commit status read',
    target: 'apps/control-center/src/features/sources/SourceInspectorContent.tsx',
    search: '        const observed = await sourcesClient.sourceDeleteStatus(result.sourceId);',
    replacement:
      '        await sourcesClient.sourceDeleteStatus(result.sourceId);\n        const observed = await sourcesClient.sourceDeleteStatus(result.sourceId);',
    package: '@sapilume/core',
    suite: 'src/architecture/p2-platform-owner-boundaries.test.ts',
    testNamePattern: 'keeps the empty-cascade E2E observer on the canonical source delete-status route',
  },
];
