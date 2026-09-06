export const mutations = [
  {
    name: 'DisplayCache latest accepts a record bound to another lookup identity',
    target: 'apps/control-center/src/display-cache/indexed-display-cache.ts',
    search:
      '  return (\n' +
      "    (typeof candidate.cacheKey === 'string' && candidate.cacheKey !== cacheKey) ||\n" +
      "    (typeof candidate.lookupKey === 'string' && candidate.lookupKey !== lookupKey)\n" +
      '  );',
    replacement: '  return false;',
    package: '@sapilume/control-center',
    suite: 'src/display-cache/indexed-display-cache.test.ts',
    testNamePattern: 'fails closed and removes only a stale latest pointer when its record identity is missing or mismatched',
  },
  {
    name: 'in-memory DisplayCache leaves a latest pointer whose record is missing',
    target: 'apps/control-center/src/display-cache/indexed-display-cache.ts',
    search:
      '    if (record === undefined || latestPointerMismatches(record, lookupKey, cacheKey)) {\n' +
      '      this.latestEntries.delete(lookupKey);\n' +
      '      return null;\n' +
      '    }',
    replacement:
      '    if (record === undefined) return null;\n' +
      '    if (latestPointerMismatches(record, lookupKey, cacheKey)) {\n' +
      '      this.latestEntries.delete(lookupKey);\n' +
      '      return null;\n' +
      '    }',
    package: '@sapilume/control-center',
    suite: 'src/display-cache/indexed-display-cache.test.ts',
    testNamePattern: 'fails closed and removes only a stale latest pointer when its record identity is missing or mismatched',
  },
  {
    name: 'IndexedDB DisplayCache latest cannot remove a stale pointer atomically',
    target: 'apps/control-center/src/display-cache/indexed-display-cache.ts',
    search: "      const transaction = db.transaction([CACHE_LATEST_STORE, CACHE_STORE], 'readwrite');",
    replacement: "      const transaction = db.transaction([CACHE_LATEST_STORE, CACHE_STORE], 'readonly');",
    package: '@sapilume/core',
    suite: 'src/architecture/p2-platform-owner-boundaries.test.ts',
    testNamePattern: 'binds every DisplayCache latest pointer to the requested lookup identity',
  },
  {
    name: 'IndexedDB DisplayCache latest keeps a pointer after detecting a mismatched record',
    target: 'apps/control-center/src/display-cache/indexed-display-cache.ts',
    search: '            latest.delete(lookupKey);\n            return;\n          }\n          match = candidate;',
    replacement: '            return;\n          }\n          match = candidate;',
    package: '@sapilume/core',
    suite: 'src/architecture/p2-platform-owner-boundaries.test.ts',
    testNamePattern: 'binds every DisplayCache latest pointer to the requested lookup identity',
  },
];
