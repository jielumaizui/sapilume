import { spawnSync } from 'node:child_process';
import { lstatSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import { parseArtifactPathV1 } from './fs-target-discipline.js';

export class RuntimeDependencyInvalid extends Error {
  readonly code = 'RUNTIME_NOT_DEPENDENCY_CLOSED';
  constructor(detail: string) {
    super(`Sapilume runtime is not dependency-closed: ${detail}`);
    this.name = 'RuntimeDependencyInvalid';
  }
}

type OtoolRunner = (flag: '-L' | '-l', executablePath: string) => string;
const invalid = (detail: string): RuntimeDependencyInvalid => new RuntimeDependencyInvalid(detail);

function runOtool(flag: '-L' | '-l', executablePath: string): string {
  const result = spawnSync('/usr/bin/otool', [flag, executablePath], { encoding: 'utf8', maxBuffer: 4 * 1024 * 1024 });
  if (result.error !== undefined || result.status !== 0) throw invalid(`Mach-O inspection failed for ${executablePath}`);
  return result.stdout;
}

function rpaths(output: string): readonly string[] {
  const lines = output.split('\n');
  const found: string[] = [];
  for (let index = 0; index < lines.length; index += 1) {
    if (lines[index]?.trim() !== 'cmd LC_RPATH') continue;
    const value = /^\s*path (\S+) \(offset \d+\)$/u.exec(lines[index + 2] ?? '')?.[1];
    if (value === undefined) throw invalid('Mach-O LC_RPATH is malformed');
    found.push(value);
  }
  return found;
}

function dependencies(output: string): readonly string[] {
  const lines = output
    .split('\n')
    .slice(1)
    .filter((line) => line.trim().length > 0);
  return lines.map((line) => {
    const match = /^\s*(\S+) \(compatibility version [^)]+, current version [^)]+\)$/u.exec(line);
    if (match?.[1] === undefined) throw invalid('Mach-O dependency listing is malformed');
    return match[1];
  });
}

function expandToken(value: string, loaderDirectory: string, executableDirectory: string): string {
  if (value === '@loader_path') return loaderDirectory;
  if (value.startsWith('@loader_path/')) return resolve(loaderDirectory, value.slice('@loader_path/'.length));
  if (value === '@executable_path') return executableDirectory;
  if (value.startsWith('@executable_path/')) return resolve(executableDirectory, value.slice('@executable_path/'.length));
  if (isAbsolute(value)) return resolve(value);
  throw invalid(`unknown Mach-O path token: ${value}`);
}

const isSystemDependency = (path: string): boolean => path.startsWith('/usr/lib/') || path.startsWith('/System/Library/Frameworks/');
const isWithin = (root: string, path: string): boolean => {
  const fromRoot = relative(root, path);
  return fromRoot === '' || (fromRoot !== '..' && !fromRoot.startsWith(`..${sep}`) && !isAbsolute(fromRoot));
};

export function inspectMacosRuntimeDependencies(input: {
  readonly runtimeRoot: string;
  readonly executablePath: string;
  readonly inventoryPaths: ReadonlySet<string>;
  readonly runner?: OtoolRunner | undefined;
}): readonly string[] {
  const runner = input.runner ?? runOtool;
  const root = realpathSync.native(input.runtimeRoot);
  const executable = realpathSync.native(input.executablePath);
  if (!isWithin(root, executable)) throw invalid('runtime executable escaped its root');
  const loaderDirectory = dirname(executable);
  const executableDirectory = loaderDirectory;
  const searchRoots = rpaths(runner('-l', executable)).map((path) => expandToken(path, loaderDirectory, executableDirectory));
  const resolved = dependencies(runner('-L', executable)).map((dependency) => {
    if (!dependency.startsWith('@rpath/')) return expandToken(dependency, loaderDirectory, executableDirectory);
    const suffix = dependency.slice('@rpath/'.length);
    const matches = searchRoots
      .map((searchRoot) => resolve(searchRoot, suffix))
      .filter((candidate) => {
        try {
          return lstatSync(candidate).isFile();
        } catch {
          return false;
        }
      });
    if (matches.length !== 1) throw invalid(`Mach-O @rpath dependency is not uniquely resolved: ${dependency}`);
    return matches[0]!;
  });
  for (const dependency of resolved) {
    if (isSystemDependency(dependency)) continue;
    let canonical: string;
    try {
      canonical = realpathSync.native(dependency);
    } catch {
      throw invalid(`dependency cannot be reopened: ${dependency}`);
    }
    if (canonical !== dependency || !isWithin(root, canonical)) {
      throw invalid(`dependency escaped the runtime root: ${dependency}`);
    }
    const relativePath = relative(root, canonical).split(sep).join('/');
    const key = parseArtifactPathV1(relativePath, invalid).pathComparisonKey;
    if (!input.inventoryPaths.has(key)) throw invalid(`dependency is absent from the runtime inventory: ${relativePath}`);
  }
  return Object.freeze([...resolved].sort());
}
