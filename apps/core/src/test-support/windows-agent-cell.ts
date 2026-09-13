import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, constants, existsSync, lstatSync, openSync, readFileSync, readSync, realpathSync } from 'node:fs';
import { basename, isAbsolute, join, relative, sep } from 'node:path';
import { productionResourceCleanupPolicy } from '../support/resource-cleanup.js';

export const WINDOWS_AGENT_CELL_CLI = Object.freeze({
  'claude-code': 'claude.exe',
  cline: 'cline.cmd',
  codex: 'codex.cmd',
  hermes: 'hermes.exe',
  openclaw: 'openclaw.cmd',
  opencode: 'opencode.cmd',
});

export type WindowsAgentCell = keyof typeof WINDOWS_AGENT_CELL_CLI;

export interface WindowsAgentCellCommand {
  readonly executable: string;
}

interface WindowsAgentCellProbe {
  readonly activeSuite?: string | undefined;
  readonly runnerTemp?: string | undefined;
  readonly commandPath: (name: string) => string | null;
}

function sha256RegularFile(path: string): string {
  const descriptor = openSync(path, constants.O_RDONLY);
  let digest: string;
  try {
    const hash = createHash('sha256');
    const chunk = Buffer.allocUnsafe(1024 * 1024);
    for (let count = readSync(descriptor, chunk, 0, chunk.length, null); count > 0; count = readSync(descriptor, chunk, 0, chunk.length, null)) {
      hash.update(chunk.subarray(0, count));
    }
    digest = hash.digest('hex');
  } catch (error) {
    return productionResourceCleanupPolicy.rethrow(error, 'Agent executable hash and close failed', [() => closeSync(descriptor)]);
  }
  closeSync(descriptor);
  return digest;
}

function defaultProbe(): WindowsAgentCellProbe {
  return {
    activeSuite: process.env['SAPILUME_WINDOWS_CI_SUITE'],
    runnerTemp: process.env['RUNNER_TEMP'],
    commandPath: (name) => {
      if (process.platform !== 'win32') return null;
      const result = spawnSync('where.exe', [name], { encoding: 'utf8', timeout: 10_000, maxBuffer: 64 * 1024, windowsHide: true });
      if (result.error !== undefined) throw result.error;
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
export function windowsAgentCellCommand(agent: WindowsAgentCell, probe: WindowsAgentCellProbe = defaultProbe()): WindowsAgentCellCommand | null {
  if (probe.activeSuite !== undefined) {
    if (!(probe.activeSuite in WINDOWS_AGENT_CELL_CLI)) throw new Error(`Unknown Windows Agent cell: ${probe.activeSuite}`);
    if (probe.runnerTemp === undefined) throw new Error('Windows Agent CI cell has no isolated runner root');
    const marker = join(probe.runnerTemp, 'sapilume-agent-cli', 'agent-cell.json');
    if (!existsSync(marker)) throw new Error('Windows Agent CI cell has no installation marker');
    const installed = JSON.parse(readFileSync(marker, 'utf8')) as {
      schema?: string;
      suite?: string;
      executable?: string;
      executableIdentity?: { readonly bytes?: number; readonly relative?: string; readonly sha256?: string };
      sourceIdentity?: string;
      sourceInventorySha256?: string;
      installationInventory?: { readonly fileCount?: number; readonly treeSha256?: string };
    };
    if (
      installed.schema !== 'P2_WINDOWS_AGENT_CELL_V3' ||
      installed.suite !== probe.activeSuite ||
      typeof installed.executable !== 'string' ||
      typeof installed.sourceIdentity !== 'string' ||
      installed.sourceIdentity.length === 0 ||
      !/^[a-f0-9]{64}$/u.test(installed.sourceInventorySha256 ?? '') ||
      !/^[a-f0-9]{64}$/u.test(installed.executableIdentity?.sha256 ?? '') ||
      !/^[a-f0-9]{64}$/u.test(installed.installationInventory?.treeSha256 ?? '') ||
      !Number.isSafeInteger(installed.installationInventory?.fileCount) ||
      (installed.installationInventory?.fileCount ?? 0) < 1
    ) {
      throw new Error('Windows Agent CI suite and installation marker differ');
    }
    const executableMetadata = lstatSync(installed.executable);
    const executable = realpathSync.native(installed.executable);
    const prefix = realpathSync.native(join(probe.runnerTemp, 'sapilume-agent-cli'));
    const relativeExecutable = relative(prefix, executable);
    if (
      !isAbsolute(installed.executable) ||
      !executableMetadata.isFile() ||
      executableMetadata.isSymbolicLink() ||
      executable !== installed.executable ||
      relativeExecutable === '' ||
      isAbsolute(relativeExecutable) ||
      relativeExecutable === '..' ||
      relativeExecutable.startsWith(`..${sep}`) ||
      basename(executable).toLowerCase() !== WINDOWS_AGENT_CELL_CLI[probe.activeSuite as WindowsAgentCell].toLowerCase() ||
      installed.executableIdentity?.relative !== relativeExecutable.split(sep).join('/') ||
      installed.executableIdentity?.bytes !== executableMetadata.size ||
      installed.executableIdentity?.sha256 !== sha256RegularFile(executable)
    ) {
      throw new Error('Windows Agent CI marker executable is not its pinned regular file');
    }
    return probe.activeSuite === agent ? Object.freeze({ executable }) : null;
  }
  const executable = probe.commandPath(WINDOWS_AGENT_CELL_CLI[agent]);
  return executable === null ? null : Object.freeze({ executable });
}
