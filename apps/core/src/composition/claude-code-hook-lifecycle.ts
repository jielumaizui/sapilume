import { CLAUDE_CODE_INSTALLATION_ID_FILENAME } from '@sapilume/contracts/claude-code-connector-extension-contract';
import type { AgentTypeId } from '../modules/user-control/user-control-contract.js';

type ClaudeCodeInventoryKind = 'claude-code-hooks' | 'claude-code-installation-identity';

interface ClaudeCodeInventoryEntry {
  readonly kind: ClaudeCodeInventoryKind;
  readonly objectRef: string;
  readonly action: string;
  readonly revertAction: string;
}

/** Narrow dependency inversion: this owner never reaches back into installer orchestration. */
interface ClaudeCodeInventoryPort {
  upsert(entry: ClaudeCodeInventoryEntry): void;
  remove(kind: ClaudeCodeInventoryKind): void;
}

/** Claude Code's official Hook mutation seam; the adapter owns exact entries. */
export interface ClaudeCodeHookInstallPort {
  readonly agentType: AgentTypeId;
  readonly claudeDir: string;
  readonly bridgeMainPath: string;
  installOrRepair(): Promise<string>;
  uninstall(): void;
  /** Only an uninstall postcondition: Sapilume-owned objects left behind. */
  residue(): readonly string[];
}

function hookEntries(hooks: ClaudeCodeHookInstallPort): readonly ClaudeCodeInventoryEntry[] {
  return [
    {
      kind: 'claude-code-hooks',
      objectRef: `${hooks.claudeDir}/settings.json`,
      action: 'Sapilume-owned official Claude Code Hook entries written',
      revertAction: 'remove only Sapilume-owned SessionStart, UserPromptSubmit, and SessionEnd Hook entries',
    },
    {
      kind: 'claude-code-installation-identity',
      objectRef: `${hooks.claudeDir}/${CLAUDE_CODE_INSTALLATION_ID_FILENAME}`,
      action: 'Sapilume-owned stable Claude Code installation identity written',
      revertAction: `rm ${hooks.claudeDir}/${CLAUDE_CODE_INSTALLATION_ID_FILENAME}`,
    },
  ];
}

/** Write-ahead journal and exact post-write inventory for the Hook owner. */
export async function installOrRepairClaudeCodeHooks(
  hooks: ClaudeCodeHookInstallPort,
  inventory: ClaudeCodeInventoryPort,
): Promise<void> {
  for (const entry of hookEntries(hooks)) {
    inventory.upsert({ ...entry, action: 'Claude Code Hook mutation started; the object may already exist' });
  }
  await hooks.installOrRepair();
  for (const entry of hookEntries(hooks)) inventory.upsert(entry);
}

/** Removes only the owned hooks and identity, retaining inventory on residue. */
export function uninstallClaudeCodeHooks(
  hooks: ClaudeCodeHookInstallPort,
  inventory: ClaudeCodeInventoryPort,
): void {
  hooks.uninstall();
  const residue = hooks.residue();
  if (residue.length > 0) throw new Error(`uninstall retained ${residue.join(', ')}`);
  inventory.remove('claude-code-hooks');
  inventory.remove('claude-code-installation-identity');
}
