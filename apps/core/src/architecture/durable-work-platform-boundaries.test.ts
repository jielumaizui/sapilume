import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import { describe, expect, it } from 'vitest';

const repositoryRoot = resolve(import.meta.dirname, '../../../..');
const source = (path: string): string => readFileSync(join(repositoryRoot, path), 'utf8');
const toPosix = (path: string): string => path.split(sep).join('/');

function productionTypeScriptFiles(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) return entry.name === 'test-support' ? [] : productionTypeScriptFiles(path);
    return entry.name.endsWith('.ts') && !/\.(?:test|integration)\.ts$/u.test(entry.name) ? [path] : [];
  });
}

describe('durable-work ownership boundary', () => {
  it('keeps the shared scheduler on its original single-owner behavior', () => {
    const contract = source('apps/core/src/support/durable-work/owner-work-contract.ts');
    const runner = source('apps/core/src/support/durable-work/durable-work-runner.ts');

    expect(contract).not.toMatch(/Continuation|ExecutionContext|ExecutionResult|releaseClaim/u);
    expect(runner).not.toMatch(/process\.platform|AsyncLocalStorage|STOPPING|STOPPED|DURABLE_WORK_STOP_TIMEOUT|Continuation/u);
    expect(runner).not.toMatch(/protected (?:suspendClaimAdmission|resumeClaimAdmission|stopAdmission|yieldMaintenanceParticipant)/u);
    expect(runner).toContain('await Promise.all([...this.activeTicks, ...this.activeForegroundPasses]);');
    expect(runner).toContain('await Promise.all([...this.activeTicks]);');
    expect(runner).toContain('attempted += await this.executeClaims(participant, claims, signal, 1, inheritedExclusive);');
  });

  it('constructs exactly one production runner without a platform factory or subclass', () => {
    const production = productionTypeScriptFiles(join(repositoryRoot, 'apps/core/src'));
    const constructors = production
      .filter((path) => readFileSync(path, 'utf8').includes('new DurableWorkRunner('))
      .map((path) => toPosix(relative(repositoryRoot, path)));
    const runtimePolicy = source('apps/core/src/composition/core-runtime-platform-policy.ts');
    const root = source('apps/core/src/composition/root.ts');
    const coreStack = source('apps/core/src/composition/core-stack.ts');
    const ownerComposition = source('apps/core/src/composition/core-stack-owner-work.ts');

    expect(constructors).toEqual(['apps/core/src/composition/core-stack-owner-work.ts']);
    expect(`${runtimePolicy}\n${root}\n${coreStack}\n${ownerComposition}`).not.toMatch(/durableWorkRunnerFactory|DurableWorkRunnerFactory/u);
    expect(ownerComposition).toContain('const durableWorkRunner = new DurableWorkRunner({');
    expect(existsSync(join(repositoryRoot, 'apps/core/src/composition/windows-durable-work-runner.ts'))).toBe(false);
    expect(existsSync(join(repositoryRoot, 'apps/core/src/support/durable-work/windows-durable-work-continuation-owner.ts'))).toBe(false);
  });

  it('keeps Windows shutdown coordination in the existing Windows lifecycle owner', () => {
    const runtimePolicy = source('apps/core/src/composition/core-runtime-platform-policy.ts');
    const lifecycle = source('apps/core/src/composition/windows-core-stack-lifecycle.ts');

    expect(runtimePolicy).toContain('createWindowsCoreStackLifecycle');
    expect(lifecycle).toContain('input.durableWorkRunner.stop()');
    expect(lifecycle).not.toMatch(/Continuation|Epoch|AsyncLocalStorage/u);
  });
});
