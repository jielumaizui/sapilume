import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, relative, resolve } from 'node:path';
import { coverageSummaryDigest, executionCandidate, executionFileDigest } from './test-execution-result.mjs';

// Preserve Vitest's error types and hook boundaries; its JSON reporter only
// retains formatted failure messages, which cannot distinguish setup failures.
export default class ExecutionReporter {
  hookStarts = new Map();

  onInit(context) {
    this.root = context.config.root;
    this.output = process.env.SAPILUME_MUTATION_REPORT;
    if (this.output !== undefined || !context.config.coverage.enabled) return;
    this.repositoryRoot = resolve(import.meta.dirname, '..');
    this.candidate = executionCandidate(this.repositoryRoot);
    this.summary = resolve(this.root, context.config.coverage.reportsDirectory, 'coverage-summary.json');
    this.output = resolve(dirname(this.summary), 'test-results.json');
    rmSync(this.output, { force: true });
  }

  onHookStart({ entity, name }) {
    this.hookStarts.set(`${entity.id}:${name}`, { name, entity: entity.id });
  }

  onHookEnd({ entity, name }) {
    this.hookStarts.delete(`${entity.id}:${name}`);
  }

  onCoverage(coverage) {
    if (this.candidate === undefined) return;
    const summary = { total: coverage.getCoverageSummary().toJSON() };
    for (const path of coverage.files()) summary[path] = coverage.fileCoverageFor(path).toSummary().toJSON();
    this.summarySha256 = coverageSummaryDigest(summary);
  }

  onTestRunEnd(modules, unhandledErrors, reason) {
    if (this.output === undefined) return;
    const report = {
      reason,
      unhandledErrors,
      // Vitest emits hook-end only after successful completion. A failed hook
      // leaves its start unmatched even when its error is an AssertionError.
      hookFailures: [...this.hookStarts.values()],
      modules: modules.map((module) => ({
        file: relative(this.root, module.moduleId).replaceAll('\\', '/'),
        errors: [module, ...module.children.allSuites()].flatMap((suite) => suite.errors()),
        tests: [...module.children.allTests()].map((test) => ({
          id: test.id,
          name: test.fullName,
          project: test.project.name,
          ...test.result(),
        })),
      })),
    };
    if (this.candidate !== undefined) {
      report.candidate = this.candidate;
      report.candidateUnchanged = JSON.stringify(this.candidate) === JSON.stringify(executionCandidate(this.repositoryRoot));
      report.summarySha256 = this.summarySha256;
      report.modules = report.modules.map((module, index) => ({
        ...module,
        file: relative(this.repositoryRoot, modules[index].moduleId).replaceAll('\\', '/'),
        sourceSha256: executionFileDigest(modules[index].moduleId),
      }));
    }
    mkdirSync(dirname(this.output), { recursive: true });
    writeFileSync(this.output, JSON.stringify(report));
  }
}
