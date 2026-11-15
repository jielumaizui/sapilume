const posixMutations =
  process.platform === 'win32'
    ? []
    : [
        {
          name: 'POSIX Codex probe rejects unsupported operating systems',
          target: 'apps/core/src/adapters/codex/platform/posix-codex-probe.ts',
          search: "  if (process.platform === 'darwin' || process.platform === 'linux') return process.platform;",
          replacement: '  return process.platform;',
          suite: 'src/adapters/codex/platform/posix-codex-probe.test.ts',
          expectedFailureTestPattern: 'fails closed instead of treating an unknown operating system as Linux',
        },
      ];

export const mutations = [
  ...(process.platform === 'win32'
    ? [
        {
          name: 'Windows Core passes its managed layout to the rebuilt stack',
          target: 'apps/core/src/composition/root.ts',
          search: 'managedInstallLayout: options.managedInstallLayout,',
          replacement: 'managedInstallLayout: undefined,',
          suite: 'src/composition/root-agent-adapter-composition.test.ts',
          testNamePattern: 'uses the managed layout through the default Codex',
        },
        {
          name: 'Windows database stack passes managed paths to Agent adapters',
          target: 'apps/core/src/composition/core-stack.ts',
          search: 'managedInstallLayout: deps.managedInstallLayout,',
          replacement: 'managedInstallLayout: undefined,',
          suite: 'src/composition/root-agent-adapter-composition.test.ts',
          testNamePattern: 'uses the managed layout through the default Codex',
        },
      ]
    : []),
  ...(process.platform === 'win32'
    ? ['cline', 'hermes', 'opencode'].map((agent) => ({
        name: `Windows ${agent} catalog default requires a supported version`,
        target: `apps/core/src/adapters/${agent}/${agent}-agent-adapter.ts`,
        search:
          agent === 'cline' ? 'stableVersionAtLeast(detection.cli.version, CLINE_COMPATIBILITY_POLICY.minSupportedVersion)' : "process.platform !== 'win32' ||",
        replacement: agent === 'cline' ? 'true' : 'true ||',
        suite: 'src/composition/root-agent-adapter-composition.test.ts',
        testNamePattern: 'uses native Agent version policies for Windows catalog defaults',
      }))
    : []),
  ...(process.platform === 'win32'
    ? [
        {
          name: 'Windows openclaw catalog default requires a supported version',
          target: 'apps/core/src/adapters/openclaw/openclaw-platform-composition.ts',
          search: '    requireSupportedVersionForDefaultPreference: true,',
          replacement: '    requireSupportedVersionForDefaultPreference: false,',
          suite: 'src/composition/root-agent-adapter-composition.test.ts',
          testNamePattern: 'uses native Agent version policies for Windows catalog defaults',
        },
      ]
    : []),
  ...(process.platform === 'win32'
    ? [
        {
          name: 'Agent binding revalidates installation after credential await',
          target: 'apps/core/src/adapters/agent-connector/agent-connector-binding.ts',
          search: '!this.matchesExpectedInstallation(request.connectorInstallationId) ||',
          replacement: 'false ||',
          suite: 'src/adapters/agent-connector/agent-connector-binding.integration.test.ts',
          expectedFailureTestPattern: 'revalidates binding observation after credential .*: installation',
        },
      ]
    : []),
  {
    name: 'Agent catalog duplicate descriptor rejection',
    target: 'apps/core/src/modules/user-control/agent-catalog.ts',
    search: '    if (byType.has(descriptor.agentType)) {',
    replacement: '    if (false) {',
    suite: 'src/modules/user-control/agent-catalog.test.ts',
    expectedFailureTestPattern: 'rejects malformed and duplicate descriptors at the one catalog owner',
  },
  {
    name: 'Agent catalog duplicate evidence tuple rejection',
    target: 'apps/core/src/modules/user-control/agent-catalog.ts',
    search: '        if (evidence.has(identity)) {',
    replacement: '        if (false) {',
    suite: 'src/modules/user-control/agent-catalog.test.ts',
    expectedFailureTestPattern: 'rejects duplicate surfaces and duplicate version-bound evidence tuples',
  },
  {
    name: 'Agent catalog pins the Codex product evidence version',
    target: 'apps/core/src/modules/user-control/agent-catalog.ts',
    search: "      ...exactEvidence('0.147.0', 'IMPLEMENTED_VERIFICATION_PENDING', MACOS, [",
    replacement: "      ...exactEvidence('0.147.1', 'IMPLEMENTED_VERIFICATION_PENDING', MACOS, [",
    suite: 'src/modules/user-control/agent-catalog.test.ts',
    expectedFailureTestPattern: 'pins the current product, surface and version denominator exactly',
  },
  {
    name: 'Agent registry rejects a provider on an undeclared surface',
    target: 'apps/core/src/gateway/local-agent-gateway/agent-provider-registry.ts',
    search: '      if (supportedSurface === undefined) {',
    replacement: '      if (false) {',
    suite: 'src/modules/user-control/agent-catalog.test.ts',
    expectedFailureTestPattern:
      'registers only real providers, rejects unknown/duplicate providers, and accepts a future provider without changing registry code',
  },
  {
    name: 'Agent registry rejects an adapter contract without capability evidence',
    target: 'apps/core/src/gateway/local-agent-gateway/agent-provider-registry.ts',
    search: '      if (!supportedSurface.evidence.some(({ contractVersion }) => contractVersion === descriptor.contractVersion)) {',
    replacement: '      if (false) {',
    suite: 'src/modules/user-control/agent-catalog.test.ts',
    expectedFailureTestPattern:
      'registers only real providers, rejects unknown/duplicate providers, and accepts a future provider without changing registry code',
  },
  {
    name: 'Agent registry propagates its validated catalog',
    target: 'apps/core/src/gateway/local-agent-gateway/agent-provider-registry.ts',
    search: '    return this.catalog.list();',
    replacement: '    return SUPPORTED_AGENT_CATALOG.list();',
    suite: 'src/adapters/codex/codex-agent-catalog.integration.test.ts',
    expectedFailureTestPattern: 'composes a future catalog provider through the real UserControl and directory path',
  },
  {
    name: 'Root composition retains every evidenced Agent adapter',
    target: 'apps/core/src/composition/core-agent-gateway-composition.ts',
    search: '        clineAdapter,\n',
    replacement: '',
    suite: 'src/composition/root-agent-adapter-composition.test.ts',
    expectedFailureTestPattern:
      'composes the registered providers on supported platforms|registers Cline|^(?:root Agent adapter com' +
      'position uses the managed layout through the default Codex, Claude, OpenCode and Cline adapter stack|root Agen' +
      't adapter composition uses native Agent version policies for Windows catalog defaults: supported|root Agent ad' +
      'apter composition uses native Agent version policies for Windows catalog defaults: unsupported|root Agent adap' +
      'ter composition uses native Agent version policies for Windows catalog defaults: missing)$|' +
      '^root Agent adapter composition uses Cline minimum version for catalog defaults on supported platforms: (?:supported|unsupported|missing)$',
  },
  ...(process.platform === 'darwin' || process.platform === 'win32'
    ? [
        {
          name: 'Root composition registers WorkBuddy on each supported desktop platform',
          target: 'apps/core/src/composition/core-agent-gateway-composition.ts',
          search: "        ...(process.platform === 'darwin' || process.platform === 'win32' ? [workBuddyAdapter] : []),\n",
          replacement: '',
          suite: 'src/composition/root-agent-adapter-composition.test.ts',
          testNamePattern: 'composes the registered providers on supported platforms',
        },
      ]
    : []),
  {
    name: 'Cross-Agent source deletion rejects an accepted original-read replay',
    target: 'apps/core/src/adapters/agent-connector/agent-connector-ingress.ts',
    search: "    if (!facts.available) return { ...base, deletionGeneration: facts.deletionGeneration, outcome: 'STALE_AGENT_SESSION' };",
    replacement: '    void facts.available;',
    suite: 'src/composition/root-agent-adapter-composition.test.ts',
    expectedFailureTestPattern: 'keeps two provider ports scoped through Context revocation and Source deletion',
  },
  {
    name: 'UserControl rejects registration outside the active catalog',
    target: 'apps/core/src/modules/user-control/user-control.ts',
    search: '    if (this.agentCatalog.descriptor(agentType) === null) {',
    replacement: '    if (false) {',
    suite: 'src/modules/user-control/agent-registration.integration.test.ts',
    expectedFailureTestPattern: 'rejects an open identifier that is not in the current build catalog',
  },
  {
    name: 'AgentRuntime RunStop result stays provider-neutral',
    target: 'apps/core/src/modules/agent-runtime/agent-run-controls.ts',
    search: 'This Agent connector observes run boundaries but cannot interrupt active work.',
    replacement: 'The Codex connector observes run boundaries but cannot interrupt active work.',
    suite: 'src/adapters/sqlite/global-agent-runtime.test.ts',
    expectedFailureTestPattern:
      'keeps user end, native terminal, stop, and suggestion dismissals as separate controls|^(?:global AgentRuntime ' +
      'repository keeps more than the Control Center page size as history while detaching retired sessions)$',
  },
  {
    name: 'Retained uninstall excludes already revoked Agent bindings',
    target: 'apps/core/src/adapters/sqlite/retained-uninstall-repository.ts',
    search: "         WHERE status = 'active'",
    replacement: '',
    suite: 'src/adapters/sqlite/retained-uninstall-repository.test.ts',
    expectedFailureTestPattern: 'revokes every model and active binding and enqueues each owned credential atomically',
  },
  {
    name: 'Retained uninstall keeps Agent binding cleanup ownership distinct',
    target: 'apps/core/src/adapters/sqlite/retained-uninstall-repository.ts',
    search: "ownerKind: 'AGENT_BINDING' as const,",
    replacement: "ownerKind: 'MODEL_PROFILE' as const,",
    suite: 'src/adapters/sqlite/retained-uninstall-repository.test.ts',
    expectedFailureTestPattern: 'revokes every model and active binding and enqueues each owned credential atomically',
  },
  {
    name: 'Browser Agent directory excludes adapter-private support identities',
    target: 'apps/core/src/gateway/local-agent-gateway/agent-catalog-service.ts',
    search: '          adapter: agentAdapterIdentity(adapter),',
    replacement: '          adapter,',
    suite: 'src/adapters/codex/codex-agent-catalog.integration.test.ts',
    expectedFailureTestPattern: 'composes a future catalog provider through the real UserControl and directory path',
  },
  {
    name: 'Needs Attention complete connector-gap count excludes dismissed issues',
    target: 'apps/core/src/support/needs-attention.ts',
    search: "       WHERE issue.code=? AND issue.state='open' AND issue.active_from_ms <= ?`,",
    replacement: '       WHERE issue.code=? AND issue.active_from_ms <= ?`,',
    suite: 'src/support/needs-attention.test.ts',
    expectedFailureTestPattern: 'counts selected open issues across the complete projection, not one page',
  },
  ...posixMutations,
  {
    name: 'Agent permission display uses canonical DataLifecycle coverage',
    target: 'apps/control-center/src/features/agents/agent-presentation.ts',
    search: "      grant.state === 'granted' && dataUseGrantCovers(useKind, grant.scope, request))",
    replacement: "      grant.state === 'granted')",
    package: '@sapilume/control-center',
    suite: 'src/features/agents/agent-presentation.test.ts',
    expectedFailureTestPattern: 'uses DataLifecycle coverage semantics instead of treating every grant as Agent permission',
  },
  {
    name: 'Agent gap display consumes the complete backend projection',
    target: 'apps/control-center/src/features/agents/AgentInspectorContent.tsx',
    search: '  const gaps = provider.openGapCount;',
    replacement: '  const gaps = 0;',
    package: '@sapilume/control-center',
    suite: 'src/features/agents/AgentInspectorContent.test.tsx',
    expectedFailureTestPattern:
      'renders disabled, repair, native-surface and granted-permission states truthfully|^(?:AgentInspectorContent re' +
      'nders adapter-owned integration and configuration truth)$',
  },
  {
    name: 'Agent evidence display never substitutes an adapter claim for catalog evidence',
    target: 'apps/control-center/src/features/agents/agent-presentation.ts',
    search: '      const contractVersion = evidence.contractVersion;',
    replacement: '      const contractVersion = agent.provider?.adapter.contractVersion ?? evidence.contractVersion;',
    package: '@sapilume/control-center',
    suite: 'src/features/agents/agent-presentation.test.ts',
    expectedFailureTestPattern: 'renders only typed catalog evidence without substituting provider claims',
  },
  {
    name: 'Cline SessionShutdown invalid shape is not a silent success',
    target: 'apps/cline-connector/src/plugin.ts',
    search:
      "    gap(environment, 'SESSION_ENDED', new Error('Cline SessionShutdown payload is not an object'), 'CLINE_SESSION_SHUTDOWN_INVALID');\n    return 'GAP_RECORDED';",
    replacement: "    return 'SESSION_ENDED';",
    package: '@sapilume/cline-connector',
    suite: 'src/plugin.test.ts',
    testNamePattern: 'invalid SessionShutdown shape',
  },
  {
    name: 'Cline SessionShutdown hook propagates its bounded failure outcome',
    target: 'apps/core/src/adapters/cline/cline-plugin-definition.ts',
    search: '    \'    if (outcome !== "SESSION_ENDED") process.exitCode = 1;\',',
    replacement: "    '',",
    suite: 'src/adapters/cline/cline-plugin-installer.test.ts',
    testNamePattern: 'owns the exact plugin',
  },
  {
    name: 'Agents directory per-owner coverage threshold is active',
    target: 'apps/control-center/vitest.config.ts',
    search: `'src/features/agents/AgentsPage.tsx': {
          statements: 75,`,
    replacement: `'src/features/agents/AgentsPage.tsx': {
          statements: 101,`,
    package: '@sapilume/control-center',
    suite: null,
    coverage: true,
    expectedFailureKind: 'COVERAGE_THRESHOLD',
    failurePattern: /Coverage for statements .*AgentsPage\.tsx.*threshold/u,
  },
  {
    name: 'Agent inspector per-owner coverage threshold is active',
    target: 'apps/control-center/vitest.config.ts',
    search: `'src/features/agents/AgentInspectorContent.tsx': {
          statements: 80,`,
    replacement: `'src/features/agents/AgentInspectorContent.tsx': {
          statements: 101,`,
    package: '@sapilume/control-center',
    suite: null,
    coverage: true,
    expectedFailureKind: 'COVERAGE_THRESHOLD',
    failurePattern: /Coverage for statements .*AgentInspectorContent\.tsx.*threshold/u,
  },
];
