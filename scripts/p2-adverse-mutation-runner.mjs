import { execFileSync, spawnSync } from 'node:child_process';
import {
  copyFileSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPOSITORY_ROOT = realpathSync(resolve(fileURLToPath(new URL('..', import.meta.url))));
const PNPM = process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm';

function repositoryPaths() {
  return execFileSync(
    'git',
    [
      '-C', REPOSITORY_ROOT,
      '-c', 'core.quotepath=false',
      'ls-files', '--cached', '--others', '--exclude-standard', '-z',
    ],
    { encoding: 'utf8' },
  ).split('\0').filter(Boolean);
}

function materialize(destination) {
  for (const path of repositoryPaths()) {
    const source = resolve(REPOSITORY_ROOT, path);
    if (!existsSync(source) || !lstatSync(source).isFile()) continue;
    const target = resolve(destination, path);
    mkdirSync(dirname(target), { recursive: true });
    copyFileSync(source, target);
  }
  for (const relative of [
    '.sapilume-toolchains',
    'node_modules',
    'packages/contracts/node_modules',
    'packages/agent-connector-bridge/node_modules',
    'apps/core/node_modules',
    'apps/control-center/node_modules',
  ]) {
    const target = resolve(destination, relative);
    mkdirSync(dirname(target), { recursive: true });
    symlinkSync(
      resolve(REPOSITORY_ROOT, relative),
      target,
      process.platform === 'win32' ? 'junction' : 'dir',
    );
  }
}

function runSuite(root, mutation) {
  return spawnSync(
    PNPM,
    [
      '--filter', mutation.package ?? '@sapilume/core',
      'exec', 'vitest', 'run',
      ...(mutation.coverage === true ? ['--coverage'] : []),
      ...(mutation.suite === null ? [] : [mutation.suite]),
    ],
    {
      cwd: root,
      encoding: 'utf8',
      env: { ...process.env, CI: '1', NO_COLOR: '1', FORCE_COLOR: '0' },
      maxBuffer: 16 * 1024 * 1024,
    },
  );
}

function buildPackage(root, packageName) {
  const build = spawnSync(PNPM, ['--filter', packageName, 'build'], {
    cwd: root,
    encoding: 'utf8',
    env: { ...process.env, CI: '1', NO_COLOR: '1', FORCE_COLOR: '0' },
    maxBuffer: 16 * 1024 * 1024,
  });
  if (build.error !== undefined) throw build.error;
  if (build.status !== 0) {
    throw new Error(`isolated ${packageName} build failed\n${build.stdout}\n${build.stderr}`);
  }
}

function replaceExactly(source, search, replacement, name) {
  const first = source.indexOf(search);
  if (first < 0 || source.indexOf(search, first + search.length) >= 0) {
    throw new Error(`${name}: mutation target must occur exactly once`);
  }
  return `${source.slice(0, first)}${replacement}${source.slice(first + search.length)}`;
}

export function runP2AdverseMutationGate(mutations) {
  const scratch = mkdtempSync(join(tmpdir(), 'sapilume-p2-mutations-'));
  try {
    materialize(scratch);
    buildPackage(scratch, '@sapilume/agent-connector-bridge');
    buildPackage(scratch, '@sapilume/core');
    cpSync(
      resolve(REPOSITORY_ROOT, 'apps/core/dist/development-executable'),
      resolve(scratch, 'apps/core/dist/development-executable'),
      { recursive: true },
    );

    for (const mutation of mutations) {
      const baseline = runSuite(scratch, mutation);
      if (baseline.error !== undefined) throw baseline.error;
      if (baseline.status !== 0) {
        throw new Error(
          `${mutation.name}: isolated baseline failed\n${baseline.stdout}\n${baseline.stderr}`,
        );
      }
      const target = resolve(scratch, mutation.target);
      const original = readFileSync(target, 'utf8');
      writeFileSync(
        target,
        replaceExactly(original, mutation.search, mutation.replacement, mutation.name),
      );
      const mutated = runSuite(scratch, mutation);
      writeFileSync(target, original);
      if (mutated.error !== undefined) throw mutated.error;
      const output = `${mutated.stdout}\n${mutated.stderr}`;
      const failurePattern = mutation.failurePattern ?? /Tests\s+\d+ failed/u;
      if (mutated.status === 0 || !failurePattern.test(output)) {
        throw new Error(
          `${mutation.name}: mutation did not cause an executable test failure\n${output}`,
        );
      }
      console.log(`P2 mutation killed: ${mutation.name}`);
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }

  console.log(`P2 adverse mutation gate: PASS (${mutations.length} mutations killed)`);
}
