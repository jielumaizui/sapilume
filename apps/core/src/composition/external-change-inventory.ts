import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { cleanupAndRethrow } from '../support/resource-cleanup.js';

export interface ExternalChangeEntry {
  readonly kind:
    | 'codex-marketplace'
    | 'codex-plugin'
    | 'claude-code-hooks'
    | 'claude-code-installation-identity'
    | 'opencode-plugin'
    | 'opencode-installation-identity'
    | 'hermes-plugin'
    | 'hermes-installation-identity'
    | 'cline-plugin'
    | 'cline-session-shutdown-hook'
    | 'cline-installation-identity'
    | 'openclaw-plugin-root'
    | 'openclaw-plugin-registration'
    | 'openclaw-installation-identity'
    | 'core-launch-agent'
    | 'core-windows-task';
  /** The precise external object: absolute path, plugin id, launchd label, or Task Scheduler ref. */
  readonly objectRef: string;
  /** What Sapilume did to it. */
  readonly action: string;
  /** The exact recovery action (command or instruction) that reverts it. */
  readonly revertAction: string;
}

interface InventoryFile {
  version: 1;
  updatedAtMs: number;
  entries: ExternalChangeEntry[];
}

const INVENTORY_FILENAME = 'external-change-inventory.json';
const EXTERNAL_CHANGE_KINDS = new Set<ExternalChangeEntry['kind']>([
  'codex-marketplace',
  'codex-plugin',
  'claude-code-hooks',
  'claude-code-installation-identity',
  'opencode-plugin',
  'opencode-installation-identity',
  'hermes-plugin',
  'hermes-installation-identity',
  'cline-plugin',
  'cline-session-shutdown-hook',
  'cline-installation-identity',
  'openclaw-plugin-root',
  'openclaw-plugin-registration',
  'openclaw-installation-identity',
  'core-launch-agent',
  'core-windows-task',
]);

function isExternalChangeEntry(value: unknown): value is ExternalChangeEntry {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const entry = value as Record<string, unknown>;
  return (
    typeof entry['kind'] === 'string' &&
    EXTERNAL_CHANGE_KINDS.has(entry['kind'] as ExternalChangeEntry['kind']) &&
    typeof entry['objectRef'] === 'string' &&
    entry['objectRef'].length > 0 &&
    typeof entry['action'] === 'string' &&
    entry['action'].length > 0 &&
    typeof entry['revertAction'] === 'string' &&
    entry['revertAction'].length > 0
  );
}

/**
 * The durable record of non-secret registration/filesystem changes outside
 * the data directory, with per-object recovery actions. Platform credential accounts
 * are tracked by ControlCenterRuntimeFiles instead. Rewritten atomically before
 * every mutation step so a crash mid-install still leaves an accurate record.
 * A corrupt inventory is preserved aside (never silently trusted, never
 * silently discarded) and rebuilt as steps re-record themselves.
 */
export class ExternalChangeInventory {
  private entries: ExternalChangeEntry[] = [];

  private constructor(private readonly filePath: string) {}

  static load(dataDir: string): ExternalChangeInventory {
    const inventory = new ExternalChangeInventory(join(dataDir, INVENTORY_FILENAME));
    let raw: string;
    try {
      raw = readFileSync(inventory.filePath, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return inventory;
      }
      throw error;
    }
    try {
      const parsed = JSON.parse(raw) as Partial<InventoryFile>;
      if (
        parsed.version === 1 &&
        Array.isArray(parsed.entries) &&
        parsed.entries.every(isExternalChangeEntry) &&
        new Set(parsed.entries.map((entry) => entry.kind)).size === parsed.entries.length
      ) {
        inventory.entries = parsed.entries;
      } else {
        throw new Error('unsupported inventory shape');
      }
    } catch {
      renameSync(
        inventory.filePath,
        `${inventory.filePath}.corrupt-${Date.now()}-${randomUUID()}`,
      );
    }
    return inventory;
  }

  list(): ExternalChangeEntry[] {
    return [...this.entries];
  }

  upsert(entry: ExternalChangeEntry): void {
    const next = [...this.entries.filter((existing) => existing.kind !== entry.kind), entry];
    this.persist(next);
    this.entries = next;
  }

  remove(kind: ExternalChangeEntry['kind']): void {
    const next = this.entries.filter((entry) => entry.kind !== kind);
    this.persist(next);
    this.entries = next;
  }

  /** Removes the inventory file itself (nothing external remains). */
  clear(): void {
    rmSync(this.filePath, { force: true });
    this.entries = [];
  }

  private persist(entries: ExternalChangeEntry[]): void {
    const temporary = `${this.filePath}.tmp-${randomUUID()}`;
    const payload: InventoryFile = {
      version: 1,
      updatedAtMs: Date.now(),
      entries,
    };
    mkdirSync(dirname(this.filePath), { recursive: true });
    try {
      writeFileSync(temporary, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 });
      renameSync(temporary, this.filePath);
    } catch (error) {
      cleanupAndRethrow(error, 'external change inventory write failed and its temporary file remained', [
        () => rmSync(temporary, { force: true }),
      ]);
    }
  }
}

export { INVENTORY_FILENAME };
