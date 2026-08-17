import { HERMES_INSTALLATION_ID_FILENAME } from '@sapilume/contracts/hermes-connector-extension-contract';
import type { AgentTypeId } from '../modules/user-control/user-control-contract.js';

type HermesInventoryKind = 'hermes-plugin' | 'hermes-installation-identity';

interface HermesInventoryEntry {
  readonly kind: HermesInventoryKind;
  readonly objectRef: string;
  readonly action: string;
  readonly revertAction: string;
}

interface HermesInventoryPort {
  upsert(entry: HermesInventoryEntry): void;
  remove(kind: HermesInventoryKind): void;
}

/** The Hermes adapter alone owns its native plugin directory and enablement. */
export interface HermesPluginInstallPort {
  readonly agentType: AgentTypeId;
  readonly pluginDir: string;
  readonly entryPath: string;
  /** Packaged runtime consumed by the generated native-plugin entry. */
  readonly bridgeMainPath: string;
  installOrRepair(): Promise<string>;
  uninstall(): Promise<void>;
  residue(): readonly string[];
}

function entries(plugin: HermesPluginInstallPort): readonly HermesInventoryEntry[] {
  return [
    {
      kind: 'hermes-plugin',
      objectRef: plugin.entryPath,
      action: 'Sapilume-owned documented Hermes native plugin entry written and enabled',
      revertAction: 'disable Hermes plugin sapilume and remove only the Sapilume-owned plugin files',
    },
    {
      kind: 'hermes-installation-identity',
      objectRef: `${plugin.pluginDir}/${HERMES_INSTALLATION_ID_FILENAME}`,
      action: 'Sapilume-owned stable Hermes installation identity written',
      revertAction: `rm ${plugin.pluginDir}/${HERMES_INSTALLATION_ID_FILENAME}`,
    },
  ];
}

export async function installOrRepairHermesPlugin(
  plugin: HermesPluginInstallPort,
  inventory: HermesInventoryPort,
): Promise<void> {
  for (const entry of entries(plugin)) inventory.upsert({ ...entry, action: 'Hermes plugin mutation started; the object may already exist' });
  await plugin.installOrRepair();
  for (const entry of entries(plugin)) inventory.upsert(entry);
}

export async function uninstallHermesPlugin(
  plugin: HermesPluginInstallPort,
  inventory: HermesInventoryPort,
): Promise<void> {
  await plugin.uninstall();
  const residue = plugin.residue();
  if (residue.length > 0) throw new Error(`uninstall retained ${residue.join(', ')}`);
  inventory.remove('hermes-plugin');
  inventory.remove('hermes-installation-identity');
}
