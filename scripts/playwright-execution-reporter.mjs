import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, relative, resolve } from 'node:path';
import { executionCandidate, executionFileDigest } from './test-execution-result.mjs';

const root = resolve(import.meta.dirname, '..');
const output = resolve(root, 'playwright-report', 'test-results.json');

export default class ExecutionReporter {
  modules = new Map();
  errors = [];

  onBegin() {
    rmSync(output, { force: true });
    this.candidate = executionCandidate(root);
  }

  onTestEnd(test, result) {
    const file = relative(root, test.location.file).replaceAll('\\', '/');
    let module = this.modules.get(file);
    if (module === undefined) {
      module = { file, sourceSha256: executionFileDigest(test.location.file), tests: [], errors: [] };
      this.modules.set(file, module);
    }
    module.tests.push({
      id: test.id,
      name: test.titlePath().join(' > '),
      project: test.parent.project()?.name ?? '',
      state: result.status,
      expectedStatus: test.expectedStatus,
      retry: result.retry,
      errors: result.errors,
    });
  }

  onError(error) {
    this.errors.push(error);
  }

  onEnd(result) {
    if (this.candidate === undefined) return;
    mkdirSync(dirname(output), { recursive: true });
    writeFileSync(
      output,
      JSON.stringify({
        candidate: this.candidate,
        candidateUnchanged: JSON.stringify(this.candidate) === JSON.stringify(executionCandidate(root)),
        reason: result.status,
        unhandledErrors: this.errors,
        hookFailures: [],
        modules: [...this.modules.values()],
      }),
    );
  }
}
