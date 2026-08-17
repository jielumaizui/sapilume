import { OPENCLAW_INSTALLATION_ID_FILENAME } from '@sapilume/contracts/openclaw-connector-extension-contract';
import type { AgentTypeId } from '../modules/user-control/user-control-contract.js';

type OpenClawInventoryKind = 'openclaw-plugin-root' | 'openclaw-plugin-registration' | 'openclaw-installation-identity';
interface OpenClawInventoryEntry { readonly kind: OpenClawInventoryKind; readonly objectRef: string; readonly action: string; readonly revertAction: string; }
interface OpenClawInventoryPort { upsert(entry: OpenClawInventoryEntry): void; remove(kind: OpenClawInventoryKind): void; }

/** The adapter owns one linked root, its public registration, and no copied runtime. */
export interface OpenClawPluginInstallPort {
  readonly agentType: AgentTypeId;
  readonly pluginRoot: string;
  readonly bridgePluginPath: string;
  installOrRepair(): Promise<string>;
  uninstall(): Promise<void>;
  residue(): readonly string[];
}

function entries(plugin: OpenClawPluginInstallPort): readonly OpenClawInventoryEntry[] {
  return [
    { kind: 'openclaw-plugin-root', objectRef: plugin.pluginRoot, action: 'Sapilume-owned OpenClaw linked plugin package written', revertAction: 'remove only the exact Sapilume-owned OpenClaw package files' },
    { kind: 'openclaw-plugin-registration', objectRef: 'sapilume-openclaw', action: 'Sapilume-owned OpenClaw plugin linked, enabled, and hook permissions configured via public CLI', revertAction: 'openclaw plugins uninstall sapilume-openclaw --force' },
    { kind: 'openclaw-installation-identity', objectRef: `${plugin.pluginRoot}/${OPENCLAW_INSTALLATION_ID_FILENAME}`, action: 'Sapilume-owned stable OpenClaw installation identity written', revertAction: `rm ${plugin.pluginRoot}/${OPENCLAW_INSTALLATION_ID_FILENAME}` },
  ];
}

export async function installOrRepairOpenClawPlugin(plugin: OpenClawPluginInstallPort, inventory: OpenClawInventoryPort): Promise<void> {
  for (const entry of entries(plugin)) inventory.upsert({ ...entry, action: 'OpenClaw plugin mutation started; the object may already exist' });
  await plugin.installOrRepair();
  for (const entry of entries(plugin)) inventory.upsert(entry);
}

export async function uninstallOpenClawPlugin(plugin: OpenClawPluginInstallPort, inventory: OpenClawInventoryPort): Promise<void> {
  await plugin.uninstall();
  const residue = plugin.residue();
  if (residue.length > 0) throw new Error(`uninstall retained ${residue.join(', ')}`);
  inventory.remove('openclaw-plugin-root'); inventory.remove('openclaw-plugin-registration'); inventory.remove('openclaw-installation-identity');
}
