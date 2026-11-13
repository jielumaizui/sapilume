import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { InMemorySecureCredentialStore } from '../platform/platform-adapter.js';
import { runAllCleanups } from '../support/resource-cleanup.js';
import { lifecycleTestMaterializer as materializer } from '../test-support/lifecycle-install-materializer-fixture.js';
import { drainLifecycleServiceAttestations, CompletingLifecycleService, TestLifecycleEffectOwner } from '../test-support/lifecycle-native-fixtures.js';
import { resolveInstallLayout } from './install-layout.js';
import { InstallationLifecycleCoordinator } from './installation-lifecycle-coordinator.js';
import { InstallationLifecycleStore } from './installation-lifecycle-store.js';
import { type LifecycleExternalEffect, type LifecycleExternalEffectNativeOwner, LifecycleExternalEffectRegistry } from './lifecycle-external-effects.js';
import { decodeInstallExternalEffectApplyPlan } from './lifecycle-install-artifact.js';
import { readLifecycleActionPlan, readLifecycleOperationFacts } from './lifecycle-operation-artifact.js';
import * as lifecycleArtifact from './lifecycle-operation-artifact.js';
import { ProductionInstallationLifecycle } from './production-installation-lifecycle.js';

const roots: string[] = [];
afterEach(async () => {
  const failures: unknown[] = [];
  try {
    await drainLifecycleServiceAttestations();
  } catch (error) {
    failures.push(error);
  }
  try {
    if (process.platform === 'win32') {
      runAllCleanups(
        'external effect rollback fixture cleanup failed',
        roots
          .splice(0)
          .reverse()
          .map((root) => () => rmSync(root, { recursive: true, force: true })),
      );
    } else {
      while (roots.length > 0) rmSync(roots.pop()!, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  } catch (error) {
    failures.push(error);
  }
  if (failures.length === 1) throw failures[0];
  if (failures.length > 1) throw new AggregateError(failures, 'lifecycle attestation and directory cleanup failed');
});

class FailingCreatedEffectOwner implements LifecycleExternalEffectNativeOwner {
  readonly kind = 'claude-code-hooks' as const;
  private current: LifecycleExternalEffect | null = null;

  plan(): Promise<LifecycleExternalEffect> {
    return Promise.resolve({ kind: this.kind, objectRef: '/managed/claude/settings.json', definitionDigest: `sha256:${'a'.repeat(64)}` });
  }
  apply(expected: LifecycleExternalEffect): Promise<void> {
    this.current = expected;
    return Promise.reject(new Error('simulated secondary effect crash after mutation'));
  }
  query(objectRef: string): Promise<LifecycleExternalEffect | null> {
    return Promise.resolve(this.current?.objectRef === objectRef ? this.current : null);
  }
  remove(): Promise<void> {
    this.current = null;
    return Promise.resolve();
  }
}

describe('installation lifecycle external-effect rollback', () => {
  it.skipIf(process.platform !== 'win32')('recovers a synthetic native prestate from the published INSTALL artifact with a new coordinator', async () => {
    const root = mkdtempSync(join(tmpdir(), 'sapilume-lifecycle-replace-rollback-'));
    roots.push(root);
    const layout = resolveInstallLayout({ HOME: join(root, 'home') }, join(root, 'installation'));
    const statePath = join(root, 'isolated-native-state.txt');
    const beforeState = 'synthetic-owned-partial-disabled';
    writeFileSync(statePath, beforeState);
    const effect: LifecycleExternalEffect = { kind: 'hermes-plugin', objectRef: statePath, definitionDigest: `sha256:${'a'.repeat(64)}` };
    const primary = new Error('synthetic apply failed after publication');
    const rollbackFailure = new Error('synthetic rollback interrupted before restore');
    const removePreexisting = vi.fn(async () => undefined);
    const nativeOwner = (interruptRestore: boolean): LifecycleExternalEffectNativeOwner => ({
      kind: effect.kind,
      plan: async () => effect,
      captureState: async () => readFileSync(statePath, 'utf8'),
      query: async () => (readFileSync(statePath, 'utf8') === 'synthetic-ready' ? effect : null),
      queryCleanupState: async () => (readFileSync(statePath, 'utf8') === 'synthetic-ready' ? 'EXACT' : 'PARTIAL_CONFLICT'),
      apply: async () => {
        writeFileSync(statePath, 'synthetic-ready');
        throw primary;
      },
      restoreState: async (_expected, savedState) => {
        if (interruptRestore) throw rollbackFailure;
        if (savedState !== beforeState) throw new Error('unexpected serialized native prestate');
        writeFileSync(statePath, savedState);
      },
      remove: removePreexisting,
    });
    const credentials = new InMemorySecureCredentialStore();
    const coordinator = (interruptRestore: boolean) =>
      new InstallationLifecycleCoordinator(layout, {
        launcher: new CompletingLifecycleService(layout.dataDir, layout.lifecycleStorePath),
        credentials,
        materializer: materializer(layout),
        externalEffects: new LifecycleExternalEffectRegistry([nativeOwner(interruptRestore)]),
        controlCenterPort: 43119,
        terminalTimeoutMs: 1_000,
        terminalPollIntervalMs: 1,
      });
    await expect(coordinator(true).install()).rejects.toMatchObject({ primaryError: primary, cleanupFailures: [rollbackFailure] });
    expect(readFileSync(statePath, 'utf8')).toBe('synthetic-ready');
    const stored = new InstallationLifecycleStore(layout.lifecycleStorePath).read()!;
    const operation = stored.coordinatorPayload.currentOperation;
    if (operation?.kind !== 'INSTALL' || operation.phasePayload.operationArtifact === null) throw new Error('published INSTALL artifact absent');
    const artifact = operation.phasePayload.operationArtifact;
    const identity = {
      descriptor: artifact,
      operationId: operation.operationId,
      kind: 'INSTALL' as const,
      operationsRoot: stored.coordinatorPayload.roots.operationsRoot,
    };
    const facts = readLifecycleOperationFacts(identity);
    const actions = readLifecycleActionPlan({ ...identity, planRef: facts['cleanupPlanRef'] });
    const decoded = decodeInstallExternalEffectApplyPlan(actions);
    expect(decoded).toEqual([{ effect, disposition: 'REPLACE', beforeState }]);
    const nativeAction = actions.find(({ ownerKind }) => ownerKind === 'EXTERNAL_EFFECT')!;
    expect(nativeAction.actionKind).toBe('REPLACE');
    expect(Buffer.from(nativeAction.before!).equals(Buffer.from(nativeAction.after!))).toBe(false);
    await expect(coordinator(false).rollbackInterruptedInstall()).resolves.toBeUndefined();
    expect(removePreexisting).not.toHaveBeenCalled();
    expect(readFileSync(statePath, 'utf8')).toBe(beforeState);
    expect(new InstallationLifecycleStore(layout.lifecycleStorePath).read()).toBeNull();
    expect(existsSync(artifact.root)).toBe(false);
  });

  it.each(process.platform === 'win32' ? ['uninterrupted', 'before-artifact-cleanup', 'after-artifact-cleanup'] : ['uninterrupted'])(
    'persists REGISTER/PRESERVE ownership and never removes the preserved effect (%s)',
    async (crashEdge) => {
      const container = mkdtempSync(join(tmpdir(), 'sapilume-lifecycle-effect-rollback-'));
      roots.push(container);
      const root = join(container, 'installation');
      const layout = resolveInstallLayout({ HOME: join(container, 'home') }, root);
      const service = new CompletingLifecycleService(root, layout.lifecycleStorePath);
      const preserved = new TestLifecycleEffectOwner();
      await preserved.seed();
      const created = new FailingCreatedEffectOwner();
      const coordinator = new InstallationLifecycleCoordinator(layout, {
        launcher: service,
        credentials: new InMemorySecureCredentialStore(),
        materializer: materializer(layout),
        externalEffects: new LifecycleExternalEffectRegistry([preserved, created]),
        controlCenterPort: 43119,
        terminalTimeoutMs: 1_000,
        terminalPollIntervalMs: 1,
      });

      await expect(coordinator.install()).rejects.toThrow('simulated secondary effect crash after mutation');
      const stored = new InstallationLifecycleStore(layout.lifecycleStorePath).read()!;
      if (stored.coordinatorPayload.currentOperation?.kind !== 'INSTALL') throw new Error('test operation absent');
      const artifact = stored.coordinatorPayload.currentOperation.phasePayload.operationArtifact;
      if (artifact === null) throw new Error('test operation artifact absent');
      const facts = readLifecycleOperationFacts({
        descriptor: artifact,
        operationId: stored.coordinatorPayload.currentOperation.operationId,
        kind: 'INSTALL',
        operationsRoot: stored.coordinatorPayload.roots.operationsRoot,
      });
      const actions = readLifecycleActionPlan({
        descriptor: artifact,
        operationId: stored.coordinatorPayload.currentOperation.operationId,
        kind: 'INSTALL',
        operationsRoot: stored.coordinatorPayload.roots.operationsRoot,
        planRef: facts['cleanupPlanRef'],
      });
      expect(actions.filter(({ ownerKind }) => ownerKind === 'EXTERNAL_EFFECT').map(({ actionKind }) => actionKind)).toEqual(
        process.platform === 'win32' ? ['REPLACE', 'REPLACE'] : ['REPLACE', 'REGISTER'],
      );
      expect(decodeInstallExternalEffectApplyPlan(actions).map(({ disposition }) => disposition)).toEqual(['PRESERVE', 'REGISTER']);
      await expect(preserved.query('/isolated/codex/plugin')).resolves.not.toBeNull();
      await expect(created.query('/managed/claude/settings.json')).resolves.toBeNull();

      if (crashEdge === 'uninterrupted') {
        await expect(coordinator.rollbackInterruptedInstall()).resolves.toBeUndefined();
      } else {
        const remove = lifecycleArtifact.removeLifecycleOperationArtifact;
        const crash = vi.spyOn(lifecycleArtifact, 'removeLifecycleOperationArtifact').mockImplementation((input) => {
          if (crashEdge === 'after-artifact-cleanup') remove(input);
          throw new Error('SIMULATED_INSTALL_ROLLBACK_CLEANUP_CRASH');
        });
        try {
          await expect(coordinator.rollbackInterruptedInstall()).rejects.toThrow('SIMULATED_INSTALL_ROLLBACK_CLEANUP_CRASH');
        } finally {
          crash.mockRestore();
        }
        const store = new InstallationLifecycleStore(layout.lifecycleStorePath);
        expect(store.read()?.launcherControl.operationControl?.status).toBe('ROLLED_BACK');
        const production = Object.create(ProductionInstallationLifecycle.prototype) as ProductionInstallationLifecycle;
        Reflect.set(production, 'store', store);
        Reflect.set(production, 'coordinator', () => coordinator);
        const resume = vi.spyOn(coordinator, 'resumeInterruptedInstall');
        try {
          await expect(production.install()).rejects.toThrow('interrupted install rolled back; run install again');
          expect(resume).not.toHaveBeenCalled();
        } finally {
          resume.mockRestore();
        }
      }

      expect(new InstallationLifecycleStore(layout.lifecycleStorePath).read()).toBeNull();
      await expect(preserved.query('/isolated/codex/plugin')).resolves.not.toBeNull();
      await expect(created.query('/managed/claude/settings.json')).resolves.toBeNull();
    },
  );
});
