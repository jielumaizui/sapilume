/**
 * Explicit absent observations for every local Agent adapter in isolated Core
 * tests. Integration tests that need an adapter's native behavior override
 * only that probe; no ordinary test may fall through to a user's profile.
 */
export const ISOLATED_AGENT_PROBES = {
  workBuddyProbe: {
    probeWorkBuddy: async () => ({ desktop: { version: null, error: null }, installationId: null, installationIdError: null }),
  },
  workBuddyHookProbe: {
    probeWorkBuddyHooks: async () => ({ configured: false, definitionDigest: null, error: null }),
  },
  codexProbe: {
    probeCodex: () =>
      Promise.resolve({
        cli: { version: null, error: null },
        desktop: { version: null, error: null },
        ideExtensionDetected: false,
        ideExtensionError: null,
        codexInstallationId: null,
        codexInstallationIdError: null,
      }),
  },
  codexPluginProbe: {
    probeCodexPlugin: () =>
      Promise.resolve({
        marketplaceRegistered: false,
        marketplaceSource: null,
        pluginRegistered: false,
        cachePresent: false,
        pluginInstalled: false,
        pluginEnabled: false,
        installedVersion: null,
        mcpServerConfigured: false,
        definitionDigest: null,
        error: null,
      }),
  },
  claudeCodeProbe: {
    probeClaudeCode: () =>
      Promise.resolve({
        cli: { version: null, error: null },
        installationId: null,
        installationIdError: null,
      }),
  },
  claudeCodeHookProbe: {
    probeClaudeCodeHooks: () =>
      Promise.resolve({
        configured: false,
        definitionDigest: null,
        error: null,
      }),
  },
  openCodeProbe: {
    probeOpenCode: () =>
      Promise.resolve({
        cli: { version: null, error: null },
        installationId: null,
        installationIdError: null,
      }),
  },
  openCodePluginProbe: {
    probeOpenCodePlugin: () =>
      Promise.resolve({
        configured: false,
        definitionDigest: null,
        error: null,
      }),
  },
  hermesProbe: {
    probeHermes: () =>
      Promise.resolve({
        cli: { version: null, error: null },
        installationId: null,
        installationIdError: null,
      }),
  },
  hermesPluginProbe: {
    probeHermesPlugin: () =>
      Promise.resolve({
        configured: false,
        definitionDigest: null,
        damaged: false,
        error: null,
      }),
  },
  clineProbe: {
    probeCline: () =>
      Promise.resolve({
        cli: { version: null, error: null },
        installationId: null,
        installationIdError: null,
      }),
  },
  clinePluginProbe: {
    probeClinePlugin: () =>
      Promise.resolve({
        configured: false,
        definitionDigest: null,
        error: null,
      }),
  },
  openClawProbe: {
    probeOpenClaw: () =>
      Promise.resolve({
        cli: { version: null, error: null },
        installationId: null,
        installationIdError: null,
      }),
  },
  openClawPluginProbe: {
    probeOpenClawPlugin: () =>
      Promise.resolve({
        configured: false,
        definitionDigest: null,
        error: null,
      }),
  },
};
