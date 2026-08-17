import { OPENCODE_INSTALLATION_ID_FILENAME } from '@sapilume/contracts/opencode-connector-extension-contract';
import type { AgentTypeId } from '../modules/user-control/user-control-contract.js';

type OpenCodeInventoryKind = 'opencode-plugin' | 'opencode-installation-identity';

interface OpenCodeInventoryEntry {
  readonly kind: OpenCodeInventoryKind;
  readonly objectRef: string;
  readonly action: string;
  readonly revertAction: string;
}

interface OpenCodeInventoryPort {
  upsert(entry: OpenCodeInventoryEntry): void;
  remove(kind: OpenCodeInventoryKind): void;
}

/** The OpenCode adapter alone owns the exact global plugin entry and identity. */
export interface OpenCodePluginInstallPort {
  readonly agentType: AgentTypeId;
  readonly pluginDir: string;
  readonly bridgePluginPath: string;
  installOrRepair(): Promise<string>;
  uninstall(): void;
  residue(): readonly string[];
}

function entries(plugin: OpenCodePluginInstallPort): readonly OpenCodeInventoryEntry[] {
  return [
    {
      kind: 'opencode-plugin',
      objectRef: `${plugin.pluginDir}/sapilume.ts`,
      action: 'Sapilume-owned documented OpenCode global plugin entry written',
      revertAction: 'remove only the Sapilume-owned OpenCode plugin entry',
    },
    {
      kind: 'opencode-installation-identity',
      objectRef: `${plugin.pluginDir}/${OPENCODE_INSTALLATION_ID_FILENAME}`,
      action: 'Sapilume-owned stable OpenCode installation identity written',
      revertAction: `rm ${plugin.pluginDir}/${OPENCODE_INSTALLATION_ID_FILENAME}`,
    },
  ];
}

export async function installOrRepairOpenCodePlugin(
  plugin: OpenCodePluginInstallPort,
  inventory: OpenCodeInventoryPort,
): Promise<void> {
  for (const entry of entries(plugin)) inventory.upsert({ ...entry, action: 'OpenCode plugin mutation started; the object may already exist' });
  await plugin.installOrRepair();
  for (const entry of entries(plugin)) inventory.upsert(entry);
}

export function uninstallOpenCodePlugin(
  plugin: OpenCodePluginInstallPort,
  inventory: OpenCodeInventoryPort,
): void {
  plugin.uninstall();
  const residue = plugin.residue();
  if (residue.length > 0) throw new Error(`uninstall retained ${residue.join(', ')}`);
  inventory.remove('opencode-plugin');
  inventory.remove('opencode-installation-identity');
}
