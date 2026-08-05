#!/usr/bin/env node
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  openControlCenter,
  type OpenedControlCenter,
} from './composition/control-center-launcher.js';
import { formatDoctorReport, runDoctor } from './composition/doctor.js';
import {
  restoreOfflineBackup,
  type OfflineRestoreResult,
} from './composition/offline-restore.js';
import { CoreAlreadyRunning } from './composition/core-instance-lock.js';
import { RestoreMayReintroduceOldData } from './composition/backup-restore.js';
import {
  resolveInstallLayout,
  SapilumeInstaller,
  RuntimeFileCoreSupervision,
  rotateCoreLogs,
  type InstallLayout,
} from './composition/installer.js';
import {
  CodexPluginInstaller,
  ProcessCodexCliRunner,
} from './gateway/local-agent-gateway/codex-plugin-installer.js';
import { MacosCodexPluginProbe } from './platform/macos-codex-plugin-probe.js';
import { MacosCoreLauncher, ProcessLaunchctlRunner } from './platform/macos-launcher.js';
import { config } from './config.js';
import {
  startCore,
  type RunningCore,
  type StartCoreOptions,
} from './composition/root.js';
import { MacosPlatformAdapter } from './platform/macos-platform.js';
import type { PlatformAdapter } from './platform/platform-adapter.js';

export { openControlCenter } from './composition/control-center-launcher.js';

export interface CliFlags {
  dataDir?: string | undefined;
  port?: number | undefined;
  noOpen: boolean;
  backupPath?: string | undefined;
  confirmReintroduceOldData: boolean;
}

export interface CliInvocation {
  command: 'serve' | 'open' | 'doctor' | 'restore' | 'install' | 'repair' | 'uninstall';
  flags: CliFlags;
}

function requiredValue(args: string[], index: number, flag: string): string {
  const value = args[index + 1];
  if (value === undefined || value.length === 0 || value.startsWith('-')) {
    throw new Error(`${flag} requires a value`);
  }
  return value;
}

function parseFlags(args: string[], command: CliInvocation['command']): CliFlags {
  const flags: CliFlags = { noOpen: false, confirmReintroduceOldData: false };
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === '--data-dir') {
      flags.dataDir = requiredValue(args, index, '--data-dir');
      index += 1;
    } else if (arg === '--port') {
      if (command !== 'serve') {
        throw new Error('--port is only valid with serve');
      }
      const rawValue = requiredValue(args, index, '--port');
      const value = Number(rawValue);
      if (!Number.isInteger(value) || value <= 0 || value > 65535) {
        throw new Error(`invalid --port value: ${rawValue}`);
      }
      flags.port = value;
      index += 1;
    } else if (arg === '--no-open') {
      if (command !== 'serve') {
        throw new Error('--no-open is only valid with serve');
      }
      flags.noOpen = true;
    } else if (arg === '--backup') {
      if (command !== 'restore') {
        throw new Error('--backup is only valid with restore');
      }
      flags.backupPath = requiredValue(args, index, '--backup');
      index += 1;
    } else if (arg === '--confirm-reintroduce-old-data') {
      if (command !== 'restore') {
        throw new Error('--confirm-reintroduce-old-data is only valid with restore');
      }
      flags.confirmReintroduceOldData = true;
    } else {
      throw new Error(`unknown argument: ${arg ?? ''}`);
    }
  }
  if (command === 'restore' && flags.backupPath === undefined) {
    throw new Error('restore requires --backup FILE');
  }
  return flags;
}

export function parseCliArguments(args: string[]): CliInvocation {
  const first = args[0];
  const commands = ['serve', 'open', 'doctor', 'restore', 'install', 'repair', 'uninstall'] as const;
  let command: CliInvocation['command'];
  if (first === undefined || first.startsWith('-')) {
    command = 'serve';
  } else if ((commands as readonly string[]).includes(first)) {
    command = first as CliInvocation['command'];
  } else {
    throw new Error(`unknown command: ${first}`);
  }
  const flagArgs = (commands as readonly string[]).includes(first ?? '') ? args.slice(1) : args;
  return { command, flags: parseFlags(flagArgs, command) };
}

export function toStartCoreOptions(flags: CliFlags): StartCoreOptions {
  const options: StartCoreOptions = {};
  if (flags.dataDir !== undefined) {
    options.dataDir = flags.dataDir;
  }
  if (flags.port !== undefined) {
    options.port = flags.port;
  }
  if (flags.noOpen) {
    options.autoOpen = false;
  }
  return options;
}

function usage(): string {
  return [
    'Usage:',
    '  sapilume serve  [--data-dir DIR] [--port N] [--no-open]',
    '  sapilume open   [--data-dir DIR]',
    '  sapilume doctor [--data-dir DIR]',
    '  sapilume restore --backup FILE [--confirm-reintroduce-old-data] [--data-dir DIR]',
    '  sapilume install [--data-dir DIR]',
    '  sapilume repair [--data-dir DIR]',
    '  sapilume uninstall [--data-dir DIR]',
  ].join('\n');
}

export function executeServeCommand(
  flags: CliFlags,
  platform: PlatformAdapter,
): Promise<RunningCore> {
  return startCore({ ...toStartCoreOptions(flags), platform });
}

async function commandServe(flags: CliFlags): Promise<void> {
  const dataDir =
    flags.dataDir ?? process.env['SAPILUME_DATA_DIR'] ?? new MacosPlatformAdapter().defaultDataDir();
  // Bound launchd-captured logs even under a KeepAlive crash loop.
  rotateCoreLogs(dataDir);
  const core = await executeServeCommand(flags, new MacosPlatformAdapter());
  console.log(`Sapilume Control Center: ${core.url}`);
  const shutdown = () => {
    void core.close().then(() => process.exit(0));
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

export function executeOpenCommand(
  flags: CliFlags,
  platform: PlatformAdapter,
): Promise<OpenedControlCenter> {
  return openControlCenter(flags, platform);
}

async function commandOpen(flags: CliFlags): Promise<void> {
  try {
    const opened = await executeOpenCommand(flags, new MacosPlatformAdapter());
    console.log(`Opened ${opened.canonicalUrl}`);
  } catch (error) {
    // Opening needs a running core; when it fails, give the offline
    // diagnostics immediately instead of a bare error line.
    console.error(error instanceof Error ? error.message : String(error));
    console.log(await executeDoctorCommand(flags, new MacosPlatformAdapter()));
    process.exit(1);
  }
}

export async function executeDoctorCommand(
  flags: CliFlags,
  platform: PlatformAdapter,
): Promise<string> {
  const dataDir = flags.dataDir ?? process.env['SAPILUME_DATA_DIR'] ?? platform.defaultDataDir();
  return formatDoctorReport(await runDoctor(dataDir));
}

async function commandDoctor(flags: CliFlags): Promise<void> {
  console.log(await executeDoctorCommand(flags, new MacosPlatformAdapter()));
}

export function executeRestoreCommand(
  flags: CliFlags,
  platform: PlatformAdapter,
): Promise<OfflineRestoreResult> {
  if (flags.backupPath === undefined) {
    throw new Error('restore requires --backup FILE');
  }
  return restoreOfflineBackup({
    dataDir: flags.dataDir,
    backupPath: flags.backupPath,
    confirmReintroduceOldData: flags.confirmReintroduceOldData,
    platform,
  });
}

/** Builds the production installer for the resolved layout. */
function buildInstaller(
  layout: InstallLayout,
  platform: PlatformAdapter,
): SapilumeInstaller {
  return new SapilumeInstaller(layout, {
    launcher: new MacosCoreLauncher(
      { plistPath: layout.launcherPlistPath, label: layout.launcherLabel },
      new ProcessLaunchctlRunner(config.launchctlTimeoutMs.value),
    ),
    pluginInstaller: new CodexPluginInstaller(
      {
        templatesDir: layout.templatesDir,
        nodePath: layout.nodePath,
        bridgeMainPath: layout.bridgeMainPath,
      },
      new ProcessCodexCliRunner(config.codexCliMutationTimeoutMs.value),
    ),
    supervision: new RuntimeFileCoreSupervision(layout.dataDir),
    probePlugin: () => new MacosCodexPluginProbe(layout.codexHome).probeCodexPlugin(),
  });
}

export function executeInstallCommand(
  flags: CliFlags,
  platform: PlatformAdapter,
): Promise<void> {
  return buildInstaller(resolveInstallLayout(process.env, flags.dataDir), platform).install();
}

export function executeRepairCommand(flags: CliFlags, platform: PlatformAdapter): Promise<void> {
  return buildInstaller(resolveInstallLayout(process.env, flags.dataDir), platform).repair();
}

export function executeUninstallCommand(
  flags: CliFlags,
  platform: PlatformAdapter,
): Promise<void> {
  return buildInstaller(resolveInstallLayout(process.env, flags.dataDir), platform).uninstall();
}

async function commandRestore(flags: CliFlags): Promise<void> {
  try {
    const result = await executeRestoreCommand(flags, new MacosPlatformAdapter());
    const when = new Date(result.backup.createdAtMs).toISOString();
    const inventory = result.backup.inventory;
    console.log(
      `Restored backup from ${when} (projects: ${inventory.projects}, sources: ${inventory.sources}, revisions: ${inventory.sourceRevisions}).`,
    );
    if (!result.mergedCurrentState) {
      console.log(
        'The previous database was unreadable or absent: restored permissions stay off (default deny).',
      );
    }
  } catch (error) {
    if (error instanceof CoreAlreadyRunning) {
      console.error(
        'Sapilume core is running. Restore from the Control Center (Data & privacy → Backup & restore), or stop the core first.',
      );
      process.exit(1);
    }
    if (error instanceof RestoreMayReintroduceOldData) {
      const preview = error.backup;
      console.error(
        [
          'The current database is unreadable, so deletions made after the backup cannot be honored.',
          `Backup from ${new Date(preview.createdAtMs).toISOString()} ` +
            `(projects: ${preview.inventory.projects}, sources: ${preview.inventory.sources}, revisions: ${preview.inventory.sourceRevisions}).`,
          'Restoring may reintroduce deleted old data and keeps all data uses off.',
          'Run again with --confirm-reintroduce-old-data to proceed.',
        ].join('\n'),
      );
      process.exit(1);
    }
    throw error;
  }
}

async function main(): Promise<void> {
  const { command, flags } = parseCliArguments(process.argv.slice(2));
  if (command === 'serve') {
    await commandServe(flags);
  } else if (command === 'open') {
    await commandOpen(flags);
  } else if (command === 'doctor') {
    await commandDoctor(flags);
  } else if (command === 'restore') {
    await commandRestore(flags);
  } else if (command === 'install' || command === 'repair' || command === 'uninstall') {
    await commandInstallLifecycle(command, flags);
  } else {
    console.error(usage());
    process.exit(1);
  }
}

async function commandInstallLifecycle(
  command: 'install' | 'repair' | 'uninstall',
  flags: CliFlags,
): Promise<void> {
  const platform = new MacosPlatformAdapter();
  const layout = resolveInstallLayout(process.env, flags.dataDir);
  console.log(
    `Targets: data dir ${layout.dataDir} · Codex home ${layout.codexHome} · LaunchAgent ${layout.launcherPlistPath}`,
  );
  if (command === 'install') {
    await executeInstallCommand(flags, platform);
    console.log(
      'Sapilume installed: Codex plugin registered and the core LaunchAgent loaded. ' +
        'The Control Center opens once automatically on the first core start; hook trust completes in Codex itself.',
    );
  } else if (command === 'repair') {
    await executeRepairCommand(flags, platform);
    console.log('Sapilume repair complete: plugin and LaunchAgent verified or restored.');
  } else {
    await executeUninstallCommand(flags, platform);
    console.log(
      'Sapilume uninstalled: LaunchAgent and Codex plugin removed. Your data directory was kept.',
    );
  }
}

/**
 * Entry-point detection that survives bin symlinks: when invoked as
 * `node_modules/.bin/sapilume`, process.argv[1] is the symlink while
 * import.meta.url resolves to the real file (Node does not preserve
 * symlinks by default).
 */
export function isInvokedAsScript(metaUrl: string, argv1: string | undefined): boolean {
  if (!argv1) {
    return false;
  }
  try {
    return realpathSync(argv1) === realpathSync(fileURLToPath(metaUrl));
  } catch {
    return false;
  }
}

if (isInvokedAsScript(import.meta.url, process.argv[1])) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  });
}
