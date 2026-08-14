import { execFileSync } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { basename, dirname, join, parse } from 'node:path';

export interface OfficeWorkerLaunch {
  readonly execPath: string;
  readonly execArgv: string[];
  readonly env: Readonly<Record<string, string>>;
}

function runtimeReadRoots(entryPath: string): string[] {
  const roots = new Set<string>([entryPath]);
  const filesystemRoot = parse(entryPath).root;
  let current = dirname(entryPath);
  while (current !== filesystemRoot) {
    if (basename(current) === 'dist') roots.add(current);
    const packageJson = join(current, 'package.json');
    if (existsSync(packageJson)) roots.add(packageJson);
    const nodeModules = join(current, 'node_modules');
    if (existsSync(nodeModules)) roots.add(nodeModules);
    current = dirname(current);
  }
  return [...roots];
}

function pathAliases(path: string): string[] {
  return [...new Set([path, realpathSync(path)])];
}

function nodePermissionArgs(entryPath: string, stagingDir: string, memoryMb: number): string[] {
  const stagingPaths = pathAliases(stagingDir);
  return [
    `--max-old-space-size=${memoryMb}`,
    '--permission',
    ...runtimeReadRoots(entryPath).map((path) => `--allow-fs-read=${path}`),
    ...stagingPaths.map((path) => `--allow-fs-read=${path}`),
    ...stagingPaths.map((path) => `--allow-fs-write=${path}`),
  ];
}

function seatbeltLiteral(path: string): string {
  return `"${path.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`;
}

function pathAncestors(paths: readonly string[]): string[] {
  const ancestors = new Set<string>();
  for (const path of paths) {
    let current = dirname(path);
    const filesystemRoot = parse(path).root;
    while (current !== filesystemRoot) {
      ancestors.add(current);
      current = dirname(current);
    }
  }
  return [...ancestors];
}

function linkedLibraries(binaryPath: string): string[] {
  return execFileSync('/usr/bin/otool', ['-L', binaryPath], {
    encoding: 'utf8',
    maxBuffer: 64 * 1024,
  })
    .split('\n')
    .slice(1)
    .map((line) => line.trim().split(' ')[0])
    .filter((path): path is string => path?.startsWith('/') === true);
}

let cachedNodeLibraryRules: string[] | undefined;

function nodeLibraryRules(): string[] {
  if (cachedNodeLibraryRules !== undefined) return cachedNodeLibraryRules;
  const pending = linkedLibraries(realpathSync(process.execPath));
  const linkedPaths = new Set<string>();
  while (pending.length > 0) {
    const path = pending.pop();
    if (path === undefined || linkedPaths.has(path) || !existsSync(path)) continue;
    if (linkedPaths.size >= 256) throw new Error('Node runtime dependency graph is unexpectedly large');
    linkedPaths.add(path);
    pending.push(...linkedLibraries(realpathSync(path)));
  }
  const packageRoots = [...linkedPaths].flatMap((path) => {
    const linkedRoot = dirname(dirname(path));
    const resolvedRoot = realpathSync(linkedRoot);
    return linkedRoot === resolvedRoot ? [linkedRoot] : [linkedRoot, resolvedRoot];
  });
  cachedNodeLibraryRules = [...new Set(packageRoots)]
    .map((path) => `(subpath ${seatbeltLiteral(path)})`);
  return cachedNodeLibraryRules;
}

function macosProfile(entryPath: string, stagingDir: string): string {
  const stagingPaths = pathAliases(stagingDir);
  const contentRoots = [
    ...runtimeReadRoots(entryPath),
    ...stagingPaths,
    dirname(dirname(realpathSync(process.execPath))),
  ];
  const readRules = [
    ...contentRoots.map((path) => `(subpath ${seatbeltLiteral(path)})`),
    ...nodeLibraryRules(),
  ].join(' ');
  const metadataRules = pathAncestors(contentRoots)
    .map((path) => `(literal ${seatbeltLiteral(path)})`)
    .join(' ');
  return [
    '(version 1)',
    '(deny default)',
    '(import "system.sb")',
    `(allow process-exec (literal ${seatbeltLiteral(realpathSync(process.execPath))}))`,
    '(allow signal (target self))',
    `(allow file-read-metadata ${metadataRules})`,
    `(allow file-read* ${readRules})`,
    `(allow file-write* ${stagingPaths.map((path) => `(subpath ${seatbeltLiteral(path)})`).join(' ')})`,
    '(deny network*)',
  ].join('');
}

/** The only production launcher for untrusted Office parser code. */
export function officeWorkerLaunch(
  entryPath: string,
  stagingDir: string,
  memoryMb: number,
): OfficeWorkerLaunch {
  const permissions = nodePermissionArgs(entryPath, stagingDir, memoryMb);
  return {
    execPath: process.platform === 'darwin' ? '/usr/bin/sandbox-exec' : process.execPath,
    execArgv: process.platform === 'darwin'
      ? ['-p', macosProfile(entryPath, stagingDir), process.execPath, ...permissions]
      : permissions,
    env: {
      LANG: 'C',
      NODE_ENV: 'production',
      OPENSSL_CONF: '/dev/null',
      PATH: process.env.PATH ?? '/usr/bin:/bin',
      SAPILUME_OFFICE_STAGING_DIR: stagingDir,
    },
  };
}
