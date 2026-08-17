import { describe, expect, it } from 'vitest';
import { CLINE_AGENT_TYPE } from '../modules/user-control/agent-catalog.js';
import { installOrRepairClinePlugin, uninstallClinePlugin, type ClinePluginInstallPort } from './cline-plugin-lifecycle.js';

describe('Cline plugin lifecycle', () => {
  it('journals and removes the complete plugin, shutdown-hook, identity set as one transaction', async () => {
    const calls: string[] = [];
    const plugin: ClinePluginInstallPort = {
      agentType: CLINE_AGENT_TYPE,
      pluginDir: '/isolated/.cline/plugins',
      pluginPath: '/isolated/.cline/plugins/sapilume.js',
      sessionShutdownHookPath: '/isolated/.cline/hooks/SessionShutdown.js',
      bridgePluginPath: '/isolated/runtime/cline-plugin.js',
      installOrRepair: async () => { calls.push('install'); return '64e7baf0-bf8e-4d5f-8d0d-d333a6bd18d1'; },
      uninstall: () => { calls.push('uninstall'); },
      residue: () => calls.includes('uninstall') ? [] : ['sapilume.js', 'SessionShutdown.js', '.sapilume-installation-id'],
    };
    const entries: string[] = []; const removed: string[] = [];
    const inventory = { upsert: (entry: { kind: string; action: string }) => entries.push(`${entry.kind}:${entry.action}`), remove: (kind: string) => removed.push(kind) };
    await installOrRepairClinePlugin(plugin, inventory);
    expect(entries).toHaveLength(6);
    expect(entries.slice(0, 3).every((entry) => entry.includes('mutation started'))).toBe(true);
    uninstallClinePlugin(plugin, inventory);
    expect(calls).toEqual(['install', 'uninstall']);
    expect(removed).toEqual(['cline-plugin', 'cline-session-shutdown-hook', 'cline-installation-identity']);
  });
});
