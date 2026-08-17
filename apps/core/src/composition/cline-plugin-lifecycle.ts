import { CLINE_INSTALLATION_ID_FILENAME } from '@sapilume/contracts/cline-connector-extension-contract';
import type { AgentTypeId } from '../modules/user-control/user-control-contract.js';

type ClineInventoryKind = 'cline-plugin' | 'cline-session-shutdown-hook' | 'cline-installation-identity';
interface ClineInventoryEntry { readonly kind: ClineInventoryKind; readonly objectRef: string; readonly action: string; readonly revertAction: string; }
interface ClineInventoryPort { upsert(entry: ClineInventoryEntry): void; remove(kind: ClineInventoryKind): void; }
/** The Cline adapter owns one exact plugin, one public lifecycle hook and one identity together. */
export interface ClinePluginInstallPort {
  readonly agentType: AgentTypeId;
  readonly pluginDir: string;
  readonly pluginPath: string;
  readonly sessionShutdownHookPath: string;
  readonly bridgePluginPath: string;
  installOrRepair(): Promise<string>;
  uninstall(): void;
  residue(): readonly string[];
}
function entries(plugin: ClinePluginInstallPort): readonly ClineInventoryEntry[] {
  return [
    { kind: 'cline-plugin', objectRef: plugin.pluginPath, action: 'Sapilume-owned documented Cline native plugin entry written', revertAction: 'remove only the Sapilume-owned Cline plugin entry' },
    { kind: 'cline-session-shutdown-hook', objectRef: plugin.sessionShutdownHookPath, action: 'Sapilume-owned documented Cline SessionShutdown hook written', revertAction: 'remove only the Sapilume-owned Cline SessionShutdown hook' },
    { kind: 'cline-installation-identity', objectRef: `${plugin.pluginDir}/${CLINE_INSTALLATION_ID_FILENAME}`, action: 'Sapilume-owned stable Cline installation identity written', revertAction: `rm ${plugin.pluginDir}/${CLINE_INSTALLATION_ID_FILENAME}` },
  ];
}
export async function installOrRepairClinePlugin(plugin: ClinePluginInstallPort, inventory: ClineInventoryPort): Promise<void> {
  for (const entry of entries(plugin)) inventory.upsert({ ...entry, action: 'Cline plugin mutation started; the object may already exist' });
  await plugin.installOrRepair();
  for (const entry of entries(plugin)) inventory.upsert(entry);
}
export function uninstallClinePlugin(plugin: ClinePluginInstallPort, inventory: ClineInventoryPort): void {
  plugin.uninstall();
  const residue = plugin.residue();
  if (residue.length > 0) throw new Error(`uninstall retained ${residue.join(', ')}`);
  inventory.remove('cline-plugin'); inventory.remove('cline-session-shutdown-hook'); inventory.remove('cline-installation-identity');
}
