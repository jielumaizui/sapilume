import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const REPOSITORY_ROOT = realpathSync(resolve(fileURLToPath(new URL('..', import.meta.url))));
const PNPM = process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm';

function repositoryPaths() {
  return execFileSync('git', ['-C', REPOSITORY_ROOT, '-c', 'core.quotepath=false', 'ls-files', '--cached', '--others', '--exclude-standard', '-z'], {
    encoding: 'utf8',
  })
    .split('\0')
    .filter(Boolean);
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
    symlinkSync(resolve(REPOSITORY_ROOT, relative), target, process.platform === 'win32' ? 'junction' : 'dir');
  }
}

function runSuite(root, mutation) {
  return spawnSync(
    PNPM,
    [
      '--filter',
      mutation.package ?? '@sapilume/core',
      'exec',
      'vitest',
      'run',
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

function exactRange(source, search) {
  const first = source.indexOf(search);
  if (first < 0) return null;
  if (source.indexOf(search, first + search.length) >= 0) return 'NOT_UNIQUE';
  return { start: first, end: first + search.length };
}

function syntaxTokens(source, languageVariant) {
  const scanner = ts.createScanner(ts.ScriptTarget.Latest, true, languageVariant, source);
  const tokens = [];
  for (let kind = scanner.scan(); kind !== ts.SyntaxKind.EndOfFileToken; kind = scanner.scan()) {
    tokens.push({ kind, text: scanner.getTokenText(), start: scanner.getTokenPos(), end: scanner.getTextPos() });
  }
  return tokens;
}

function syntaxRangeForVariant(source, search, languageVariant) {
  const sourceTokens = syntaxTokens(source, languageVariant);
  const searchTokens = syntaxTokens(search, languageVariant);
  if (searchTokens.length === 0) return null;
  const matches = [];
  for (let start = 0; start <= sourceTokens.length - searchTokens.length; start += 1) {
    if (searchTokens.every((token, offset) => token.kind === sourceTokens[start + offset].kind && token.text === sourceTokens[start + offset].text)) {
      matches.push(start);
    }
  }
  if (matches.length === 0) return null;
  if (matches.length > 1) return 'NOT_UNIQUE';
  const first = sourceTokens[matches[0]];
  const last = sourceTokens[matches[0] + searchTokens.length - 1];
  const prefix = search.slice(0, searchTokens[0].start);
  const suffix = search.slice(searchTokens.at(-1).end);
  const start = source.slice(first.start - prefix.length, first.start) === prefix ? first.start - prefix.length : first.start;
  const end = source.slice(last.end, last.end + suffix.length) === suffix ? last.end + suffix.length : last.end;
  return { start, end, retainedPrefix: start === first.start ? prefix : '', retainedSuffix: end === last.end ? suffix : '' };
}

function syntaxRange(source, search) {
  const ranges = [ts.LanguageVariant.Standard, ts.LanguageVariant.JSX]
    .map((variant) => syntaxRangeForVariant(source, search, variant))
    .filter((range) => range !== null);
  if (ranges.some((range) => range === 'NOT_UNIQUE')) return 'NOT_UNIQUE';
  const unique = new Map(ranges.map((range) => [`${range.start}:${range.end}`, range]));
  return unique.size === 0 ? null : unique.size === 1 ? unique.values().next().value : 'NOT_UNIQUE';
}

function whitespaceRange(source, search) {
  const pieces = search
    .trim()
    .split(/\s+/u)
    .map((piece) => piece.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&'));
  if (pieces.length === 0) return null;
  const matches = [...source.matchAll(new RegExp(pieces.join('\\s*'), 'gu'))];
  if (matches.length === 0) return null;
  if (matches.length > 1) return 'NOT_UNIQUE';
  return { start: matches[0].index, end: matches[0].index + matches[0][0].length, retainedPrefix: '', retainedSuffix: '' };
}

function mutationRange(source, search) {
  return exactRange(source, search) ?? syntaxRange(source, search) ?? whitespaceRange(source, search);
}

export function replaceMutationTargetExactly(source, search, replacement, name) {
  const range = mutationRange(source, search);
  if (range === null || range === 'NOT_UNIQUE') {
    throw new Error(`${name}: mutation target must occur exactly once`);
  }
  const adjustedReplacement = replacement.slice(range.retainedPrefix?.length ?? 0, replacement.length - (range.retainedSuffix?.length ?? 0));
  return `${source.slice(0, range.start)}${adjustedReplacement}${source.slice(range.end)}`;
}

function validateMutationTargets(mutations) {
  const failures = [];
  for (const mutation of mutations) {
    const source = readFileSync(resolve(REPOSITORY_ROOT, mutation.target), 'utf8');
    const range = mutationRange(source, mutation.search);
    if (range === null || range === 'NOT_UNIQUE') {
      failures.push(`${mutation.name}: ${range === null ? 'missing' : 'not unique'} in ${mutation.target} for ${JSON.stringify(mutation.search)}`);
    }
  }
  if (failures.length > 0) {
    throw new Error(`P2 mutation target preflight failed:\n${failures.join('\n')}`);
  }
}

export function runP2AdverseMutationGate(mutations) {
  validateMutationTargets(mutations);
  const scratch = mkdtempSync(join(tmpdir(), 'sapilume-p2-mutations-'));
  try {
    materialize(scratch);
    buildPackage(scratch, '@sapilume/agent-connector-bridge');
    buildPackage(scratch, '@sapilume/core');
    cpSync(resolve(REPOSITORY_ROOT, 'apps/core/dist/development-executable'), resolve(scratch, 'apps/core/dist/development-executable'), { recursive: true });

    for (const mutation of mutations) {
      const baseline = runSuite(scratch, mutation);
      if (baseline.error !== undefined) throw baseline.error;
      if (baseline.status !== 0) {
        throw new Error(`${mutation.name}: isolated baseline failed\n${baseline.stdout}\n${baseline.stderr}`);
      }
      const target = resolve(scratch, mutation.target);
      const original = readFileSync(target, 'utf8');
      writeFileSync(target, replaceMutationTargetExactly(original, mutation.search, mutation.replacement, mutation.name));
      const mutated = runSuite(scratch, mutation);
      writeFileSync(target, original);
      if (mutated.error !== undefined) throw mutated.error;
      const output = `${mutated.stdout}\n${mutated.stderr}`;
      const failurePattern = mutation.failurePattern ?? /Tests\s+\d+ failed/u;
      if (mutated.status === 0 || !failurePattern.test(output)) {
        throw new Error(`${mutation.name}: mutation did not cause an executable test failure\n${output}`);
      }
      console.log(`P2 mutation killed: ${mutation.name}`);
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }

  console.log(`P2 adverse mutation gate: PASS (${mutations.length} mutations killed)`);
}
