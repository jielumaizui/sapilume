import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  copyFileSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve, win32 } from 'node:path';
import { fileURLToPath } from 'node:url';
import { stripVTControlCharacters } from 'node:util';
import ts from 'typescript';
import { createP2GateRuntime, isWindowsProcessStartupFailure } from './p2-gate-runtime.mjs';

const REPOSITORY_ROOT = realpathSync(resolve(fileURLToPath(new URL('..', import.meta.url))));

export function mutationScratchTemplate(temporaryDirectory = tmpdir(), repositoryRoot = REPOSITORY_ROOT, platform = process.platform) {
  return platform === 'win32' ? win32.join(win32.dirname(repositoryRoot), 's2m-') : join(temporaryDirectory, 's2m-');
}

export function mutationDependencyLinks(repositoryRoot = REPOSITORY_ROOT) {
  const workspaceLinks = ['apps', 'packages'].flatMap((workspaceRoot) =>
    readdirSync(resolve(repositoryRoot, workspaceRoot), { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && existsSync(resolve(repositoryRoot, workspaceRoot, entry.name, 'node_modules')))
      .map((entry) => join(workspaceRoot, entry.name, 'node_modules')),
  );
  return ['.sapilume-toolchains', 'node_modules', ...workspaceLinks.sort()];
}

function repositoryPaths() {
  return execFileSync('git', ['-C', REPOSITORY_ROOT, '-c', 'core.quotepath=false', 'ls-files', '--cached', '--others', '--exclude-standard', '-z'], {
    encoding: 'utf8',
    timeout: 60_000,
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
  for (const relative of mutationDependencyLinks()) {
    const target = resolve(destination, relative);
    mkdirSync(dirname(target), { recursive: true });
    symlinkSync(resolve(REPOSITORY_ROOT, relative), target, process.platform === 'win32' ? 'junction' : 'dir');
  }
}

function runSuite(root, mutation) {
  const runtime = createP2GateRuntime({ errorCode: 'P2_ADVERSE_MUTATION_GATE_FAILED', repositoryRoot: root });
  return runtime.pnpmResult(
    [
      '--filter',
      mutation.package ?? '@sapilume/core',
      'exec',
      'vitest',
      'run',
      ...(mutation.coverage === true ? ['--coverage'] : []),
      ...(mutation.suite === null ? [] : [mutation.suite]),
      ...(mutation.testNamePattern === undefined ? [] : ['--testNamePattern', mutation.testNamePattern]),
    ],
    {
      encoding: 'utf8',
      maxBuffer: 16 * 1024 * 1024,
      stdio: 'pipe',
    },
  );
}

export function normalizeMutationTestOutput(output) {
  return stripVTControlCharacters(output);
}

export function executableMutationBaselinePassCount(output) {
  return [...normalizeMutationTestOutput(output).matchAll(/\bTests\s+(\d+)\s+passed\b/gu)].reduce((total, match) => total + Number(match[1]), 0);
}

function baselineSelectionKey(mutation) {
  return JSON.stringify([mutation.package ?? '@sapilume/core', mutation.coverage === true, mutation.suite, mutation.testNamePattern ?? null]);
}

function validateExecutableBaselines(root, mutations) {
  const selections = new Map();
  for (const mutation of mutations) {
    const key = baselineSelectionKey(mutation);
    const selection = selections.get(key);
    if (selection === undefined) selections.set(key, { mutation, names: [mutation.name] });
    else selection.names.push(mutation.name);
  }

  const failures = [];
  for (const { mutation, names } of selections.values()) {
    const baseline = runSuite(root, mutation);
    const output = `${baseline.stdout ?? ''}\n${baseline.stderr ?? ''}`;
    if (baseline.error !== undefined) {
      failures.push(`${names.join(', ')}: baseline launcher failed: ${baseline.error.message}`);
    } else if (isWindowsProcessStartupFailure(baseline)) {
      failures.push(`${names.join(', ')}: baseline process failed to initialize with Windows status 0xC0000142`);
    } else if (baseline.status !== 0) {
      failures.push(`${names.join(', ')}: isolated baseline failed\n${output}`);
    } else if (executableMutationBaselinePassCount(output) === 0) {
      failures.push(`${names.join(', ')}: baseline selected no executable tests\n${output}`);
    }
  }
  if (failures.length > 0) throw new Error(`P2 mutation baseline preflight failed:\n${failures.join('\n')}`);
}

function buildPackage(root, packageName) {
  const runtime = createP2GateRuntime({ errorCode: 'P2_ADVERSE_MUTATION_GATE_FAILED', repositoryRoot: root });
  if (!runtime.pnpm('--filter', packageName, 'build')) throw new Error(`isolated ${packageName} build failed`);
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

function runMutationGate(mutations, buildPackages) {
  validateMutationTargets(mutations);
  const scratch = mkdtempSync(mutationScratchTemplate());
  let primaryFailure;
  try {
    materialize(scratch);
    if (buildPackages) {
      buildPackage(scratch, '@sapilume/agent-connector-bridge');
      buildPackage(scratch, '@sapilume/core');
      cpSync(resolve(REPOSITORY_ROOT, 'apps/core/dist/development-executable'), resolve(scratch, 'apps/core/dist/development-executable'), { recursive: true });
    } else {
      cpSync(resolve(REPOSITORY_ROOT, 'packages/agent-connector-bridge/build'), resolve(scratch, 'packages/agent-connector-bridge/build'), { recursive: true });
      cpSync(resolve(REPOSITORY_ROOT, 'apps/core/dist'), resolve(scratch, 'apps/core/dist'), { recursive: true });
    }

    validateExecutableBaselines(scratch, mutations);
    const baselineCoreDist = resolve(scratch, '.mutation-baseline-core-dist');
    const mutationFailures = [];
    if (mutations.some((mutation) => mutation.compiled === true)) cpSync(resolve(scratch, 'apps/core/dist'), baselineCoreDist, { recursive: true });
    for (const mutation of mutations) {
      const target = resolve(scratch, mutation.target);
      const original = readFileSync(target, 'utf8');
      const patched = replaceMutationTargetExactly(original, mutation.search, mutation.replacement, mutation.name);
      const patchDigest = createHash('sha256').update(patched).digest('hex');
      const failurePattern = mutation.failurePattern ?? /Tests\s+\d+ failed/u;
      let mutated;
      let failure;
      try {
        writeFileSync(target, patched);
        if (mutation.compiled === true) buildPackage(scratch, '@sapilume/core');
        mutated = runSuite(scratch, mutation);
        const output = normalizeMutationTestOutput(`${mutated.stdout}\n${mutated.stderr}`);
        if (mutated.error !== undefined) {
          failure = new Error(`${mutation.name}: mutation launcher failed: ${mutated.error.message}`);
        } else if (isWindowsProcessStartupFailure(mutated)) {
          failure = new Error(`${mutation.name}: mutation test process failed to initialize with Windows status 0xC0000142`);
        } else if (mutated.status === 0) {
          failure = new Error(`${mutation.name}: mutation survived without an executable test failure\n${output}`);
        } else if (!Number.isInteger(mutated.status) || mutated.status < 0) {
          failure = new Error(`${mutation.name}: mutation test did not exit normally\n${output}`);
        } else if (!failurePattern.test(output)) {
          failure = new Error(`${mutation.name}: mutation test exited ${mutated.status} without expected failure evidence\n${output}`);
        }
      } catch (error) {
        failure = new Error(`${mutation.name}: mutation execution failed`, { cause: error });
      } finally {
        writeFileSync(target, original);
        if (mutation.compiled === true) {
          rmSync(resolve(scratch, 'apps/core/dist'), { recursive: true, force: true });
          cpSync(baselineCoreDist, resolve(scratch, 'apps/core/dist'), { recursive: true });
        }
      }
      if (readFileSync(target, 'utf8') !== original) throw new Error(`${mutation.name}: mutation target cleanup failed`);
      if (failure !== undefined) mutationFailures.push(failure);
      console.log(
        JSON.stringify({
          mutation: mutation.name,
          target: mutation.target,
          patchSha256: patchDigest,
          buildCommand: mutation.compiled === true ? 'pnpm --filter @sapilume/core build' : 'source-only',
          testCommand: [
            'pnpm',
            '--filter',
            mutation.package ?? '@sapilume/core',
            'exec',
            'vitest',
            'run',
            mutation.suite,
            ...(mutation.testNamePattern === undefined ? [] : ['--testNamePattern', mutation.testNamePattern]),
          ].filter(Boolean),
          expectedFailure: String(failurePattern),
          actualExitCode: mutated?.status ?? null,
          outcome: failure === undefined ? 'KILLED' : 'FAILED',
          targetRestored: true,
        }),
      );
    }
    if (mutationFailures.length > 0)
      throw new AggregateError(mutationFailures, `P2 mutation execution failed (${mutationFailures.length} of ${mutations.length})`);
  } catch (error) {
    primaryFailure = error;
  }
  try {
    rmSync(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  } catch (cleanupFailure) {
    if (primaryFailure !== undefined) {
      throw new AggregateError([primaryFailure, cleanupFailure], 'P2 mutation execution and scratch cleanup both failed');
    }
    throw cleanupFailure;
  }
  if (primaryFailure !== undefined) throw primaryFailure;

  console.log(`P2 adverse mutation gate: PASS (${mutations.length} mutations killed)`);
}

export function runP2AdverseMutationGate(mutations) {
  runMutationGate(mutations, true);
}

/** Source-only mutations use already-built dependencies and must select one bounded TypeScript behavior. */
export function runP2SourceAdverseMutationGate(mutations) {
  if (mutations.some(({ target, testNamePattern }) => !target.endsWith('.ts') || typeof testNamePattern !== 'string' || testNamePattern.length === 0)) {
    throw new Error('P2 source mutation requires one TypeScript target and one exact test-name pattern');
  }
  runMutationGate(mutations, false);
}
