import { describe, expect, it } from 'vitest';
import { OPENCLAW_AGENT_TYPE } from '../modules/user-control/agent-catalog.js';
import { installOrRepairOpenClawPlugin, uninstallOpenClawPlugin, type OpenClawPluginInstallPort } from './openclaw-plugin-lifecycle.js';

describe('OpenClaw plugin lifecycle', () => {
  it('journals the linked package, registration, and identity before mutation and removes all three after verified uninstall', async () => {
    const calls: string[] = []; const inventory = new Map<string, string>();
    const plugin: OpenClawPluginInstallPort = {
      agentType: OPENCLAW_AGENT_TYPE,
      pluginRoot: '/isolated/data/agent-extensions/openclaw',
      bridgePluginPath: '/isolated/runtime/openclaw-plugin.js',
      installOrRepair: async () => { calls.push('install'); return 'installation-id'; },
      uninstall: async () => { calls.push('uninstall'); },
      residue: () => [],
    };
    const port = { upsert: (entry: { kind: string; objectRef: string }) => inventory.set(entry.kind, entry.objectRef), remove: (kind: string) => inventory.delete(kind) };
    await installOrRepairOpenClawPlugin(plugin, port);
    expect(calls).toEqual(['install']); expect([...inventory.keys()]).toEqual(['openclaw-plugin-root', 'openclaw-plugin-registration', 'openclaw-installation-identity']);
    await uninstallOpenClawPlugin(plugin, port);
    expect(calls).toEqual(['install', 'uninstall']); expect(inventory.size).toBe(0);
  });
});
