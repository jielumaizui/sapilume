import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { InMemorySecureCredentialStore } from '../platform/platform-adapter.js';
import { lifecycleTestMaterializer as materializer } from '../test-support/lifecycle-install-materializer-fixture.js';
import { CompletingLifecycleService, TestLifecycleEffectOwner } from '../test-support/lifecycle-native-fixtures.js';
import { resolveInstallLayout } from './install-layout.js';
import { InstallationLifecycleCoordinator } from './installation-lifecycle-coordinator.js';
import { InstallationLifecycleStore } from './installation-lifecycle-store.js';
import { type LifecycleExternalEffect, type LifecycleExternalEffectNativeOwner, LifecycleExternalEffectRegistry } from './lifecycle-external-effects.js';
import { readLifecycleActionPlan, readLifecycleOperationFacts } from './lifecycle-operation-artifact.js';

const roots: string[] = [];
afterEach(() => {
  while (roots.length > 0) rmSync(roots.pop()!, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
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
  it('persists REGISTER/PRESERVE ownership and never removes the preserved effect', async () => {
    const root = mkdtempSync(join(tmpdir(), 'sapilume-lifecycle-effect-rollback-'));
    roots.push(root);
    const layout = resolveInstallLayout({ HOME: join(root, 'home') }, root);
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
    expect(actions.filter(({ ownerKind }) => ownerKind === 'EXTERNAL_EFFECT').map(({ actionKind }) => actionKind)).toEqual(['REPLACE', 'REGISTER']);
    await expect(preserved.query('/isolated/codex/plugin')).resolves.not.toBeNull();
    await expect(created.query('/managed/claude/settings.json')).resolves.toBeNull();

    await coordinator.rollbackInterruptedInstall();

    expect(new InstallationLifecycleStore(layout.lifecycleStorePath).read()).toBeNull();
    await expect(preserved.query('/isolated/codex/plugin')).resolves.not.toBeNull();
    await expect(created.query('/managed/claude/settings.json')).resolves.toBeNull();
  });
});
