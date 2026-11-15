import type { InstallContainerKey, InstallLogStream } from './installation-owned-preparation-contract.js';
import { readUtf8RegularFileNoFollow } from '@sapilume/agent-connector-bridge/safe-files';
import { readStableLauncherStore } from './stable-launcher-store.js';
import { INSTALLATION_LIFECYCLE_MAX_FILE_BYTES } from './installation-lifecycle-limits.js';
import { isSupportedNodeVersion } from './node-runtime-policy.js';
import { homedir } from 'node:os';
import { join, resolve, win32 } from 'node:path';
import { defaultClineHome } from '@sapilume/agent-connector-bridge/cline-profile-paths';
import { CLINE_INSTALLATION_ID_FILENAME } from '@sapilume/contracts/cline-connector-extension-contract';
import { HERMES_INSTALLATION_ID_FILENAME } from '@sapilume/contracts/hermes-connector-extension-contract';
import { OPENCODE_INSTALLATION_ID_FILENAME } from '@sapilume/contracts/opencode-connector-extension-contract';
import type { CoreServiceDescriptor } from '@sapilume/agent-connector-bridge/core-service';
import { defaultMacosCoreServiceLocation } from '@sapilume/agent-connector-bridge/macos-core-service';
import { defaultWindowsCoreServiceLocation } from '@sapilume/agent-connector-bridge/windows-core-service';
import { defaultHermesHome } from '../adapters/hermes/hermes-paths.js';
import { defaultOpenClawConfigPath, defaultOpenClawStateDir } from '../adapters/openclaw/openclaw-paths.js';
import { defaultOpenCodeConfigDir } from '../adapters/opencode/opencode-paths.js';
import {
  codexPluginTemplatesDir,
  corePackageDir,
  defaultClaudeCodeBridgeMainPath,
  defaultClineBridgePluginPath,
  defaultCodexBridgeMainPath,
  defaultHermesBridgeMainPath,
  defaultOpenClawBridgePluginPath,
  defaultOpenCodeBridgePluginPath,
} from './paths.js';

export interface InstallLayout {
  readonly homeDir: string;
  readonly installationRoot: string;
  readonly controlRoot: string;
  readonly generationsRoot: string;
  readonly managedOutputRoot: string;
  readonly lifecycleStorePath: string;
  readonly lifecycleLockPath: string;
  readonly stableRuntimeRoot: string;
  readonly stableRuntimeEntrypointPath: string;
  readonly stableLauncherPath: string;
  readonly externalAssetsRoot: string;
  readonly externalAssetsInventoryPath: string;
  readonly runtimeDescriptorPath: string;
  readonly stdoutPath: string;
  readonly stderrPath: string;
  readonly managedBackupRoot: string;
  readonly managedExportRoot: string;
  readonly dataDir: string;
  readonly codexHome: string;
  readonly claudeCodeHome: string;
  readonly openCodeConfigDir: string;
  readonly hermesHome: string;
  readonly clineHome: string;
  readonly openClawStateDir: string;
  readonly openClawConfigPath: string;
  readonly nodePath: string;
  readonly coreMainPath: string;
  readonly bridgeMainPath: string;
  readonly claudeCodeBridgeMainPath: string;
  readonly openCodeBridgePluginPath: string;
  readonly hermesBridgeMainPath: string;
  readonly clineBridgePluginPath: string;
  readonly openClawBridgePluginPath: string;
  readonly templatesDir: string;
  readonly coreServiceId: string;
  readonly coreServiceDefinitionPath: string;
}

/** Stable Agent paths shared by managed installation and runtime observation. */
export function managedAgentPaths(layout: InstallLayout) {
  const openCodePluginDir = join(layout.openCodeConfigDir, 'plugins');
  const hermesPluginDir = join(layout.hermesHome, 'plugins', 'sapilume');
  const clinePluginDir = join(layout.clineHome, 'plugins');
  return {
    openCodePluginDir,
    openCodeInstallationIdPath: join(openCodePluginDir, OPENCODE_INSTALLATION_ID_FILENAME),
    hermesPluginDir,
    hermesInstallationIdPath: join(hermesPluginDir, HERMES_INSTALLATION_ID_FILENAME),
    clinePluginDir,
    clineInstallationIdPath: join(clinePluginDir, CLINE_INSTALLATION_ID_FILENAME),
    nodePath: layout.stableRuntimeEntrypointPath,
    dataDir: join(layout.controlRoot, 'runtime'),
    codexMarketplace: join(layout.controlRoot, 'codex-marketplace'),
    openClawPluginRoot: join(layout.controlRoot, 'openclaw-plugin'),
    assets: {
      'codex-marketplace': join(layout.externalAssetsRoot, 'codex-marketplace'),
      'codex-connector/main.js': join(layout.externalAssetsRoot, 'codex-connector', 'main.js'),
      'claude-code-connector/main.js': join(layout.externalAssetsRoot, 'claude-code-connector', 'main.js'),
      'workbuddy-connector/main.js': join(layout.externalAssetsRoot, 'workbuddy-connector', 'main.js'),
      'opencode-connector/plugin.js': join(layout.externalAssetsRoot, 'opencode-connector', 'plugin.js'),
      'hermes-connector/main.js': join(layout.externalAssetsRoot, 'hermes-connector', 'main.js'),
      'cline-connector/plugin.js': join(layout.externalAssetsRoot, 'cline-connector', 'plugin.js'),
      'openclaw-connector/plugin.js': join(layout.externalAssetsRoot, 'openclaw-connector', 'plugin.js'),
    },
  };
}

/** Native service bytes are stable across every executable/data pair change. */
export function stableCoreServiceDescriptor(layout: InstallLayout): CoreServiceDescriptor {
  return {
    programArguments: [layout.stableRuntimeEntrypointPath, layout.stableLauncherPath, '--installation-root', layout.installationRoot],
    environment: {},
    stdoutPath: layout.stdoutPath,
    stderrPath: layout.stderrPath,
  };
}

export class InstallLayoutInvalid extends Error {
  readonly code = 'INSTALL_LAYOUT_INVALID';

  constructor(readonly field: string) {
    super(`Sapilume install layout requires a non-empty ${field} path`);
    this.name = 'InstallLayoutInvalid';
  }
}

function absoluteLayoutPath(value: string, field: string): string {
  if (value.trim().length === 0) throw new InstallLayoutInvalid(field);
  return resolve(value);
}

function absoluteWindowsLayoutPath(value: string, field: string): string {
  if (value.trim().length === 0 || !win32.isAbsolute(value)) {
    throw new InstallLayoutInvalid(field);
  }
  return win32.normalize(value);
}

function installationRuntimeRoot(controlRoot: string, storePath: string, platform: 'darwin' | 'win32', arch: NodeJS.Architecture): string {
  const pathJoin = platform === 'win32' ? win32.join : join;
  // A persisted installation owns its runtime even when the host or build tools change.
  if (platform === process.platform) {
    try {
      const store = readStableLauncherStore(readUtf8RegularFileNoFollow(storePath, INSTALLATION_LIFECYCLE_MAX_FILE_BYTES).content);
      const runtime = store.launcherControl.stableRuntime;
      if (runtime.platform !== platform || runtime.arch !== arch) throw new InstallLayoutInvalid('runtime platform');
      const expectedRoot = pathJoin(controlRoot, 'runtime', `node-${runtime.nodeVersion}-${platform}-${arch}`);
      if (runtime.root !== expectedRoot) throw new InstallLayoutInvalid('runtime root');
      return expectedRoot;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
  let nodeVersion = process.versions.node;
  // Before build there is no installable artifact; the CLI version names only the intended fresh target.
  try {
    nodeVersion = readUtf8RegularFileNoFollow(join(corePackageDir, 'dist', 'stable-runtime', 'node-version'), 128).content.trim();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  if (!isSupportedNodeVersion(nodeVersion)) throw new InstallLayoutInvalid('supported Node version');
  return pathJoin(controlRoot, 'runtime', `node-${nodeVersion}-${platform}-${arch}`);
}

function lifecycleTopology(
  installationRoot: string,
  platform: 'darwin' | 'win32',
  arch: NodeJS.Architecture,
): Pick<
  InstallLayout,
  | 'installationRoot'
  | 'controlRoot'
  | 'generationsRoot'
  | 'managedOutputRoot'
  | 'lifecycleStorePath'
  | 'lifecycleLockPath'
  | 'stableRuntimeRoot'
  | 'stableRuntimeEntrypointPath'
  | 'stableLauncherPath'
  | 'runtimeDescriptorPath'
  | 'externalAssetsRoot'
  | 'externalAssetsInventoryPath'
  | 'stdoutPath'
  | 'stderrPath'
  | 'managedBackupRoot'
  | 'managedExportRoot'
> {
  if ((arch !== 'x64' && arch !== 'arm64') || (platform === 'win32' && arch !== 'x64')) {
    throw new InstallLayoutInvalid('supported architecture');
  }
  const pathJoin = platform === 'win32' ? win32.join : join;
  const controlRoot = pathJoin(installationRoot, 'control');
  const generationsRoot = pathJoin(installationRoot, 'generations');
  const managedOutputRoot = pathJoin(installationRoot, 'managed');
  const lifecycleStorePath = pathJoin(controlRoot, 'installation-lifecycle.json');
  const stableRuntimeRoot = installationRuntimeRoot(controlRoot, lifecycleStorePath, platform, arch);
  return {
    installationRoot,
    controlRoot,
    generationsRoot,
    managedOutputRoot,
    lifecycleStorePath,
    lifecycleLockPath: pathJoin(controlRoot, 'installation-lifecycle.lock'),
    stableRuntimeRoot,
    stableRuntimeEntrypointPath: platform === 'win32' ? pathJoin(stableRuntimeRoot, 'node.exe') : pathJoin(stableRuntimeRoot, 'bin', 'node'),
    stableLauncherPath: pathJoin(controlRoot, 'launcher', 'sapilume-stable-launcher.cjs'),
    externalAssetsRoot: pathJoin(controlRoot, 'agent-assets'),
    externalAssetsInventoryPath: pathJoin(controlRoot, 'external-assets-inventory.scj1'),
    runtimeDescriptorPath: pathJoin(controlRoot, 'runtime', 'control-center.runtime.json'),
    stdoutPath: pathJoin(controlRoot, 'logs', 'core.stdout.log'),
    stderrPath: pathJoin(controlRoot, 'logs', 'core.stderr.log'),
    managedBackupRoot: pathJoin(managedOutputRoot, 'backups'),
    managedExportRoot: pathJoin(managedOutputRoot, 'exports'),
  };
}

/** Resolves the reference macOS install layout; env overrides keep tests isolated. */
export function resolveInstallLayout(env: NodeJS.ProcessEnv = process.env, dataDirOverride?: string): InstallLayout {
  const homeDir = absoluteLayoutPath(env['HOME'] ?? homedir(), 'HOME');
  const dataDir = absoluteLayoutPath(
    dataDirOverride ?? env['SAPILUME_DATA_DIR'] ?? join(homeDir, 'Library', 'Application Support', 'Sapilume'),
    'data directory',
  );
  const codexHome = absoluteLayoutPath(env['CODEX_HOME'] ?? join(homeDir, '.codex'), 'CODEX_HOME');
  const claudeCodeHome = absoluteLayoutPath(env['CLAUDE_CONFIG_DIR'] ?? join(homeDir, '.claude'), 'CLAUDE_CONFIG_DIR');
  const openCodeConfigDir = absoluteLayoutPath(defaultOpenCodeConfigDir(env), 'OPENCODE_CONFIG_DIR');
  const hermesHome = absoluteLayoutPath(defaultHermesHome(env), 'HERMES_HOME');
  const clineHome = absoluteLayoutPath(defaultClineHome(env), 'CLINE_HOME');
  const openClawStateDir = absoluteLayoutPath(defaultOpenClawStateDir(env), 'OPENCLAW_STATE_DIR');
  const openClawConfigPath = absoluteLayoutPath(defaultOpenClawConfigPath(env), 'OPENCLAW_CONFIG_PATH');
  const coreService = defaultMacosCoreServiceLocation(homeDir);
  return {
    ...lifecycleTopology(dataDir, 'darwin', process.arch),
    homeDir,
    dataDir,
    codexHome,
    claudeCodeHome,
    openCodeConfigDir,
    hermesHome,
    clineHome,
    openClawStateDir,
    openClawConfigPath,
    nodePath: process.execPath,
    coreMainPath: join(corePackageDir, 'dist', 'main.js'),
    bridgeMainPath: defaultCodexBridgeMainPath,
    claudeCodeBridgeMainPath: defaultClaudeCodeBridgeMainPath,
    openCodeBridgePluginPath: defaultOpenCodeBridgePluginPath,
    hermesBridgeMainPath: defaultHermesBridgeMainPath,
    clineBridgePluginPath: defaultClineBridgePluginPath,
    openClawBridgePluginPath: defaultOpenClawBridgePluginPath,
    templatesDir: codexPluginTemplatesDir,
    coreServiceId: coreService.serviceId,
    coreServiceDefinitionPath: coreService.definitionPath,
  };
}

/** Resolves the Windows per-user layout without borrowing macOS paths. */
export function resolveWindowsInstallLayout(env: NodeJS.ProcessEnv = process.env, dataDirOverride?: string): InstallLayout {
  const homeDir = absoluteWindowsLayoutPath(env['USERPROFILE'] ?? homedir(), 'USERPROFILE');
  const localAppData = absoluteWindowsLayoutPath(env['LOCALAPPDATA'] ?? win32.join(homeDir, 'AppData', 'Local'), 'LOCALAPPDATA');
  const windowsEnv = { ...env, HOME: homeDir };
  const dataDir = absoluteWindowsLayoutPath(dataDirOverride ?? env['SAPILUME_DATA_DIR'] ?? win32.join(localAppData, 'Sapilume'), 'data directory');
  const codexHome = absoluteWindowsLayoutPath(env['CODEX_HOME'] ?? win32.join(homeDir, '.codex'), 'CODEX_HOME');
  const claudeCodeHome = absoluteWindowsLayoutPath(env['CLAUDE_CONFIG_DIR'] ?? win32.join(homeDir, '.claude'), 'CLAUDE_CONFIG_DIR');
  const openCodeConfigDir = absoluteWindowsLayoutPath(defaultOpenCodeConfigDir(windowsEnv), 'OPENCODE_CONFIG_DIR');
  const hermesHome = absoluteWindowsLayoutPath(defaultHermesHome(windowsEnv), 'HERMES_HOME');
  const clineHome = absoluteWindowsLayoutPath(defaultClineHome(windowsEnv), 'CLINE_HOME');
  const openClawStateDir = absoluteWindowsLayoutPath(defaultOpenClawStateDir(windowsEnv), 'OPENCLAW_STATE_DIR');
  const openClawConfigPath = absoluteWindowsLayoutPath(defaultOpenClawConfigPath(windowsEnv), 'OPENCLAW_CONFIG_PATH');
  const coreService = defaultWindowsCoreServiceLocation();
  return {
    ...lifecycleTopology(dataDir, 'win32', process.platform === 'win32' ? process.arch : 'x64'),
    homeDir,
    dataDir,
    codexHome,
    claudeCodeHome,
    openCodeConfigDir,
    hermesHome,
    clineHome,
    openClawStateDir,
    openClawConfigPath,
    nodePath: process.execPath,
    coreMainPath: join(corePackageDir, 'dist', 'main.js'),
    bridgeMainPath: defaultCodexBridgeMainPath,
    claudeCodeBridgeMainPath: defaultClaudeCodeBridgeMainPath,
    openCodeBridgePluginPath: defaultOpenCodeBridgePluginPath,
    hermesBridgeMainPath: defaultHermesBridgeMainPath,
    clineBridgePluginPath: defaultClineBridgePluginPath,
    openClawBridgePluginPath: defaultOpenClawBridgePluginPath,
    templatesDir: codexPluginTemplatesDir,
    coreServiceId: coreService.serviceId,
    coreServiceDefinitionPath: coreService.definitionRef,
  };
}

export function installContainerPath(layout: Pick<InstallLayout, 'installationRoot' | 'generationsRoot' | 'controlRoot'>, key: InstallContainerKey): string {
  const paths: Record<InstallContainerKey, string> = {
    GENERATIONS: layout.generationsRoot,
    EXECUTABLE_PARENT: join(layout.generationsRoot, 'executable'),
    DATA_PARENT: join(layout.generationsRoot, 'data'),
    RUNTIME_PARENT: join(layout.controlRoot, 'runtime'),
    LAUNCHER_PARENT: join(layout.controlRoot, 'launcher'),
    OPERATIONS_PARENT: join(layout.controlRoot, 'operations'),
    LOGS_PARENT: join(layout.controlRoot, 'logs'),
  };
  return paths[key];
}

export function installLogPath(layout: Pick<InstallLayout, 'stdoutPath' | 'stderrPath'>, stream: InstallLogStream): string {
  return stream === 'STDOUT' ? layout.stdoutPath : layout.stderrPath;
}
