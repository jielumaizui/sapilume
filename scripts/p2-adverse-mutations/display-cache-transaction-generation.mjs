export const mutations = [
  {
    name: 'DisplayCache current response abandons a stale-condition recovery',
    target: 'apps/control-center/src/display-cache/read-model-cache.ts',
    search: '  if (await displayCache.write(key, response)) return;',
    replacement: '  if (!(await displayCache.write(key, response))) return;',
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
    name: 'DisplayCache stale-condition recovery crosses installation identity',
    target: 'apps/control-center/src/display-cache/read-model-cache.ts',
    search: '    confirmed.installationId !== session.installationId ||',
    replacement: '    false ||',
    package: '@sapilume/control-center',
    suite: 'src/display-cache/read-model-cache.test.ts',
    testNamePattern: 'does not retry after the confirmed installation changes',
  },
  {
    name: 'DisplayCache stale-condition recovery crosses user identity',
    target: 'apps/control-center/src/display-cache/read-model-cache.ts',
    search: '    confirmed.userControl.userId !== session.userControl.userId ||',
    replacement: '    false ||',
    package: '@sapilume/control-center',
    suite: 'src/display-cache/read-model-cache.test.ts',
    testNamePattern: 'does not retry after the confirmed user changes',
  },
  {
    name: 'DisplayCache read resurrects a record deleted before its access touch',
    target: 'apps/control-center/src/display-cache/indexed-display-cache.ts',
    search:
      '    const touched = await this.backend.touch<T>(cacheKey, nowMs);\n' +
      '    if (touched === null) return null;\n' +
      '    if (!isDisplayCacheRecord(touched) || touched.expiresAtMs <= nowMs || displayCacheKey(touched.key) !== cacheKey) {\n' +
      '      await this.backend.delete([cacheKey]);\n' +
      '      return null;\n' +
      '    }\n' +
      '    return touched;',
    replacement: '    const accessed = { ...record, lastAccessedAtMs: nowMs };\n' + '    await this.backend.put(accessed);\n' + '    return accessed;',
    package: '@sapilume/control-center',
    suite: 'src/display-cache/indexed-display-cache.test.ts',
    testNamePattern: 'does not resurrect a record when purge commits between read and its access touch',
  },
  {
    name: 'in-memory DisplayCache accepts a delayed write from an obsolete generation',
    target: 'apps/control-center/src/display-cache/indexed-display-cache.ts',
    search: '    if (this.condition !== null && !conditionAccepts(this.condition, record.key)) return false;',
    replacement: '    if (false && this.condition !== null && !conditionAccepts(this.condition, record.key)) return false;',
    package: '@sapilume/control-center',
    suite: 'src/display-cache/indexed-display-cache.test.ts',
    testNamePattern: 'rejects a delayed old-generation write without deleting the adopted generation',
  },
  {
    name: 'IndexedDB DisplayCache ignores its persisted generation adoption condition',
    target: 'apps/control-center/src/display-cache/indexed-display-cache.ts',
    search:
      '        if (persistedCondition !== undefined && (!isDisplayCacheCondition(persistedCondition) || !conditionAccepts(persistedCondition, record.key))) return;',
    replacement: '        if (persistedCondition !== undefined && !isDisplayCacheCondition(persistedCondition)) return;',
    package: '@sapilume/core',
    suite: 'src/architecture/p2-platform-owner-boundaries.test.ts',
    testNamePattern: 'keeps DisplayCache generation adoption and physical cleanup inside one storage owner',
  },
  {
    name: 'DisplayCache reconcile does not publish the adopted generation to storage',
    target: 'apps/control-center/src/display-cache/indexed-display-cache.ts',
    search: '    await this.backend.reconcile(installation, userId, descriptors, nowMs);',
    replacement: '    await Promise.resolve();',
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
