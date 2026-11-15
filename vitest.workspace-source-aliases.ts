import { fileURLToPath } from 'node:url';

/**
 * Vitest must execute workspace contracts from source so a focused test is
 * independent of any stale build output. Production continues to resolve the
 * package `import` conditions to dist.
 */
export function workspaceSourceAliases(repositoryRoot: URL) {
  const source = (path: string): string => fileURLToPath(new URL(path, repositoryRoot));
  const aliases: ReadonlyArray<readonly [string, string]> = [
    ['@sapilume/contracts/agent-connector-version', 'packages/contracts/src/agent-connector-version.ts'],
    ['@sapilume/contracts/agent-connector-limits', 'packages/contracts/src/agent-connector-limits.ts'],
    ['@sapilume/contracts/agent-connector-contract', 'packages/contracts/src/agent-connector-contract.ts'],
    ['@sapilume/contracts/codex-connector-extension-contract', 'packages/contracts/src/codex-connector-extension-contract.ts'],
    ['@sapilume/contracts/claude-code-connector-extension-contract', 'packages/contracts/src/claude-code-connector-extension-contract.ts'],
    ['@sapilume/contracts/opencode-connector-extension-contract', 'packages/contracts/src/opencode-connector-extension-contract.ts'],
    ['@sapilume/contracts/hermes-connector-extension-contract', 'packages/contracts/src/hermes-connector-extension-contract.ts'],
    ['@sapilume/contracts/cline-connector-extension-contract', 'packages/contracts/src/cline-connector-extension-contract.ts'],
    ['@sapilume/contracts/openclaw-connector-extension-contract', 'packages/contracts/src/openclaw-connector-extension-contract.ts'],
    ['@sapilume/agent-connector-bridge/cline-profile-paths', 'packages/agent-connector-bridge/src/cline-profile-paths.ts'],
    ['@sapilume/agent-connector-bridge/core-client', 'packages/agent-connector-bridge/src/core-client.ts'],
    ['@sapilume/agent-connector-bridge/core-service', 'packages/agent-connector-bridge/src/core-service.ts'],
    ['@sapilume/agent-connector-bridge/macos-core-service', 'packages/agent-connector-bridge/src/macos-core-service.ts'],
    ['@sapilume/agent-connector-bridge/macos-keychain', 'packages/agent-connector-bridge/src/macos-keychain.ts'],
    ['@sapilume/agent-connector-bridge/windows-desktop', 'packages/agent-connector-bridge/src/windows-desktop.ts'],
    ['@sapilume/agent-connector-bridge/windows-core-service', 'packages/agent-connector-bridge/src/windows-core-service.ts'],
    ['@sapilume/agent-connector-bridge/gap-diagnostics', 'packages/agent-connector-bridge/src/gap-diagnostics.ts'],
    ['@sapilume/agent-connector-bridge/safe-files', 'packages/agent-connector-bridge/src/safe-files.ts'],
    ['@sapilume/agent-connector-bridge/deferred-json', 'packages/agent-connector-bridge/src/deferred-json.ts'],
    ['@sapilume/agent-connector-bridge/workbuddy-native', 'packages/agent-connector-bridge/src/workbuddy-native.ts'],
    ['@sapilume/agent-connector-bridge/workbuddy-transcript-files', 'packages/agent-connector-bridge/src/workbuddy-transcript-files.ts'],
    ['@sapilume/agent-connector-bridge/secure-native-files', 'packages/agent-connector-bridge/src/secure-native-files.ts'],
    ['@sapilume/contracts/runtime-descriptor', 'packages/contracts/src/runtime-descriptor.ts'],
    ['@sapilume/contracts/credential-account', 'packages/contracts/src/credential-account.ts'],
    ['@sapilume/contracts/cognition-command-contract', 'packages/contracts/src/cognition-command-contract.ts'],
    ['@sapilume/core/user-control-contract', 'apps/core/src/modules/user-control/user-control-contract.ts'],
    ['@sapilume/core/data-lifecycle-contract', 'apps/core/src/modules/data-lifecycle/data-lifecycle-contract.ts'],
    ['@sapilume/core/agent-connection-contract', 'apps/core/src/gateway/local-agent-gateway/agent-connection-contract.ts'],
    ['@sapilume/core/needs-attention-contract', 'apps/core/src/support/needs-attention-contract.ts'],
    ['@sapilume/core/control-center/user-control-contract', 'apps/core/src/adapters/loopback-http/contracts/user-control.ts'],
    ['@sapilume/core/control-center/data-lifecycle-contract', 'apps/core/src/adapters/loopback-http/contracts/data-lifecycle.ts'],
    ['@sapilume/core/control-center/agent-runtime-contract', 'apps/core/src/adapters/loopback-http/contracts/agent-runtime.ts'],
    ['@sapilume/core/control-center/sources-contract', 'apps/core/src/adapters/loopback-http/contracts/sources.ts'],
    ['@sapilume/core/control-center/directory-bindings-contract', 'apps/core/src/adapters/loopback-http/contracts/directory-bindings.ts'],
    ['@sapilume/core/control-center/conversation-history-contract', 'apps/core/src/adapters/loopback-http/contracts/conversation-history.ts'],
    ['@sapilume/core/control-center/workshop-contract', 'apps/core/src/adapters/loopback-http/contracts/workshop.ts'],
    ['@sapilume/core/control-center/hive-contract', 'apps/core/src/adapters/loopback-http/contracts/hive.ts'],
    ['@sapilume/core/control-center/judgment-contract', 'apps/core/src/adapters/loopback-http/contracts/judgment.ts'],
    ['@sapilume/core/control-center/context-contract', 'apps/core/src/adapters/loopback-http/contracts/context.ts'],
    ['@sapilume/core/control-center/discovery-contract', 'apps/core/src/adapters/loopback-http/contracts/discovery.ts'],
    ['@sapilume/core/control-center/system-contract', 'apps/core/src/adapters/loopback-http/contracts/system.ts'],
    ['@sapilume/core/control-center/diagnostics-contract', 'apps/core/src/adapters/loopback-http/contracts/diagnostics.ts'],
    ['@sapilume/core/control-center/exports-contract', 'apps/core/src/adapters/loopback-http/contracts/exports.ts'],
    ['@sapilume/core/control-center/portable-archive-contract', 'apps/core/src/adapters/loopback-http/contracts/portable-archive.ts'],
    ['@sapilume/core/control-center/portable-restore-contract', 'apps/core/src/adapters/loopback-http/contracts/portable-restore.ts'],
    ['@sapilume/core/control-center/evolution-contract', 'apps/core/src/adapters/loopback-http/contracts/evolution.ts'],
    ['@sapilume/core/control-center/capability-contract', 'apps/core/src/adapters/loopback-http/contracts/capability.ts'],
    ['@sapilume/core/control-center/autonomy-contract', 'apps/core/src/adapters/loopback-http/contracts/autonomy.ts'],
  ];
  return aliases.map(([find, path]) => ({ find, replacement: source(path) }));
}
