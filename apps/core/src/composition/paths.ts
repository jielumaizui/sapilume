import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// src/composition and dist/composition sit at the same depth, so these
// resolve identically for vitest (ts) and built output (js).
const here = dirname(fileURLToPath(import.meta.url));

export const corePackageDir = resolve(here, '..', '..');
export const corePackageJsonUrl = new URL('../../package.json', import.meta.url);
export const repoRootDir = resolve(corePackageDir, '..', '..');
export const defaultMigrationsDir = join(repoRootDir, 'db', 'global-migrations');
export const defaultRestoreSchemaClassificationPath = join(repoRootDir, 'scripts', 'p2-restore-schema-classification.v1.json');
export const defaultControlCenterUiDir = join(repoRootDir, 'apps', 'control-center', 'dist');
export const databaseBackupEntrypoint = join(corePackageDir, 'dist', 'adapters', 'sqlite', 'database-backup-entry.js');
export const databaseCheckpointEntrypoint = join(
  corePackageDir,
  'dist',
  'adapters',
  'sqlite',
  process.platform === 'darwin' ? 'database-checkpoint' : 'database-checkpoint-entry.js',
);
export const databaseIntegrityEntrypoint = join(corePackageDir, 'dist', 'adapters', 'sqlite', 'database-integrity-entry.js');
export const capabilityRuntimeEntrypoint = join(corePackageDir, 'dist', 'adapters', 'capability-runtime', 'quickjs-child-entry.blob');
export const capabilityRuntimeContractFiles = [
  capabilityRuntimeEntrypoint,
  join(dirname(capabilityRuntimeEntrypoint), 'quickjs-child-entry.cjs'),
  join(dirname(capabilityRuntimeEntrypoint), 'capability_exit.node'),
  ...['quickjs-contract.js', 'quickjs-guest.js', 'quickjs-bootstrap.js', 'quickjs-fence.js'].map((name) => join(dirname(capabilityRuntimeEntrypoint), name)),
  join(corePackageDir, 'dist', 'modules', 'action', 'applicability-guard-contract.js'),
  join(corePackageDir, 'dist', 'modules', 'action', 'pure-computation.js'),
  join(corePackageDir, 'dist', 'composition', 'bounded-child-process.js'),
  join(repoRootDir, 'packages', 'agent-connector-bridge', 'build', 'Release', 'secure_files.node'),
];
export const codexPluginTemplatesDir = join(repoRootDir, 'integrations', 'codex-marketplace');
export const defaultCodexBridgeMainPath = join(repoRootDir, 'apps', 'codex-connector', 'dist', 'main.js');
export const defaultClaudeCodeBridgeMainPath = join(repoRootDir, 'apps', 'claude-code-connector', 'dist', 'main.js');
export const defaultOpenCodeBridgePluginPath = join(repoRootDir, 'apps', 'opencode-connector', 'dist', 'plugin.js');
export const defaultHermesBridgeMainPath = join(repoRootDir, 'apps', 'hermes-connector', 'dist', 'main.js');
export const defaultClineBridgePluginPath = join(repoRootDir, 'apps', 'cline-connector', 'dist', 'plugin.js');
export const defaultOpenClawBridgePluginPath = join(repoRootDir, 'apps', 'openclaw-connector', 'dist', 'plugin.js');
export const defaultWindowsOfficeSandboxLauncherPath = join(
  repoRootDir,
  'packages',
  'agent-connector-bridge',
  'build',
  'Release',
  'windows_office_sandbox_launcher.exe',
);

export const defaultWorkBuddyBridgeMainPath = join(repoRootDir, 'apps', 'workbuddy-connector', 'dist', 'main.js');
