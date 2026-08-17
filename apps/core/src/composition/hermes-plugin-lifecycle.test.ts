import { describe, expect, it } from 'vitest';
import { HERMES_AGENT_TYPE } from '../modules/user-control/agent-catalog.js';
import {
  installOrRepairHermesPlugin,
  uninstallHermesPlugin,
  type HermesPluginInstallPort,
} from './hermes-plugin-lifecycle.js';

function plugin(): HermesPluginInstallPort & { readonly calls: string[]; residual: readonly string[] } {
  const calls: string[] = [];
  return {
    agentType: HERMES_AGENT_TYPE,
    pluginDir: '/isolated/hermes/plugins/sapilume',
    entryPath: '/isolated/hermes/plugins/sapilume/__init__.py',
    bridgeMainPath: '/isolated/runtime/hermes-bridge.js',
    calls,
    residual: [],
    installOrRepair: async () => { calls.push('install'); return '8a5827d6-d759-43c5-93be-6e833ed0edbd'; },
    uninstall: async () => { calls.push('uninstall'); },
    residue: () => calls.includes('uninstall') ? [] : ['__init__.py'],
  };
}

describe('Hermes plugin lifecycle', () => {
  it('journals both owned external objects before mutation and removes inventory only after awaited residue proof', async () => {
    const entries: string[] = [];
    const removed: string[] = [];
    const target = plugin();
    const inventory = {
      upsert: (entry: { kind: string; action: string }) => entries.push(`${entry.kind}:${entry.action}`),
      remove: (kind: string) => removed.push(kind),
    };
    await installOrRepairHermesPlugin(target, inventory);
    expect(target.calls).toEqual(['install']);
    expect(entries).toHaveLength(4);
    expect(entries.slice(0, 2).every((entry) => entry.includes('mutation started'))).toBe(true);
    await uninstallHermesPlugin(target, inventory);
    expect(target.calls).toEqual(['install', 'uninstall']);
    expect(removed).toEqual(['hermes-plugin', 'hermes-installation-identity']);
  });
});
