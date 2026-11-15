import { describe, expect, it } from 'vitest';
import { ISOLATED_AGENT_PROBES } from './isolated-agent-probes.mjs';

describe('isolated Agent probes', () => {
  it('supplies an explicit absent observation for every local adapter probe', async () => {
    expect(Object.keys(ISOLATED_AGENT_PROBES).sort()).toEqual([
      'claudeCodeHookProbe',
      'claudeCodeProbe',
      'clinePluginProbe',
      'clineProbe',
      'codexPluginProbe',
      'codexProbe',
      'hermesPluginProbe',
      'hermesProbe',
      'openClawPluginProbe',
      'openClawProbe',
      'openCodePluginProbe',
      'openCodeProbe',
      'workBuddyHookProbe',
      'workBuddyProbe',
    ]);
    await expect(ISOLATED_AGENT_PROBES.workBuddyProbe.probeWorkBuddy()).resolves.toMatchObject({ desktop: { version: null }, installationId: null });
    await expect(ISOLATED_AGENT_PROBES.workBuddyHookProbe.probeWorkBuddyHooks()).resolves.toMatchObject({ configured: false });
    await expect(ISOLATED_AGENT_PROBES.codexProbe.probeCodex()).resolves.toMatchObject({
      cli: { version: null },
      codexInstallationId: null,
    });
    await expect(ISOLATED_AGENT_PROBES.codexPluginProbe.probeCodexPlugin()).resolves.toMatchObject({
      marketplaceRegistered: false,
      pluginInstalled: false,
    });
    await expect(ISOLATED_AGENT_PROBES.claudeCodeProbe.probeClaudeCode()).resolves.toMatchObject({
      cli: { version: null },
      installationId: null,
    });
    await expect(ISOLATED_AGENT_PROBES.claudeCodeHookProbe.probeClaudeCodeHooks()).resolves.toMatchObject({
      configured: false,
    });
    await expect(ISOLATED_AGENT_PROBES.openCodeProbe.probeOpenCode()).resolves.toMatchObject({
      cli: { version: null },
      installationId: null,
    });
    await expect(ISOLATED_AGENT_PROBES.openCodePluginProbe.probeOpenCodePlugin()).resolves.toMatchObject({
      configured: false,
    });
    await expect(ISOLATED_AGENT_PROBES.hermesProbe.probeHermes()).resolves.toMatchObject({
      cli: { version: null },
      installationId: null,
    });
    await expect(ISOLATED_AGENT_PROBES.hermesPluginProbe.probeHermesPlugin()).resolves.toMatchObject({
      configured: false,
      damaged: false,
    });
    await expect(ISOLATED_AGENT_PROBES.clineProbe.probeCline()).resolves.toMatchObject({
      cli: { version: null },
      installationId: null,
    });
    await expect(ISOLATED_AGENT_PROBES.clinePluginProbe.probeClinePlugin()).resolves.toMatchObject({
      configured: false,
    });
    await expect(ISOLATED_AGENT_PROBES.openClawProbe.probeOpenClaw()).resolves.toMatchObject({
      cli: { version: null },
      installationId: null,
    });
    await expect(ISOLATED_AGENT_PROBES.openClawPluginProbe.probeOpenClawPlugin()).resolves.toMatchObject({
      configured: false,
    });
  });
});
