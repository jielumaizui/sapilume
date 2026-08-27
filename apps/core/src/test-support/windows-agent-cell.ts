import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';

export const WINDOWS_AGENT_CELL_CLI = Object.freeze({
  'claude-code': 'claude',
  cline: 'cline',
  codex: 'codex',
  hermes: 'hermes',
  openclaw: 'openclaw',
  opencode: 'opencode',
});

export type WindowsAgentCell = keyof typeof WINDOWS_AGENT_CELL_CLI;

interface WindowsAgentCellProbe {
  readonly activeSuite?: string | undefined;
  readonly runnerTemp?: string | undefined;
  readonly commandPath: (name: string) => string | null;
}

function defaultProbe(): WindowsAgentCellProbe {
  return {
    activeSuite: process.env['SAPILUME_WINDOWS_CI_SUITE'],
    runnerTemp: process.env['RUNNER_TEMP'],
    commandPath: (name) => {
      const result = spawnSync('where.exe', [name], { encoding: 'utf8' });
      const path = result.status === 0 ? result.stdout.split(/\r?\n/u).find((line) => line.length > 0) : undefined;
      return path === undefined ? null : realpathSync.native(path);
    },
  };
}

/**
 * Decides whether a real-CLI integration suite owns the current Windows cell.
 * CI binds the suite explicitly and the install marker must agree; this makes
 * a missing owning CLI fail its tests while an ambient foreign CLI cannot turn
 * another cell's coverage run into an accidental integration run.
 */
export function windowsAgentCellOwns(agent: WindowsAgentCell, probe: WindowsAgentCellProbe = defaultProbe()): boolean {
  if (probe.activeSuite !== undefined) {
    if (!(probe.activeSuite in WINDOWS_AGENT_CELL_CLI)) throw new Error(`Unknown Windows Agent cell: ${probe.activeSuite}`);
    if (probe.runnerTemp === undefined) throw new Error('Windows Agent CI cell has no isolated runner root');
    const marker = join(probe.runnerTemp, 'sapilume-agent-cli', 'agent-cell.json');
    if (!existsSync(marker)) throw new Error('Windows Agent CI cell has no installation marker');
    const installed = JSON.parse(readFileSync(marker, 'utf8')) as { schema?: string; suite?: string; executable?: string };
    if (installed.schema !== 'P2_WINDOWS_AGENT_CELL_V1' || installed.suite !== probe.activeSuite || typeof installed.executable !== 'string') {
      throw new Error('Windows Agent CI suite and installation marker differ');
    }
    const resolved = probe.commandPath(WINDOWS_AGENT_CELL_CLI[agent]);
    if (probe.activeSuite === agent && (resolved === null || resolved !== realpathSync.native(installed.executable))) {
      throw new Error('Windows Agent CI command escaped its pinned installation');
    }
    return probe.activeSuite === agent;
  }
  return probe.commandPath(WINDOWS_AGENT_CELL_CLI[agent]) !== null;
}
