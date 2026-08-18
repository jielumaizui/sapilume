import { homedir } from 'node:os';
import { join, resolve, win32 } from 'node:path';
import { defaultMacosCoreServiceLocation } from '@sapilume/agent-connector-bridge/macos-core-service';
import { defaultWindowsCoreServiceLocation } from '@sapilume/agent-connector-bridge/windows-core-service';
import { defaultOpenCodeConfigDir } from '../adapters/opencode/opencode-paths.js';
import { defaultHermesHome } from '../adapters/hermes/hermes-paths.js';
import { defaultClineHome } from '../adapters/cline/cline-paths.js';
import { defaultOpenClawConfigPath, defaultOpenClawStateDir } from '../adapters/openclaw/openclaw-paths.js';
import {
  codexPluginTemplatesDir,
  corePackageDir,
  defaultClaudeCodeBridgeMainPath,
  defaultCodexBridgeMainPath,
  defaultClineBridgePluginPath,
  defaultHermesBridgeMainPath,
  defaultOpenCodeBridgePluginPath,
  defaultOpenClawBridgePluginPath,
} from './paths.js';

export interface InstallLayout {
  readonly homeDir: string;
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

/** Resolves the reference macOS install layout; env overrides keep tests isolated. */
export function resolveInstallLayout(
  env: NodeJS.ProcessEnv = process.env,
  dataDirOverride?: string,
): InstallLayout {
  const homeDir = absoluteLayoutPath(env['HOME'] ?? homedir(), 'HOME');
  const dataDir = absoluteLayoutPath(
    dataDirOverride ?? env['SAPILUME_DATA_DIR'] ??
      join(homeDir, 'Library', 'Application Support', 'Sapilume'),
    'data directory',
  );
  const codexHome = absoluteLayoutPath(env['CODEX_HOME'] ?? join(homeDir, '.codex'), 'CODEX_HOME');
  const claudeCodeHome = absoluteLayoutPath(
    env['CLAUDE_CONFIG_DIR'] ?? join(homeDir, '.claude'),
    'CLAUDE_CONFIG_DIR',
  );
  const openCodeConfigDir = absoluteLayoutPath(
    defaultOpenCodeConfigDir(env),
    'OPENCODE_CONFIG_DIR',
  );
  const hermesHome = absoluteLayoutPath(defaultHermesHome(env), 'HERMES_HOME');
  const clineHome = absoluteLayoutPath(defaultClineHome(env), 'CLINE_HOME');
  const openClawStateDir = absoluteLayoutPath(defaultOpenClawStateDir(env), 'OPENCLAW_STATE_DIR');
  const openClawConfigPath = absoluteLayoutPath(defaultOpenClawConfigPath(env), 'OPENCLAW_CONFIG_PATH');
  const coreService = defaultMacosCoreServiceLocation(homeDir);
  return {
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
export function resolveWindowsInstallLayout(
  env: NodeJS.ProcessEnv = process.env,
  dataDirOverride?: string,
): InstallLayout {
  const homeDir = absoluteWindowsLayoutPath(env['USERPROFILE'] ?? homedir(), 'USERPROFILE');
  const localAppData = absoluteWindowsLayoutPath(
    env['LOCALAPPDATA'] ?? win32.join(homeDir, 'AppData', 'Local'),
    'LOCALAPPDATA',
  );
  const windowsEnv = { ...env, HOME: homeDir };
  const dataDir = absoluteWindowsLayoutPath(
    dataDirOverride ?? env['SAPILUME_DATA_DIR'] ?? win32.join(localAppData, 'Sapilume'),
    'data directory',
  );
  const codexHome = absoluteWindowsLayoutPath(env['CODEX_HOME'] ?? win32.join(homeDir, '.codex'), 'CODEX_HOME');
  const claudeCodeHome = absoluteWindowsLayoutPath(
    env['CLAUDE_CONFIG_DIR'] ?? win32.join(homeDir, '.claude'),
    'CLAUDE_CONFIG_DIR',
  );
  const openCodeConfigDir = absoluteWindowsLayoutPath(defaultOpenCodeConfigDir(windowsEnv), 'OPENCODE_CONFIG_DIR');
  const hermesHome = absoluteWindowsLayoutPath(defaultHermesHome(windowsEnv), 'HERMES_HOME');
  const clineHome = absoluteWindowsLayoutPath(defaultClineHome(windowsEnv), 'CLINE_HOME');
  const openClawStateDir = absoluteWindowsLayoutPath(defaultOpenClawStateDir(windowsEnv), 'OPENCLAW_STATE_DIR');
  const openClawConfigPath = absoluteWindowsLayoutPath(defaultOpenClawConfigPath(windowsEnv), 'OPENCLAW_CONFIG_PATH');
  const coreService = defaultWindowsCoreServiceLocation();
  return {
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
