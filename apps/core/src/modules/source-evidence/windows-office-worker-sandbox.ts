import { existsSync, realpathSync } from 'node:fs';
import { dirname, join, parse } from 'node:path';
import type { OfficeWorkerLaunch } from './office-worker-sandbox.js';

export interface WindowsOfficeWorkerLaunchInput {
  readonly entryPath: string;
  readonly launcherPath: string;
  readonly memoryMb: number;
  readonly nodePath: string;
  readonly profileName: string;
  readonly stagingDir: string;
}

function pathAliases(path: string): string[] {
  return [...new Set([path, realpathSync(path)])];
}

function runtimeReadRoots(entryPath: string): string[] {
  const roots = new Set<string>([entryPath]);
  const filesystemRoot = parse(entryPath).root;
  let current = dirname(entryPath);
  while (current !== filesystemRoot) {
    const packageJson = join(current, 'package.json');
    if (existsSync(packageJson)) roots.add(packageJson);
    const nodeModules = join(current, 'node_modules');
    if (existsSync(nodeModules)) roots.add(nodeModules);
    current = dirname(current);
  }
  return [...roots];
}

function processEnvironment(): Record<string, string> {
  const environment: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined && /^(?:APPDATA|ComSpec|LOCALAPPDATA|Path|PATHEXT|SystemDrive|SystemRoot|TEMP|TMP|USERPROFILE|windir)$/iu.test(key)) {
      environment[key] = value;
    }
  }
  return environment;
}

/** Windows-only AppContainer launcher strategy for the Office parser. */
export function windowsOfficeWorkerLaunch(input: WindowsOfficeWorkerLaunchInput): OfficeWorkerLaunch {
  const stagingPaths = pathAliases(input.stagingDir);
  const permissions = [
    `--max-old-space-size=${input.memoryMb}`,
    '--preserve-symlinks',
    '--preserve-symlinks-main',
    '--permission',
    ...runtimeReadRoots(input.entryPath).map((path) => `--allow-fs-read=${path}`),
    ...stagingPaths.map((path) => `--allow-fs-read=${path}`),
    ...stagingPaths.map((path) => `--allow-fs-write=${path}`),
  ];
  return {
    execPath: input.launcherPath,
    execArgv: [input.profileName, input.stagingDir, input.nodePath, ...permissions],
    env: {
      ...processEnvironment(),
      LANG: 'C',
      NODE_ENV: 'production',
      OPENSSL_CONF: '/dev/null',
      PATH: process.env.PATH ?? '',
      SAPILUME_OFFICE_STAGING_DIR: input.stagingDir,
    },
  };
}
