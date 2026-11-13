export const mutations = [
  {
    name: 'DisplayCache current response abandons a stale-condition recovery',
    target: 'apps/control-center/src/display-cache/read-model-cache.ts',
    search: '  if (await displayCache.write(key, response, initialVersion, signal)) return;',
    replacement: '  if (!(await displayCache.write(key, response, initialVersion, signal))) return;',
    package: '@sapilume/control-center',
    suite: 'src/display-cache/read-model-cache.test.ts',
    testNamePattern: 'reconciles a stale condition once before storing the still-current response',
  },
  {
    name: 'DisplayCache write fabricates a stored outcome after a condition rejection',
    target: 'apps/control-center/src/display-cache/indexed-display-cache.ts',
    search: '    return stored;',
    replacement: '    return true;',
    package: '@sapilume/control-center',
    suite: 'src/display-cache/indexed-display-cache.test.ts',
    testNamePattern: 'rejects a delayed old-generation write without deleting the adopted generation',
  },
  {
    name: 'DisplayCache stale-condition recovery crosses confirmed session identity',
    target: 'apps/control-center/src/display-cache/read-model-cache.ts',
    search: 'sessionIdentity(confirmed) !== sessionIdentity(session) ||',
    replacement: 'false ||',
    package: '@sapilume/control-center',
    suite: 'src/display-cache/read-model-cache.test.ts',
    testNamePattern: 'does not retry after the confirmed (installation|user) changes|does not write across a confirmed session rotation',
  },
  {
    name: 'DisplayCache confirmation replaces the pre-request token with a later version',
    target: 'apps/control-center/src/display-cache/read-model-cache.ts',
    search:
      '  const version = await displayCache.version(signal).catch(() => null);\n  signal?.throwIfAborted();\n  const confirmed = await systemClient.loadSession();',
    replacement:
      '  const confirmed = await systemClient.loadSession();\n  signal?.throwIfAborted();\n  const version = await displayCache.version(signal).catch(() => null);',
    package: '@sapilume/control-center',
    suite: 'src/display-cache/read-model-cache.test.ts',
    testNamePattern: 'captures the confirmation version before the read network request',
  },
  {
    name: 'DisplayCache read resurrects a record deleted before its access touch',
    target: 'apps/control-center/src/display-cache/indexed-display-cache.ts',
    search:
      '    const touched = await this.backend.touch<T>(cacheKey, nowMs, signal);\n' +
      '    signal?.throwIfAborted();\n' +
      '    if (touched === null) return null;\n' +
      '    if (!isDisplayCacheRecord(touched) || touched.expiresAtMs <= nowMs || displayCacheKey(touched.key) !== cacheKey) {\n' +
      '      await this.backend.delete([cacheKey], signal);\n' +
      '      signal?.throwIfAborted();\n' +
      '      return null;\n' +
      '    }\n' +
      '    return touched;',
    replacement:
      '    const accessed = { ...record, lastAccessedAtMs: nowMs };\n' +
      '    await this.backend.put(accessed, await this.backend.version(signal), signal);\n' +
      '    signal?.throwIfAborted();\n' +
      '    return accessed;',
    package: '@sapilume/control-center',
    suite: 'src/display-cache/indexed-display-cache.test.ts',
    testNamePattern: 'does not resurrect a record when purge commits between read and its access touch',
  },
  {
    name: 'in-memory DisplayCache accepts an obsolete session with the current version',
    target: 'apps/control-center/src/display-cache/indexed-display-cache.ts',
    search: '    if (conditionVersion(this.condition) !== expectedVersion || !conditionAccepts(this.condition, record.key)) return false;',
    replacement: '    if (conditionVersion(this.condition) !== expectedVersion) return false;',
    package: '@sapilume/control-center',
    suite: 'src/display-cache/indexed-display-cache.test.ts',
    testNamePattern: 'isolates session rotation even when all read-model generation numbers repeat',
  },
  {
    name: 'IndexedDB DisplayCache ignores its persisted generation adoption condition',
    target: 'apps/control-center/src/display-cache/indexed-display-cache.ts',
    search: '          if (!conditionAccepts(persistedCondition as DisplayCacheCondition, record.key)) return;',
    replacement: '',
    package: '@sapilume/core',
    suite: 'src/architecture/p2-platform-owner-boundaries.test.ts',
    testNamePattern: 'keeps DisplayCache generation adoption and physical cleanup inside one storage owner',
  },
  {
    name: 'DisplayCache reconcile does not publish the adopted generation to storage',
    target: 'apps/control-center/src/display-cache/indexed-display-cache.ts',
    search: '    const adoptedVersion = await this.backend.reconcile(installation, userId, sessionId, descriptors, nowMs, expectedVersion, signal);',
    replacement: '    const adoptedVersion = expectedVersion;',
    package: '@sapilume/core',
    suite: 'src/architecture/p2-platform-owner-boundaries.test.ts',
    testNamePattern: 'keeps DisplayCache generation adoption and physical cleanup inside one storage owner',
  },
  {
    name: 'DisplayCache memory adoption accepts a superseded request version',
    target: 'apps/control-center/src/display-cache/indexed-display-cache.ts',
    search: '    if (conditionVersion(this.condition) !== expectedVersion) return null;',
    replacement: '',
    package: '@sapilume/control-center',
    suite: 'src/display-cache/indexed-display-cache.test.ts',
    testNamePattern: 'rejects an old condition after another request adopts a complete newer snapshot',
  },
  {
    name: 'IndexedDB condition adoption ignores its transaction version',
    target: 'apps/control-center/src/display-cache/indexed-display-cache.ts',
    search: '          if (conditionVersion(request.result) !== expectedVersion) return;',
    replacement: '',
    package: '@sapilume/core',
    suite: 'src/architecture/p2-platform-owner-boundaries.test.ts',
    testNamePattern: 'keeps DisplayCache generation adoption and physical cleanup inside one storage owner',
  },
  {
    name: 'DisplayCache purge returns without invoking the atomic storage owner',
    target: 'apps/control-center/src/display-cache/indexed-display-cache.ts',
    search: '    await this.backend.purge(input);',
    replacement: '    await Promise.resolve(input);',
    package: '@sapilume/core',
    suite: 'src/architecture/p2-platform-owner-boundaries.test.ts',
    testNamePattern: 'keeps DisplayCache generation adoption and physical cleanup inside one storage owner',
  },
];
