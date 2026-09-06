export const mutations = [
  {
    name: 'lifecycle store authenticates its exact payload bytes',
    target: 'apps/core/src/composition/installation-lifecycle-store.ts',
    search: "  if (sha256(payloadBytes) !== parsed.data.payloadSha256) throw invalid('payload digest does not match exact SCJ1 bytes');",
    replacement: "  if (false) throw invalid('payload digest does not match exact SCJ1 bytes');",
    suite: 'src/composition/installation-lifecycle-store.test.ts',
  },
  {
    name: 'lifecycle store rejects a stale CAS revision',
    target: 'apps/core/src/composition/installation-lifecycle-store.ts',
    search: `  compareAndSwap(
    expectedRevision: number,
    baton: InstallationLifecycleLockBaton,
    update: (current: CurrentInstallationLifecyclePayload) => unknown,
  ): CurrentInstallationLifecyclePayload {
    this.requireBaton(baton);
    const current = this.read();
    if (current === null || current.launcherControl.storeRevision !== expectedRevision) {`,
    replacement: `  compareAndSwap(
    expectedRevision: number,
    baton: InstallationLifecycleLockBaton,
    update: (current: CurrentInstallationLifecyclePayload) => unknown,
  ): CurrentInstallationLifecyclePayload {
    this.requireBaton(baton);
    const current = this.read();
    if (current === null || false) {`,
    suite: 'src/composition/installation-lifecycle-store.test.ts',
  },
  {
    name: 'lifecycle store advances a CAS exactly once',
    target: 'apps/core/src/composition/installation-lifecycle-store.ts',
    search: "    if (next.launcherControl.storeRevision !== expectedRevision + 1) throw invalid('CAS must advance store revision exactly once');",
    replacement: "    if (next.launcherControl.storeRevision < expectedRevision) throw invalid('CAS must advance store revision exactly once');",
    suite: 'src/composition/installation-lifecycle-store.test.ts',
  },
  {
    name: 'stable launcher cannot bypass a closed application barrier',
    target: 'apps/core/src/composition/stable-launcher-store.ts',
    search: "      : { action: 'BARRIER_CLOSED_NO_ACTIVATION' };",
    replacement: "      : { action: 'START_ACTIVE', pair: state.activePair };",
    suite: 'src/composition/stable-launcher-store.test.ts',
  },
  {
    name: 'public CLI cannot restore the legacy unmanaged serve entrypoint',
    target: 'apps/core/src/main.ts',
    search: "  const commands = ['open', 'doctor', 'restore', 'install', 'repair', 'uninstall', 'reset'] as const;",
    replacement: "  const commands = ['serve', 'open', 'doctor', 'restore', 'install', 'repair', 'uninstall', 'reset'] as const;",
    suite: 'src/architecture/p2-platform-owner-boundaries.test.ts',
  },
  {
    name: 'managed Agent bridges discover runtime only from lifecycle control',
    target: 'apps/core/src/composition/production-lifecycle-external-effects.ts',
    search: "join(input.layout.controlRoot, 'runtime')",
    replacement: '_context.pair.dataDir',
    suite: 'src/architecture/p2-platform-owner-boundaries.test.ts',
  },
  {
    name: 'Windows bridge default runtime root is lifecycle-owned',
    target: 'packages/agent-connector-bridge/src/core-client.ts',
    search: "    return win32.join(base, 'Sapilume', 'control', 'runtime');",
    replacement: "    return win32.join(base, 'Sapilume');",
    suite: 'src/core-client.windows-credential.test.ts',
    package: '@sapilume/agent-connector-bridge',
  },
  {
    name: 'offline restore shares the lifecycle arbitration owner',
    target: 'apps/core/src/composition/offline-restore.ts',
    search: "import { acquireInstallationLifecycleLock } from './installation-lifecycle-lock.js';",
    replacement: "import { acquireInstallationLifecycleLock as acquireCoreInstanceLock } from './installation-lifecycle-lock.js';",
    suite: 'src/architecture/p2-platform-owner-boundaries.test.ts',
  },
  {
    name: 'Codex binding account follows stable installation identity',
    target: 'apps/codex-connector/src/mcp-main.ts',
    search: 'readConnectorRuntimeDescriptor(dataDir).installationId',
    replacement: 'dataDir',
    suite: 'src/architecture/p2-platform-owner-boundaries.test.ts',
  },
  {
    name: 'application admission lease survives the complete onSend chain',
    target: 'apps/core/src/adapters/loopback-http/application-admission.ts',
    search: "  input.app.addHook('onResponse', async (request) => {",
    replacement:
      "  input.app.addHook('onSend', async (request, _reply, payload) => {\n    release(request);\n    return payload;\n  });\n  input.app.addHook('onResponse', async (request) => {",
    suite: 'src/adapters/loopback-http/application-admission.test.ts',
  },
  {
    name: 'INSTALL source state has one action-plan owner',
    target: 'apps/core/src/composition/lifecycle-install-artifact.ts',
    search: '      installMode: input.installMode,\n      targetPair: input.prepared.pair,',
    replacement: '      installMode: input.installMode,\n      sourceStateRef: input.sourceStateRef,\n      targetPair: input.prepared.pair,',
    suite: 'src/composition/installation-lifecycle-coordinator.test.ts',
  },
  {
    name: 'UNINSTALL retained state has one action-plan owner',
    target: 'apps/core/src/composition/installation-lifecycle-retained-uninstall.ts',
    search: "      schema: 'UNINSTALL_FACTS_V1', operationId: operation.operationId, uninstallMode: 'RETAIN_DATA',\n      deletionPlanRef:",
    replacement:
      "      schema: 'UNINSTALL_FACTS_V1', operationId: operation.operationId, uninstallMode: 'RETAIN_DATA',\n      retainedSnapshot: retainedState,\n      deletionPlanRef:",
    suite: 'src/composition/installation-lifecycle-coordinator.test.ts',
  },
  {
    name: 'interrupted install restores a missing native service registration',
    target: 'apps/core/src/composition/installation-lifecycle-coordinator.ts',
    search: '    else if (await this.dependencies.launcher.isLoaded()) await this.dependencies.launcher.kickstart();',
    replacement: '    else if (true) await this.dependencies.launcher.kickstart();',
    suite: 'src/composition/installation-lifecycle-coordinator.test.ts',
  },
  {
    name: 'install artifact preserves pre-existing external effects',
    target: 'apps/core/src/composition/installation-lifecycle-coordinator.ts',
    search: '    const effectApplyPlan = await this.dependencies.externalEffects.prepareApply(plannedEffects, context);',
    replacement: "    const effectApplyPlan = plannedEffects.map((effect) => ({ effect, disposition: 'REGISTER' as const }));",
    suite: 'src/composition/installation-lifecycle-external-effect-rollback.test.ts',
  },
  {
    name: 'external effect apply failure reverse-cleans its acquired prefix',
    target: 'apps/core/src/composition/lifecycle-external-effects.ts',
    search: '        const cleanupFailures = await this.removeAll(created, context);',
    replacement: '        const cleanupFailures: readonly unknown[] = [];',
    suite: 'src/composition/lifecycle-external-effects.test.ts',
  },
  {
    name: 'external effect cleanup attempts every acquired owner',
    target: 'apps/core/src/composition/lifecycle-external-effects.ts',
    search: '        failures.push(error);',
    replacement: '        throw error;',
    suite: 'src/composition/lifecycle-external-effects.test.ts',
  },
  {
    name: 'install rollback never removes preserved external effects',
    target: 'apps/core/src/composition/installation-lifecycle-install-rollback.ts',
    search: "        .filter(({ disposition }) => disposition === 'REGISTER')\n        .map(({ effect }) => effect);",
    replacement: '        .map(({ effect }) => effect);',
    suite: 'src/composition/installation-lifecycle-external-effect-rollback.test.ts',
  },
  {
    name: 'lifecycle focused gate cannot fall back to PATH Node',
    target: 'package.json',
    search: '"test:p2-lifecycle": "node scripts/p2-lifecycle-gate.mjs test",',
    replacement: '"test:p2-lifecycle": "pnpm --filter @sapilume/core exec vitest run",',
    suite: 'src/architecture/p2-platform-owner-boundaries.test.ts',
  },
  {
    name: 'lifecycle performance gate cannot fall back to PATH Node',
    target: 'package.json',
    search: '"test:performance:p2-lifecycle": "node scripts/p2-lifecycle-gate.mjs performance",',
    replacement:
      '"test:performance:p2-lifecycle": "pnpm --filter @sapilume/core exec vitest run --config vitest.performance.config.ts performance/p2-installation-lifecycle.test.ts",',
    suite: 'src/architecture/p2-platform-owner-boundaries.test.ts',
  },
  {
    name: 'portable restore focused gate cannot fall back to PATH Node',
    target: 'package.json',
    search: '"test:p2-restore": "node scripts/p2-restore-gate.mjs test",',
    replacement: '"test:p2-restore": "pnpm --filter @sapilume/core exec vitest run",',
    suite: 'src/architecture/p2-platform-owner-boundaries.test.ts',
  },
];
