#!/usr/bin/env node
import { realpathSync } from 'node:fs';
import { join } from 'node:path';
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
import {
  SapilumeInstaller,
  RuntimeFileCoreSupervision,
} from './composition/installer.js';
import { type InstallLayout } from './composition/install-layout.js';
import {
  CodexPluginInstaller,
} from './adapters/codex/codex-plugin-installer.js';
import { ProcessCodexCliRunner } from './adapters/codex/codex-cli-process.js';
import { FileCodexPluginProbe } from './adapters/codex/codex-plugin-probe.js';
import { ClaudeCodeHookInstaller } from './adapters/claude-code/claude-code-hook-installer.js';
import { OpenCodePluginInstaller } from './adapters/opencode/opencode-plugin-installer.js';
import { HermesPluginInstaller } from './adapters/hermes/hermes-plugin-installer.js';
import { hermesInstallationIdForDataDir } from './adapters/hermes/hermes-plugin-definition.js';
import { ClinePluginInstaller } from './adapters/cline/cline-plugin-installer.js';
import { clineInstallationIdForDataDir } from './adapters/cline/cline-plugin-definition.js';
import { OpenClawPluginInstaller } from './adapters/openclaw/openclaw-plugin-installer.js';
import { openClawInstallationIdForDataDir } from './adapters/openclaw/openclaw-plugin-definition.js';
import { defaultOpenClawPluginRoot } from './adapters/openclaw/openclaw-paths.js';
import { openCodeInstallationIdForDataDir, OPENCODE_PLUGIN_FILENAME } from './adapters/opencode/opencode-plugin-definition.js';
import { CLAUDE_CODE_AGENT_TYPE, CLINE_AGENT_TYPE, CODEX_AGENT_TYPE, HERMES_AGENT_TYPE, OPENCODE_AGENT_TYPE, OPENCLAW_AGENT_TYPE } from './modules/user-control/agent-catalog.js';
import { config } from './config.js';
import {
  startCore,
  type RunningCore,
  type StartCoreOptions,
} from './composition/root.js';
import { createDefaultPlatformAdapter } from './platform/default-platform.js';
import {
  isInstallLifecyclePlatformAdapter,
  type InstallLifecyclePlatformAdapter,
  type PlatformAdapter,
} from './platform/platform-adapter.js';
import {
  agentBindingCredentialAccount,
  bootstrapCredentialAccount,
} from '@sapilume/contracts/credential-account';
import { AGENT_BINDING_CREDENTIAL_SERVICE } from '@sapilume/contracts/agent-connector-contract';
import { CLAUDE_CODE_INSTALLATION_ID_FILENAME } from '@sapilume/contracts/claude-code-connector-extension-contract';
import { OPENCODE_INSTALLATION_ID_FILENAME } from '@sapilume/contracts/opencode-connector-extension-contract';
import { HERMES_INSTALLATION_ID_FILENAME } from '@sapilume/contracts/hermes-connector-extension-contract';
import { CLINE_INSTALLATION_ID_FILENAME } from '@sapilume/contracts/cline-connector-extension-contract';
import { OPENCLAW_INSTALLATION_ID_FILENAME } from '@sapilume/contracts/openclaw-connector-extension-contract';
import {
  CODEX_MARKETPLACE_NAME,
  CODEX_PLUGIN_ID,
} from './adapters/codex/codex-plugin-identity.js';
import {
  CONNECTOR_BOOTSTRAP_SERVICE,
  CONTROL_CENTER_BOOTSTRAP_SERVICE,
} from './composition/control-center-credential.js';
import { BACKUP_KEY_ACCOUNT, BACKUP_KEY_SERVICE } from './composition/backup-archive.js';
import { executeTestDataReset, planTestDataReset } from './composition/test-data-reset.js';
import { defaultMigrationsDir } from './composition/paths.js';

export { openControlCenter } from './composition/control-center-launcher.js';

export interface CliFlags {
  dataDir?: string | undefined;
  port?: number | undefined;
  noOpen: boolean;
  backupPath?: string | undefined;
  resetMode?: 'plan' | 'execute' | undefined;
  planDigest?: string | undefined;
}

export interface CliInvocation {
  command: 'serve' | 'open' | 'doctor' | 'restore' | 'install' | 'repair' | 'uninstall' | 'reset-test-data';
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
  const flags: CliFlags = { noOpen: false };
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
    } else if (arg === '--plan' || arg === '--execute') {
      if (command !== 'reset-test-data' || flags.resetMode !== undefined) {
        throw new Error(`${arg} is only valid once with dev reset-test-data`);
      }
      flags.resetMode = arg === '--plan' ? 'plan' : 'execute';
    } else if (arg === '--plan-digest') {
      if (command !== 'reset-test-data') {
        throw new Error('--plan-digest is only valid with dev reset-test-data');
      }
      flags.planDigest = requiredValue(args, index, '--plan-digest');
      index += 1;
    } else {
      throw new Error(`unknown argument: ${arg ?? ''}`);
    }
  }
  if (command === 'restore' && flags.backupPath === undefined) {
    throw new Error('restore requires --backup FILE');
  }
  if (command === 'reset-test-data') {
    if (flags.dataDir === undefined || flags.resetMode === undefined) {
      throw new Error('dev reset-test-data requires --data-dir and exactly one of --plan/--execute');
    }
    if (flags.resetMode === 'execute' && flags.planDigest === undefined) {
      throw new Error('dev reset-test-data --execute requires --plan-digest');
    }
    if (flags.resetMode === 'plan' && flags.planDigest !== undefined) {
      throw new Error('--plan-digest is not valid with --plan');
    }
  }
  return flags;
}

export function parseCliArguments(args: string[]): CliInvocation {
  const first = args[0];
  const commands = ['serve', 'open', 'doctor', 'restore', 'install', 'repair', 'uninstall'] as const;
  let command: CliInvocation['command'];
  let flagArgs: string[];
  if (first === 'dev' && args[1] === 'reset-test-data') {
    command = 'reset-test-data';
    flagArgs = args.slice(2);
  } else if (first === undefined || first.startsWith('-')) {
    command = 'serve';
    flagArgs = args;
  } else if ((commands as readonly string[]).includes(first)) {
    command = first as CliInvocation['command'];
    flagArgs = args.slice(1);
  } else {
    throw new Error(`unknown command: ${first}`);
  }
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
    '  sapilume restore --backup FILE [--data-dir DIR]',
    '  sapilume install [--data-dir DIR]    (supported host platform)',
    '  sapilume repair [--data-dir DIR]     (supported host platform)',
    '  sapilume uninstall [--data-dir DIR]  (supported host platform)',
    '  sapilume dev reset-test-data --data-dir DIR --plan',
    '  sapilume dev reset-test-data --data-dir DIR --execute --plan-digest SHA256',
  ].join('\n');
}

export function executeServeCommand(
  flags: CliFlags,
  platform: PlatformAdapter,
): Promise<RunningCore> {
  return startCore({ ...toStartCoreOptions(flags), platform });
}

async function commandServe(flags: CliFlags): Promise<void> {
  const core = await executeServeCommand(flags, createDefaultPlatformAdapter());
  console.log(`Sapilume Control Center: ${core.url}`);
  const shutdown = createCoreShutdownHandler(core);
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

/**
 * One signal starts one shutdown. Cleanup rejection is consumed, reported and
 * converted to a non-zero exit instead of becoming an unhandled promise.
 */
export function createCoreShutdownHandler(
  core: Pick<RunningCore, 'close'>,
  ports: {
    exit(code: number): void;
    reportError(message: string): void;
  } = {
    exit: (code) => process.exit(code),
    reportError: (message) => console.error(message),
  },
): () => void {
  let shutdownStarted = false;
  return () => {
    if (shutdownStarted) {
      return;
    }
    shutdownStarted = true;
    void core.close().then(
      () => ports.exit(0),
      (error: unknown) => {
        ports.reportError(
          `Sapilume core shutdown failed: ${error instanceof Error ? error.message : String(error)}`,
        );
        ports.exit(1);
      },
    );
  };
}

export function executeOpenCommand(
  flags: CliFlags,
  platform: PlatformAdapter,
): Promise<OpenedControlCenter> {
  return openControlCenter(flags, platform);
}

async function commandOpen(flags: CliFlags): Promise<void> {
  try {
    const opened = await executeOpenCommand(flags, createDefaultPlatformAdapter());
    console.log(`Opened ${opened.canonicalUrl}`);
  } catch (error) {
    // Opening needs a running core; when it fails, give the offline
    // diagnostics immediately instead of a bare error line.
    console.error(error instanceof Error ? error.message : String(error));
    console.log(await executeDoctorCommand(flags, createDefaultPlatformAdapter()));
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
  console.log(await executeDoctorCommand(flags, createDefaultPlatformAdapter()));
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
    platform,
  });
}

/**
 * Reject before resolving any layout or constructing an installer so an
 * unsupported host cannot mutate an Agent configuration and then fail in a
 * platform-specific startup command.
 */
export function requireInstallLifecyclePlatform(
  platform: PlatformAdapter,
): InstallLifecyclePlatformAdapter {
  if (!isInstallLifecyclePlatformAdapter(platform)) {
    throw new Error(
      `SAPILUME_INSTALL_LIFECYCLE_UNSUPPORTED_PLATFORM: install, repair, and uninstall are unavailable on ${platform.kind}; no Agent configuration was changed.`,
    );
  }
  return platform;
}

/** Builds the production installer for the resolved layout. */
function buildInstaller(
  layout: InstallLayout,
  platform: InstallLifecyclePlatformAdapter,
): SapilumeInstaller {
  const claudeCodeHooks = new ClaudeCodeHookInstaller(layout.claudeCodeHome, {
    nodePath: layout.nodePath,
    bridgeMainPath: layout.claudeCodeBridgeMainPath,
  });
  const openCodePlugin = new OpenCodePluginInstaller(layout.openCodeConfigDir, {
    bridgePluginPath: layout.openCodeBridgePluginPath,
    installationIdPath: join(layout.openCodeConfigDir, 'plugins', OPENCODE_INSTALLATION_ID_FILENAME),
    installationId: openCodeInstallationIdForDataDir(layout.dataDir),
  });
  const hermesPlugin = new HermesPluginInstaller(layout.hermesHome, {
    nodePath: layout.nodePath,
    bridgeMainPath: layout.hermesBridgeMainPath,
    dataDir: layout.dataDir,
    installationIdPath: join(layout.hermesHome, 'plugins', 'sapilume', HERMES_INSTALLATION_ID_FILENAME),
    installationId: hermesInstallationIdForDataDir(layout.dataDir),
  });
  const clinePlugin = new ClinePluginInstaller(join(layout.clineHome, 'plugins'), {
    bridgePluginPath: layout.clineBridgePluginPath,
    dataDir: layout.dataDir,
    installationIdPath: join(layout.clineHome, 'plugins', CLINE_INSTALLATION_ID_FILENAME),
    installationId: clineInstallationIdForDataDir(layout.dataDir),
  });
  const openClawPluginRoot = defaultOpenClawPluginRoot(layout.dataDir);
  const openClawPlugin = new OpenClawPluginInstaller({
    bridgePluginPath: layout.openClawBridgePluginPath,
    dataDir: layout.dataDir,
    installationIdPath: join(openClawPluginRoot, OPENCLAW_INSTALLATION_ID_FILENAME),
    installationId: openClawInstallationIdForDataDir(layout.dataDir),
  }, {
    environment: { ...process.env, OPENCLAW_STATE_DIR: layout.openClawStateDir, OPENCLAW_CONFIG_PATH: layout.openClawConfigPath },
    timeoutMs: config.codexCliMutationTimeoutMs.value,
  });
  return new SapilumeInstaller(layout, {
    launcher: platform.createCoreLauncher(layout),
    claudeCodeHooks: {
      agentType: CLAUDE_CODE_AGENT_TYPE,
      claudeDir: layout.claudeCodeHome,
      bridgeMainPath: layout.claudeCodeBridgeMainPath,
      installOrRepair: () => claudeCodeHooks.installOrRepair(),
      uninstall: () => claudeCodeHooks.uninstall(),
      residue: () => claudeCodeHooks.residue(),
    },
    openCodePlugin: {
      agentType: OPENCODE_AGENT_TYPE,
      pluginDir: openCodePlugin.pluginDir(),
      bridgePluginPath: layout.openCodeBridgePluginPath,
      installOrRepair: () => openCodePlugin.installOrRepair(),
      uninstall: () => openCodePlugin.uninstall(),
      residue: () => openCodePlugin.residue(),
    },
    hermesPlugin: {
      agentType: HERMES_AGENT_TYPE,
      pluginDir: hermesPlugin.pluginDir(),
      entryPath: hermesPlugin.entryPath(),
      bridgeMainPath: layout.hermesBridgeMainPath,
      installOrRepair: () => hermesPlugin.installOrRepair(),
      uninstall: () => hermesPlugin.uninstall(),
      residue: () => hermesPlugin.residue(),
    },
    clinePlugin: {
      agentType: CLINE_AGENT_TYPE,
      pluginDir: join(layout.clineHome, 'plugins'),
      pluginPath: clinePlugin.pluginPath(),
      sessionShutdownHookPath: clinePlugin.sessionShutdownHookPath(),
      bridgePluginPath: layout.clineBridgePluginPath,
      installOrRepair: () => clinePlugin.installOrRepair(),
      uninstall: () => clinePlugin.uninstall(),
      residue: () => clinePlugin.residue(),
    },
    openClawPlugin: {
      agentType: OPENCLAW_AGENT_TYPE,
      pluginRoot: openClawPlugin.pluginRoot(),
      bridgePluginPath: layout.openClawBridgePluginPath,
      installOrRepair: () => openClawPlugin.installOrRepair(),
      uninstall: () => openClawPlugin.uninstall(),
      residue: () => openClawPlugin.residue(),
    },
    pluginInstaller: new CodexPluginInstaller(
      {
        templatesDir: layout.templatesDir,
        nodePath: layout.nodePath,
        bridgeMainPath: layout.bridgeMainPath,
      },
      new ProcessCodexCliRunner(config.codexCliMutationTimeoutMs.value),
    ),
    supervision: new RuntimeFileCoreSupervision(layout.dataDir),
    probePlugin: () =>
      new FileCodexPluginProbe(layout.codexHome, {
        nodePath: layout.nodePath,
        bridgeMainPath: layout.bridgeMainPath,
      }).probeCodexPlugin(),
    credentials: platform.credentials,
    credentialStoreLabel: platform.credentialStoreLabel,
  });
}

export function executeInstallCommand(
  flags: CliFlags,
  platform: PlatformAdapter,
): Promise<void> {
  const lifecyclePlatform = requireInstallLifecyclePlatform(platform);
  return buildInstaller(lifecyclePlatform.resolveInstallLayout(process.env, flags.dataDir), lifecyclePlatform).install();
}

export function executeRepairCommand(flags: CliFlags, platform: PlatformAdapter): Promise<void> {
  const lifecyclePlatform = requireInstallLifecyclePlatform(platform);
  return buildInstaller(lifecyclePlatform.resolveInstallLayout(process.env, flags.dataDir), lifecyclePlatform).repair();
}

export function executeUninstallCommand(
  flags: CliFlags,
  platform: PlatformAdapter,
): Promise<void> {
  const lifecyclePlatform = requireInstallLifecyclePlatform(platform);
  return buildInstaller(lifecyclePlatform.resolveInstallLayout(process.env, flags.dataDir), lifecyclePlatform).uninstall();
}

async function commandRestore(flags: CliFlags): Promise<void> {
  try {
    const result = await executeRestoreCommand(flags, createDefaultPlatformAdapter());
    const when = new Date(result.backup.createdAtMs).toISOString();
    const inventory = result.backup.inventory;
    console.log(
      `Restored global backup from ${when} (sources: ${inventory.sources}, revisions: ${inventory.sourceRevisions}, cognitions: ${inventory.cognitions}).`,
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
  } else if (command === 'reset-test-data') {
    commandResetTestData(flags);
  } else if (command === 'install' || command === 'repair' || command === 'uninstall') {
    await commandInstallLifecycle(command, flags);
  } else {
    console.error(usage());
    process.exit(1);
  }
}

function commandResetTestData(flags: CliFlags): void {
  const dataDir = flags.dataDir;
  if (dataDir === undefined || flags.resetMode === undefined) {
    throw new Error('reset-test-data flags were not validated');
  }
  const platform = createDefaultPlatformAdapter();
  if (flags.resetMode === 'plan') {
    console.log(JSON.stringify(planTestDataReset({
      dataDir,
      defaultProductionDataDir: platform.defaultDataDir(),
    }), null, 2));
    return;
  }
  const result = executeTestDataReset({
    dataDir,
    planDigest: flags.planDigest!,
    defaultProductionDataDir: platform.defaultDataDir(),
    migrationsDir: defaultMigrationsDir,
  });
  console.log(JSON.stringify(result, null, 2));
}

async function commandInstallLifecycle(
  command: 'install' | 'repair' | 'uninstall',
  flags: CliFlags,
): Promise<void> {
  const platform = requireInstallLifecyclePlatform(createDefaultPlatformAdapter());
  const layout = platform.resolveInstallLayout(process.env, flags.dataDir);
  console.log(formatInstallLifecycleTargets(command, layout, platform));
  if (command === 'install') {
    await executeInstallCommand(flags, platform);
    console.log(
      'Sapilume installed: Codex plugin, Claude Code Hooks, and OpenCode plugin are configured; the native Core service is loaded. ' +
        'The Control Center opens once automatically on the first core start; binding trust completes in each Agent itself.',
    );
  } else if (command === 'repair') {
    await executeRepairCommand(flags, platform);
    console.log('Sapilume repair complete: Codex plugin, Claude Code Hooks, OpenCode plugin, and the native Core service verified or restored.');
  } else {
    await executeUninstallCommand(flags, platform);
    console.log(
      'Sapilume uninstalled: native Core service, Codex plugin, Sapilume-owned Claude Code Hooks, and Sapilume-owned OpenCode plugin removed. Your data directory was kept.',
    );
  }
}

/** Exact mutation boundary printed before install, repair or uninstall starts. */
export function formatInstallLifecycleTargets(
  command: 'install' | 'repair' | 'uninstall',
  layout: InstallLayout,
  platform: InstallLifecyclePlatformAdapter,
): string {
  const bootstrapAccount = bootstrapCredentialAccount(layout.dataDir);
  const bindingAccount = agentBindingCredentialAccount(layout.dataDir, CODEX_AGENT_TYPE);
  const claudeBindingAccount = agentBindingCredentialAccount(layout.dataDir, CLAUDE_CODE_AGENT_TYPE);
  const openCodeBindingAccount = agentBindingCredentialAccount(layout.dataDir, OPENCODE_AGENT_TYPE);
  const bootstrapAction = command === 'uninstall' ? 'delete' : 'core start creates or verifies';
  const bindingAction =
    command === 'uninstall' ? 'delete' : 'created only when the corresponding Agent binding succeeds';
  const coreDiagnostics = platform.kind === 'windows'
    ? `- Task Scheduler diagnostics: ${layout.coreServiceDefinitionPath} (Last Run Result and History; P2-06B does not redirect stdout/stderr to files)`
    : `- Core service logs: ${join(layout.dataDir, 'logs', 'core.stdout.log')} · ${join(layout.dataDir, 'logs', 'core.stderr.log')}`;
  return [
    `Planned ${command} targets (reported before mutation):`,
    `- Sapilume data directory: ${layout.dataDir} (preserved by uninstall)`,
    `- SQLite user data: ${join(layout.dataDir, 'sapilume.db')} (preserved by uninstall)`,
    `- Sapilume control files: ${join(layout.dataDir, 'installation.identity.json')} · ${join(layout.dataDir, 'external-change-inventory.json')} · ${join(layout.dataDir, 'control-center.runtime.json')}`,
    `- Temporary uninstall owner marker: ${join(layout.dataDir, 'uninstall.in-progress')}`,
    coreDiagnostics,
    `- Codex profile: ${layout.codexHome}`,
    `- Codex marketplace: ${CODEX_MARKETPLACE_NAME} -> ${join(layout.dataDir, 'codex-marketplace')}`,
    `- Codex plugin: ${CODEX_PLUGIN_ID}`,
    `- Claude Code profile: ${layout.claudeCodeHome}`,
    `- Claude Code Hook entries: ${join(layout.claudeCodeHome, 'settings.json')} (SessionStart · UserPromptSubmit · SessionEnd only)`,
    `- Claude Code installation identity: ${join(layout.claudeCodeHome, CLAUDE_CODE_INSTALLATION_ID_FILENAME)}`,
    `- OpenCode profile: ${layout.openCodeConfigDir}`,
    `- OpenCode global plugin entry: ${join(layout.openCodeConfigDir, 'plugins', OPENCODE_PLUGIN_FILENAME)}`,
    `- OpenCode installation identity: ${join(layout.openCodeConfigDir, 'plugins', OPENCODE_INSTALLATION_ID_FILENAME)}`,
    `- Native Core service: ${layout.coreServiceId} -> ${layout.coreServiceDefinitionPath}`,
    `- ${platform.credentialStoreLabel} ${bootstrapAction}: ${CONTROL_CENTER_BOOTSTRAP_SERVICE} / ${bootstrapAccount}`,
    `- ${platform.credentialStoreLabel} ${bootstrapAction}: ${CONNECTOR_BOOTSTRAP_SERVICE} / ${bootstrapAccount}`,
    `- ${platform.credentialStoreLabel} ${bindingAction}: ${AGENT_BINDING_CREDENTIAL_SERVICE} / ${bindingAccount}`,
    `- ${platform.credentialStoreLabel} ${bindingAction}: ${AGENT_BINDING_CREDENTIAL_SERVICE} / ${claudeBindingAccount}`,
    `- ${platform.credentialStoreLabel} ${bindingAction}: ${AGENT_BINDING_CREDENTIAL_SERVICE} / ${openCodeBindingAccount}`,
    `- ${platform.credentialStoreLabel} preserved: ${BACKUP_KEY_SERVICE} / ${BACKUP_KEY_ACCOUNT} (keeps existing backups restorable)`,
    `- Runtime references (read-only): node ${layout.nodePath} · core ${layout.coreMainPath} · Codex bridge ${layout.bridgeMainPath} · Claude bridge ${layout.claudeCodeBridgeMainPath} · OpenCode plugin ${layout.openCodeBridgePluginPath} · templates ${layout.templatesDir}`,
  ].join('\n');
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
