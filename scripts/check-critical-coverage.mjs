import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { coverageProductionInventory } from './coverage-production-inventory.mjs';
import { coverageSummaryDigest, executionCandidate, executionFileDigest } from './test-execution-result.mjs';

const repositoryRoot = resolve(import.meta.dirname, '..');
const coverageAreas = [
  'agent-connector-bridge',
  'claude-code-connector',
  'cline-connector',
  'codex-connector',
  'contracts',
  'control-center',
  'core',
  'hermes-connector',
  'openclaw-connector',
  'opencode-connector',
];

function sha256(text) {
  return createHash('sha256').update(text).digest('hex');
}

function normalizeSourcePath(root, path) {
  return relative(root, resolve(root, path)).replaceAll('\\', '/');
}

export function checkCriticalCoverage({ root = repositoryRoot, areas = coverageAreas, ownership, candidate } = {}) {
  const failures = [];
  const ownerPath = join(root, 'scripts', 'critical-coverage-owners.v1.json');
  const owners = ownership ?? (existsSync(ownerPath) ? JSON.parse(readFileSync(ownerPath, 'utf8')) : {});
  const uncovered = new Set();
  const inactivePlatformSources = [];
  const inventory = coverageProductionInventory(root, areas);
  failures.push(...inventory.failures);
  const production = new Set(inventory.runtime);
  const typeOnly = new Set(inventory.typeOnly);
  const reported = new Set();
  if (candidate === undefined) {
    try {
      candidate = executionCandidate(root);
    } catch (error) {
      failures.push(`cannot bind coverage to the current candidate: ${error.message}`);
    }
  }
  const executions = new Map();
  const execution = (path) => {
    if (executions.has(path)) return executions.get(path);
    let report;
    try {
      report = JSON.parse(readFileSync(join(root, path), 'utf8'));
      if (
        candidate === undefined ||
        ['productCommit', 'inputDigest', 'platform', 'architecture', 'nodeVersion'].some((key) => report.candidate?.[key] !== candidate[key]) ||
        !/^[a-f0-9]{64}$/u.test(report.candidate?.buildOutputsSha256 ?? '') ||
        report.candidateUnchanged !== true ||
        report.reason !== 'passed' ||
        !Array.isArray(report.unhandledErrors) ||
        report.unhandledErrors.length !== 0 ||
        !Array.isArray(report.hookFailures) ||
        report.hookFailures.length !== 0 ||
        !Array.isArray(report.modules) ||
        report.modules.length === 0 ||
        report.modules.some((module) => !Array.isArray(module.errors) || module.errors.length !== 0)
      )
        throw new Error('not a successful execution on this candidate and platform');
    } catch (error) {
      failures.push(`invalid or missing execution result ${path}: ${error.message}`);
      report = null;
    }
    executions.set(path, report);
    return report;
  };

  for (const area of areas) {
    const summaryPath = join(root, 'coverage', area, 'coverage-summary.json');
    if (!existsSync(summaryPath)) {
      failures.push(`missing coverage summary: coverage/${area}/coverage-summary.json`);
      continue;
    }
    const areaExecution = execution(`coverage/${area}/test-results.json`);
    let summary;
    try {
      summary = JSON.parse(readFileSync(summaryPath, 'utf8'));
      const digest = coverageSummaryDigest(summary);
      if (areaExecution && areaExecution.summarySha256 !== digest) failures.push(`coverage summary differs from its execution result: ${area}`);
    } catch (error) {
      failures.push(`invalid coverage summary for ${area}: ${error.message}`);
      continue;
    }
    for (const [path, metrics] of Object.entries(summary)) {
      if (path === 'total') continue;
      const source = normalizeSourcePath(root, path);
      if (reported.has(source)) failures.push(`duplicate coverage source: ${source}`);
      reported.add(source);
      if (!production.has(source)) {
        if (!typeOnly.has(source)) failures.push(`coverage source outside production inventory: ${source}`);
        continue;
      }
      const lines = metrics?.lines;
      if (!Number.isInteger(lines?.total) || lines.total < 1 || !Number.isInteger(lines.covered) || lines.covered < 0 || lines.covered > lines.total) {
        failures.push(`invalid runtime line denominator: ${source}`);
        continue;
      }
      if (lines.covered === 0) uncovered.add(source);
    }
  }
  for (const path of production) {
    if (!reported.has(path)) failures.push(`production source missing from coverage summary: ${path}`);
  }

  for (const path of [...uncovered].sort()) {
    const owner = owners[path];
    if (!owner) {
      failures.push(`unowned 0% production file: ${path}`);
      continue;
    }
    const sourcePath = join(root, path);
    if (!existsSync(sourcePath)) {
      failures.push(`owned source is missing: ${path}`);
      continue;
    }
    const actualHash = sha256(readFileSync(sourcePath));
    if (actualHash !== owner.sourceSha256) {
      failures.push(`source changed without alternate-evidence review: ${path}`);
    }
    if (owner.runtimePlatforms !== undefined) {
      const selector = owner.platformSelector;
      if (
        !Array.isArray(owner.runtimePlatforms) ||
        owner.runtimePlatforms.length === 0 ||
        owner.runtimePlatforms.some((platform) => !['win32', 'darwin'].includes(platform)) ||
        !selector ||
        !existsSync(join(root, selector.path)) ||
        executionFileDigest(join(root, selector.path)) !== selector.sourceSha256
      ) {
        failures.push(`invalid or changed native platform ownership for ${path}`);
        continue;
      }
      if (!owner.runtimePlatforms.includes(candidate?.platform)) {
        inactivePlatformSources.push(path);
        continue;
      }
    }
    if (!Array.isArray(owner.evidence) || owner.evidence.length === 0) {
      failures.push(`owner has no executable evidence: ${path}`);
      continue;
    }
    for (const evidence of owner.evidence) {
      const evidencePath = join(root, evidence.path);
      if (!existsSync(evidencePath)) {
        failures.push(`evidence is missing for ${path}: ${evidence.path}`);
        continue;
      }
      if (evidence.testSourceSha256 !== executionFileDigest(evidencePath)) failures.push(`reviewed executable evidence changed for ${path}: ${evidence.path}`);
      for (const support of evidence.supportingSources ?? []) {
        const supportPath = join(root, support.path);
        if (!existsSync(supportPath) || executionFileDigest(supportPath) !== support.sourceSha256)
          failures.push(`reviewed evidence call path changed for ${path}: ${support.path}`);
      }
      if (!Array.isArray(evidence.testNamePatterns) || evidence.testNamePatterns.length === 0) {
        failures.push(`owner has no exact executable test identity for ${path}: ${evidence.path}`);
        continue;
      }
      const reportPath = evidence.path.startsWith('tests/e2e/')
        ? 'playwright-report/test-results.json'
        : `coverage/${evidence.path.split('/')[1]}/test-results.json`;
      const result = execution(reportPath);
      if (result === null) continue;
      const modules = result.modules.filter((module) => module.file === evidence.path);
      if (modules.length !== 1 || modules[0].sourceSha256 !== evidence.testSourceSha256 || !Array.isArray(modules[0].tests)) {
        failures.push(`missing or stale executed test module for ${path}: ${evidence.path}`);
        continue;
      }
      for (const pattern of evidence.testNamePatterns) {
        let matching;
        try {
          matching = modules[0].tests.filter((test) => new RegExp(pattern, 'u').test(test.name));
        } catch {
          failures.push(`invalid test identity pattern for ${path}: ${evidence.path}`);
          continue;
        }
        if (
          matching.length === 0 ||
          matching.some(
            (test) => test.state !== 'passed' || !test.id || (test.expectedStatus !== undefined && test.expectedStatus !== 'passed') || (test.retry ?? 0) !== 0,
          )
        ) {
          failures.push(`required alternate test did not execute successfully for ${path}: ${evidence.path} / ${pattern}`);
        }
      }
    }
  }

  for (const path of Object.keys(owners).sort()) {
    // A source can be covered in-process on one host and run in a separate
    // native process on the other. Keep its fallback ownership in that case.
    if (!production.has(path)) failures.push(`stale alternate-evidence owner for an absent or non-runtime file: ${path}`);
  }

  return { failures, uncovered: [...uncovered].sort(), production: inventory.runtime, typeOnly: inventory.typeOnly, inactivePlatformSources };
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const result = checkCriticalCoverage();
  if (result.failures.length > 0) {
    console.error(`SAPILUME_CRITICAL_COVERAGE_V1 failed (${result.failures.length})`);
    for (const failure of result.failures) console.error(`- ${failure}`);
    process.exit(1);
  }
  console.log(`SAPILUME_CRITICAL_COVERAGE_V1 passed ${result.uncovered.length - result.inactivePlatformSources.length} executed alternate owners`);
  for (const path of result.inactivePlatformSources) console.log(`NOT_APPLICABLE on ${process.platform} (not executed): ${path}`);
}
