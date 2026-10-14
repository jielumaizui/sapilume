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
import { dirname, isAbsolute, join, resolve, win32 } from 'node:path';
import { fileURLToPath } from 'node:url';
import { stripVTControlCharacters } from 'node:util';
import * as ts from 'typescript/unstable/ast';
import { createP2GateRuntime, isWindowsProcessStartupFailure } from './p2-gate-runtime.mjs';

const PNPM_EXECUTION_OPTIONS = ['--config.verifyDepsBeforeRun=false', '--config.offline=true'];
const REPOSITORY_ROOT = realpathSync(resolve(fileURLToPath(new URL('..', import.meta.url))));

export function mutationScratchTemplate(temporaryDirectory = tmpdir(), repositoryRoot = REPOSITORY_ROOT, platform = process.platform, explicitRoot) {
  if (explicitRoot !== undefined) {
    if (!(platform === 'win32' ? win32.isAbsolute(explicitRoot) : isAbsolute(explicitRoot))) {
      throw new Error('SAPILUME_MUTATION_TEMP_ROOT must be absolute');
    }
    return platform === 'win32' ? win32.join(explicitRoot, 's2m-') : join(explicitRoot, 's2m-');
  }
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

function materialize(destination, statistics) {
  const digest = createHash('sha256');
  for (const path of repositoryPaths().sort()) {
    const source = resolve(REPOSITORY_ROOT, path);
    if (!existsSync(source) || !lstatSync(source).isFile()) continue;
    const target = resolve(destination, path);
    mkdirSync(dirname(target), { recursive: true });
    copyFileSync(source, target);
    const bytes = readFileSync(target);
    statistics.files += 1;
    statistics.bytes += bytes.length;
    digest.update(path).update('\0').update(createHash('sha256').update(bytes).digest());
  }
  for (const relative of mutationDependencyLinks()) {
    const target = resolve(destination, relative);
    const source = resolve(REPOSITORY_ROOT, relative);
    mkdirSync(dirname(target), { recursive: true });
    if (relative === '.sapilume-toolchains') {
      symlinkSync(source, target, process.platform === 'win32' ? 'junction' : 'dir');
      continue;
    }
    // pnpm owns task state inside a real node_modules directory. Share dependency
    // objects, never the mutable task state or caches of the source checkout.
    mkdirSync(target);
    for (const name of readdirSync(source)) {
      if (name.startsWith('.') && name !== '.bin' && name !== '.pnpm') continue;
      const dependency = realpathSync(join(source, name));
      const directory = lstatSync(dependency).isDirectory();
      symlinkSync(dependency, join(target, name), directory ? (process.platform === 'win32' ? 'junction' : 'dir') : 'file');
    }
  }
  return digest.digest('hex');
}

function runSuite(root, mutation) {
  const reportPath = resolve(root, '.mutation-result.json');
  rmSync(reportPath, { force: true });
  const runtime = createP2GateRuntime({
    errorCode: 'P2_ADVERSE_MUTATION_GATE_FAILED',
    runtime: 'CURRENT',
    repositoryRoot: root,
    env: { SAPILUME_MUTATION_REPORT: reportPath },
  });
  const result = runtime.pnpmResult(
    [
      ...PNPM_EXECUTION_OPTIONS,
      '--filter',
      mutation.package ?? '@sapilume/core',
      'exec',
      'vitest',
      'run',
      '--reporter=default',
      `--reporter=${resolve(root, 'scripts/vitest-execution-reporter.mjs')}`,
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
  let report;
  try {
    report = JSON.parse(readFileSync(reportPath, 'utf8'));
  } catch {
    // Missing, partial or invalid output never supplies executable evidence.
  }
  return { ...result, report };
}

function reportTests(report) {
  return report.modules.flatMap((module) =>
    module.tests.map((test) => ({
      ...test,
      file: module.file,
      identity: JSON.stringify([module.file, test.project, test.name, test.id ?? null]),
    })),
  );
}

function reportFailure(report) {
  if (!report || !Array.isArray(report.modules) || !Array.isArray(report.unhandledErrors) || !Array.isArray(report.hookFailures))
    return 'missing structured result';
  if (!['passed', 'failed'].includes(report.reason)) return 'interrupted test run';
  if (report.unhandledErrors.length || report.hookFailures.length) return 'unhandled or hook failure';
  if (!report.modules.length || report.modules.some((module) => !Array.isArray(module.errors) || module.errors.length || !Array.isArray(module.tests)))
    return 'collection or module failure';
  const tests = reportTests(report);
  if (tests.some((test) => !['passed', 'failed', 'skipped'].includes(test.state))) return 'unfinished test';
  if (!tests.some((test) => test.state === 'passed' || test.state === 'failed')) return 'no executable tests';
  if (new Set(tests.map((test) => test.identity)).size !== tests.length) return 'duplicate test identity';
  return null;
}

function matchesMutationTarget(test, mutation) {
  if (mutation.expectedTests) return mutation.expectedTests.includes(test.identity);
  const pattern = mutation.expectedFailureTestPattern ?? mutation.testNamePattern;
  return typeof pattern === 'string' && test.file === mutation.suite && new RegExp(pattern).test(test.name.replaceAll(' > ', ' '));
}

function baselineTargetFailure(report, mutation) {
  if (mutation.expectedFailureKind === 'COVERAGE_THRESHOLD') return null;
  const targets = reportTests(report).filter((test) => matchesMutationTarget(test, mutation));
  return targets.length && targets.every((test) => test.state === 'passed') ? null : 'target tests are missing or not executable in baseline';
}

export function classifyMutationResult(result, baseline, mutation) {
  const inconclusive = (reason) => ({ outcome: 'INCONCLUSIVE', reason });
  if (result.error || result.signal || ![0, 1].includes(result.status) || isWindowsProcessStartupFailure(result))
    return inconclusive('process or launcher failure');
  const invalid = reportFailure(result.report) ?? reportFailure(baseline);
  if (invalid) return inconclusive(invalid);
  const original = reportTests(baseline);
  if (original.some((test) => test.state === 'failed')) return inconclusive('baseline is not passing');
  const invalidTarget = baselineTargetFailure(baseline, mutation);
  if (invalidTarget) return inconclusive(invalidTarget);
  const tests = reportTests(result.report);
  const originalStates = new Map(original.map((test) => [test.identity, test.state]));
  if (
    tests.length !== original.length ||
    tests.some((test) => !originalStates.has(test.identity) || (test.state === 'skipped') !== (originalStates.get(test.identity) === 'skipped'))
  ) {
    return inconclusive('test selection or executable denominator changed');
  }
  const failed = tests.filter((test) => test.state === 'failed');
  if (result.status === 0) return failed.length ? inconclusive('inconsistent process result') : { outcome: 'SURVIVED', reason: 'no rejection' };
  const output = normalizeMutationTestOutput(`${result.stdout ?? ''}\n${result.stderr ?? ''}`);
  if (mutation.expectedFailureKind === 'COVERAGE_THRESHOLD') {
    return failed.length === 0 && mutation.coverage === true && mutation.failurePattern?.test(output)
      ? { outcome: 'COVERAGE_REJECTED', reason: 'explicit coverage policy mutation' }
      : inconclusive('coverage policy did not produce its expected rejection');
  }
  if (!failed.length) return inconclusive('non-assertion process failure');
  for (const test of failed) {
    if (!matchesMutationTarget(test, mutation)) return inconclusive(`unrelated test failed: ${test.identity}`);
    if (!test.errors?.length || test.errors.some((error) => error.name !== 'AssertionError' || /callSuiteHook|callTestHooks|runHook/u.test(error.stack ?? '')))
      return inconclusive(`non-behavior failure: ${test.identity}`);
  }
  if (mutation.failurePattern && !mutation.failurePattern.test(output)) return inconclusive('expected assertion detail missing');
  return { outcome: 'KILLED', reason: 'target behavior assertion failed', failedTests: failed.map((test) => test.identity) };
}

export function normalizeMutationTestOutput(output) {
  return stripVTControlCharacters(output);
}

function baselineSelectionKey(mutation) {
  return JSON.stringify([mutation.package ?? '@sapilume/core', mutation.coverage === true, mutation.suite, mutation.testNamePattern ?? null]);
}

function validateExecutableBaselines(root, mutations, execution, measure) {
  const selections = measure('baseline-selection', { mutations: mutations.length }, () => {
    const grouped = new Map();
    for (const mutation of mutations) {
      const key = baselineSelectionKey(mutation);
      const selection = grouped.get(key);
      if (selection === undefined) grouped.set(key, { mutation, names: [mutation.name] });
      else selection.names.push(mutation.name);
    }
    return grouped;
  });

  const failures = [];
  const baselines = new Map();
  for (const { mutation, names } of selections.values()) {
    const baseline = measure('baseline-test', { selection: JSON.parse(baselineSelectionKey(mutation)) }, () => runSuite(root, mutation));
    const output = `${baseline.stdout ?? ''}\n${baseline.stderr ?? ''}`;
    console.log(
      JSON.stringify({
        execution,
        baselineSelection: JSON.parse(baselineSelectionKey(mutation)),
        mutations: names,
        actualExitCode: baseline.status,
        testReport: baseline.report ?? null,
        stdout: baseline.stdout ?? '',
        stderr: baseline.stderr ?? '',
      }),
    );
    if (baseline.error !== undefined) {
      failures.push(`${names.join(', ')}: baseline launcher failed: ${baseline.error.message}`);
    } else if (isWindowsProcessStartupFailure(baseline)) {
      failures.push(`${names.join(', ')}: baseline process failed to initialize with Windows status 0xC0000142`);
    } else if (baseline.status !== 0) {
      failures.push(`${names.join(', ')}: isolated baseline failed\n${output}`);
    } else if (reportFailure(baseline.report) || reportTests(baseline.report).some((test) => test.state === 'failed')) {
      failures.push(`${names.join(', ')}: invalid executable baseline: ${reportFailure(baseline.report)}\n${output}`);
    } else {
      baselines.set(baselineSelectionKey(mutation), baseline.report);
    }
  }
  for (const mutation of mutations) {
    const report = baselines.get(baselineSelectionKey(mutation));
    if (report) {
      const invalid = baselineTargetFailure(report, mutation);
      if (invalid) failures.push(`${mutation.name}: ${invalid}`);
    }
  }
  if (failures.length > 0) throw new Error(`P2 mutation baseline preflight failed:\n${failures.join('\n')}`);
  return baselines;
}

function buildPackage(root, packageName) {
  const runtime = createP2GateRuntime({ errorCode: 'P2_ADVERSE_MUTATION_GATE_FAILED', runtime: 'CURRENT', repositoryRoot: root });
  if (!runtime.pnpm(...PNPM_EXECUTION_OPTIONS, '--filter', packageName, 'build')) throw new Error(`isolated ${packageName} build failed`);
}

function exactRange(source, search) {
  const first = source.indexOf(search);
  if (first < 0) return null;
  if (source.indexOf(search, first + search.length) >= 0) return 'NOT_UNIQUE';
  return { start: first, end: first + search.length };
}

function syntaxTokens(source, languageVariant) {
  const scanner = ts.createScanner(true, languageVariant, source);
  const tokens = [];
  for (let kind = scanner.scan(); kind !== ts.SyntaxKind.EndOfFile; kind = scanner.scan()) {
    tokens.push({ kind, text: scanner.getTokenText(), start: scanner.getTokenStart(), end: scanner.getTokenEnd() });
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
  const startedAt = performance.now();
  const timings = [];
  const measure = (stage, details, action) => {
    const started = performance.now();
    let completed = false;
    try {
      const value = action();
      completed = true;
      return value;
    } finally {
      // Completion describes the stage call, not the test or mutation verdict.
      timings.push({ stage, ...details, durationMs: performance.now() - started, completed });
    }
  };
  const copyArtifacts = (source, destination, purpose) => {
    measure('artifact-copy', { purpose }, () => cpSync(source, destination, { recursive: true }));
  };
  measure('target-selection', { mutations: mutations.length }, () => validateMutationTargets(mutations));
  const scratch = mkdtempSync(mutationScratchTemplate(tmpdir(), REPOSITORY_ROOT, process.platform, process.env.SAPILUME_MUTATION_TEMP_ROOT));
  let primaryFailure;
  let execution = null;
  try {
    const materialization = { files: 0, bytes: 0 };
    execution = {
      productCommit: execFileSync('git', ['-C', REPOSITORY_ROOT, 'rev-parse', 'HEAD'], { encoding: 'utf8', timeout: 10_000 }).trim(),
      sourceInventorySha256: measure('materialize', materialization, () => materialize(scratch, materialization)),
      platform: process.platform,
      architecture: process.arch,
      nodeVersion: process.version,
    };
    if (buildPackages) {
      for (const packageName of ['@sapilume/agent-connector-bridge', '@sapilume/core']) {
        measure('build', { packageName, mutation: null }, () => buildPackage(scratch, packageName));
      }
      copyArtifacts(resolve(REPOSITORY_ROOT, 'apps/core/dist/development-executable'), resolve(scratch, 'apps/core/dist/development-executable'), 'runtime');
    } else {
      copyArtifacts(resolve(REPOSITORY_ROOT, 'packages/agent-connector-bridge/build'), resolve(scratch, 'packages/agent-connector-bridge/build'), 'native');
      copyArtifacts(resolve(REPOSITORY_ROOT, 'apps/core/dist'), resolve(scratch, 'apps/core/dist'), 'core');
    }

    const baselines = validateExecutableBaselines(scratch, mutations, execution, measure);
    const baselineCoreDist = resolve(scratch, '.mutation-baseline-core-dist');
    const mutationFailures = [];
    if (mutations.some((mutation) => mutation.compiled === true)) copyArtifacts(resolve(scratch, 'apps/core/dist'), baselineCoreDist, 'baseline');
    for (const mutation of mutations) {
      const target = resolve(scratch, mutation.target);
      const original = readFileSync(target, 'utf8');
      const originalDigest = createHash('sha256').update(original).digest('hex');
      const patched = replaceMutationTargetExactly(original, mutation.search, mutation.replacement, mutation.name);
      const patchDigest = createHash('sha256').update(patched).digest('hex');
      let mutated;
      let failure;
      let restoredDigest;
      let classification = { outcome: 'INCONCLUSIVE', reason: 'mutation did not finish' };
      try {
        writeFileSync(target, patched);
        if (mutation.compiled === true) {
          measure('build', { packageName: '@sapilume/core', mutation: mutation.name }, () => buildPackage(scratch, '@sapilume/core'));
        }
        mutated = measure('mutation-test', { mutation: mutation.name }, () => runSuite(scratch, mutation));
        const output = normalizeMutationTestOutput(`${mutated.stdout}\n${mutated.stderr}`);
        classification = classifyMutationResult(mutated, baselines.get(baselineSelectionKey(mutation)), mutation);
        if (!['KILLED', 'COVERAGE_REJECTED'].includes(classification.outcome)) {
          failure = new Error(`${mutation.name}: ${classification.outcome}: ${classification.reason}\n${output}`);
        }
      } catch (error) {
        failure = new Error(`${mutation.name}: mutation execution failed`, { cause: error });
      } finally {
        measure('target-restore', { mutation: mutation.name, bytes: Buffer.byteLength(original) }, () => {
          writeFileSync(target, original);
          const restored = readFileSync(target);
          if (restored.toString('utf8') !== original) throw new Error(`${mutation.name}: mutation target cleanup failed`);
          restoredDigest = createHash('sha256').update(restored).digest('hex');
        });
        if (mutation.compiled === true) {
          measure('compiled-output-remove', { mutation: mutation.name }, () => rmSync(resolve(scratch, 'apps/core/dist'), { recursive: true, force: true }));
          copyArtifacts(baselineCoreDist, resolve(scratch, 'apps/core/dist'), `restore:${mutation.name}`);
        }
      }
      if (failure !== undefined) mutationFailures.push(failure);
      console.log(
        JSON.stringify({
          execution,
          mutation: mutation.name,
          target: mutation.target,
          patchSha256: patchDigest,
          originalSha256: originalDigest,
          restoredSha256: restoredDigest,
          buildCommand: mutation.compiled === true ? `pnpm ${PNPM_EXECUTION_OPTIONS.join(' ')} --filter @sapilume/core build` : 'source-only',
          testCommand: [
            'pnpm',
            ...PNPM_EXECUTION_OPTIONS,
            '--filter',
            mutation.package ?? '@sapilume/core',
            'exec',
            'vitest',
            'run',
            mutation.suite,
            ...(mutation.testNamePattern === undefined ? [] : ['--testNamePattern', mutation.testNamePattern]),
          ].filter(Boolean),
          expectedFailure: mutation.expectedFailureKind ?? 'TARGET_ASSERTION',
          expectedFailureTestPattern: mutation.expectedFailureTestPattern ?? mutation.testNamePattern ?? null,
          actualExitCode: mutated?.status ?? null,
          ...classification,
          testReport: mutated?.report ?? null,
          stdout: mutated?.stdout ?? '',
          stderr: mutated?.stderr ?? '',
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
    measure('scratch-cleanup', {}, () => rmSync(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  } catch (cleanupFailure) {
    if (primaryFailure !== undefined) {
      throw new AggregateError([primaryFailure, cleanupFailure], 'P2 mutation execution and scratch cleanup both failed');
    }
    throw cleanupFailure;
  } finally {
    console.log(JSON.stringify({ execution, mutationTimings: { durationMs: performance.now() - startedAt, stages: timings } }));
  }
  if (primaryFailure !== undefined) throw primaryFailure;

  const policyCount = mutations.filter((mutation) => mutation.expectedFailureKind === 'COVERAGE_THRESHOLD').length;
  console.log(`P2 adverse mutation gate: PASS (${mutations.length - policyCount} behavior mutations killed, ${policyCount} coverage policies rejected)`);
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
