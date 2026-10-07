import { writeFileSync } from 'node:fs';
import { relative } from 'node:path';

// Preserve Vitest's error types and hook boundaries; its JSON reporter only
// retains formatted failure messages, which cannot distinguish setup failures.
export default class MutationReporter {
  hookStarts = new Map();

  onInit(context) {
    this.root = context.config.root;
  }

  onHookStart({ entity, name }) {
    this.hookStarts.set(`${entity.id}:${name}`, { name, entity: entity.id });
  }

  onHookEnd({ entity, name }) {
    this.hookStarts.delete(`${entity.id}:${name}`);
  }

  onTestRunEnd(modules, unhandledErrors, reason) {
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
    writeFileSync(process.env.SAPILUME_MUTATION_REPORT, JSON.stringify(report));
  }
}
