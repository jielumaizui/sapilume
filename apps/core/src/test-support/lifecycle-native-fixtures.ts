import { createHash, randomUUID } from 'node:crypto';
import { join } from 'node:path';
import type { CoreServiceController, CoreServiceDescriptor } from '@sapilume/agent-connector-bridge/core-service';
import { acquireInstallationLifecycleLock } from '../composition/installation-lifecycle-lock.js';
import { InstallationLifecycleStore } from '../composition/installation-lifecycle-store.js';
import { attestStableCoreActivation } from '../composition/lifecycle-activation.js';
import type { LifecycleExternalEffect, LifecycleExternalEffectNativeOwner } from '../composition/lifecycle-external-effects.js';
import { nativeLockDurability } from '../composition/native-lock-durability.js';
import { applyStableLauncherTransition } from '../composition/stable-launcher-store.js';

const pendingAttestations: Promise<void>[] = [];

export async function drainLifecycleServiceAttestations(): Promise<void> {
  const results = await Promise.allSettled(pendingAttestations.splice(0));
  const failures = results.flatMap((result) => (result.status === 'rejected' ? [result.reason] : []));
  if (failures.length === 1) throw failures[0];
  if (failures.length > 1) throw new AggregateError(failures, 'deferred lifecycle attestations failed');
}
export class CompletingLifecycleService implements CoreServiceController {
  readonly serviceKind = 'macos-launch-agent' as const;
  readonly serviceId = 'com.sapilume.lifecycle-test';
  readonly definitionPath: string;
  private installed: string | null = null;
  private loaded = false;

  constructor(
    protected readonly root: string,
    protected readonly storePath: string,
  ) {
    this.definitionPath = join(root, 'service.plist');
  }

  renderDefinition(descriptor: CoreServiceDescriptor): string {
    return JSON.stringify({
      programArguments: descriptor.programArguments,
      environment: descriptor.environment,
      stdoutPath: descriptor.stdoutPath,
      stderrPath: descriptor.stderrPath,
    });
  }
  seedInstalled(descriptor: CoreServiceDescriptor): void {
    this.installed = this.renderDefinition(descriptor);
    this.loaded = true;
  }
  readInstalledDefinition(): string | null {
    return this.installed;
  }
  async install(descriptor: CoreServiceDescriptor): Promise<void> {
    this.installed = this.renderDefinition(descriptor);
    this.loaded = true;
    const operation = new InstallationLifecycleStore(this.storePath).read()?.coordinatorPayload.currentOperation;
    // Restoring an unmanaged service has no lifecycle activation to attest yet.
    if (operation == null) return;
    if (operation?.kind === 'BASELINE_ADOPT' && descriptor.programArguments.some((value) => value.includes('stable-launcher'))) {
      if (process.platform === 'win32') {
        const pending = new Promise<void>((resolve) => setTimeout(resolve, 0)).then(() => this.attest(descriptor));
        pendingAttestations.push(pending);
        void pending.catch(() => undefined);
      } else {
        setTimeout(() => {
          void this.attest(descriptor);
        }, 0);
      }
      return;
    }
    await this.attest(descriptor);
  }

  private async attest(descriptor: CoreServiceDescriptor): Promise<void> {
    const baton = acquireInstallationLifecycleLock(join(this.root, 'control'), 'CORE', nativeLockDurability);
    try {
      const store = new InstallationLifecycleStore(this.storePath);
      const current = store.read()!;
      if (!['INSTALL', 'BASELINE_ADOPT'].includes(current.coordinatorPayload.currentOperation?.kind ?? '')) return;
      if (current.launcherControl.installationState.mode !== 'ACTIVE') throw new Error('test pair absent');
      const attemptId = randomUUID();
      store.compareAndSwap(current.launcherControl.storeRevision, baton, (value) => ({
        ...value,
        launcherControl: applyStableLauncherTransition({
          control: value.launcherControl,
          transition: 'WRITE_TARGET_INTENT',
          nowMs: 10,
          attemptId,
        }),
      }));
      const active = store.read()!;
      if (active.launcherControl.installationState.mode !== 'ACTIVE') throw new Error('test pair absent');
      const pair = active.launcherControl.installationState.activePair;
      await attestStableCoreActivation({
        storePath: this.storePath,
        generationsRoot: join(this.root, 'generations'),
        baton,
        pair,
        launchAttemptToken: attemptId,
        uiRoot: join(pair.executableRoot, pair.uiRootRelative),
        nowMs: 11,
        service: this,
        serviceDescriptor: descriptor,
      });
    } finally {
      baton.release();
    }
  }
  kickstart(): Promise<void> {
    this.loaded = true;
    return Promise.resolve();
  }
  unload(): Promise<void> {
    this.loaded = false;
    return Promise.resolve();
  }
  removeDefinition(): void {
    this.installed = null;
  }
  uninstall(): Promise<void> {
    this.loaded = false;
    this.installed = null;
    return Promise.resolve();
  }
  isLoaded(): Promise<boolean> {
    return Promise.resolve(this.loaded);
  }
  loadedPid(): Promise<number | null> {
    return Promise.resolve(this.loaded ? process.pid : null);
  }
  ownsRuntime(): Promise<boolean> {
    return Promise.resolve(this.loaded);
  }
  uninstallRecoveryAction(): string {
    return 'test';
  }
}

export class TestLifecycleEffectOwner implements LifecycleExternalEffectNativeOwner {
  readonly kind = 'codex-plugin' as const;
  protected current: LifecycleExternalEffect | null = null;
  constructor(private readonly objectRef = '/isolated/codex/plugin') {}
  plan(): Promise<LifecycleExternalEffect> {
    return Promise.resolve({
      kind: this.kind,
      objectRef: this.objectRef,
      definitionDigest: `sha256:${createHash('sha256').update(this.objectRef).digest('hex')}`,
    });
  }
  apply(expected: LifecycleExternalEffect): Promise<void> {
    this.current = expected;
    return Promise.resolve();
  }
  query(objectRef: string): Promise<LifecycleExternalEffect | null> {
    return Promise.resolve(this.current?.objectRef === objectRef ? this.current : null);
  }
  remove(): Promise<void> {
    this.current = null;
    return Promise.resolve();
  }
  clear(): void {
    this.current = null;
  }
  seed(): Promise<void> {
    return this.apply({
      kind: this.kind,
      objectRef: this.objectRef,
      definitionDigest: `sha256:${createHash('sha256').update(this.objectRef).digest('hex')}`,
    });
  }
}

export class SecondaryLifecycleEffectOwner implements LifecycleExternalEffectNativeOwner {
  readonly kind = 'claude-code-hooks' as const;
  private current: LifecycleExternalEffect | null = null;

  constructor(private readonly objectRef = '/managed/claude/settings.json') {}

  plan(): Promise<LifecycleExternalEffect> {
    return Promise.resolve({
      kind: this.kind,
      objectRef: this.objectRef,
      definitionDigest: `sha256:${createHash('sha256').update(this.objectRef).digest('hex')}`,
    });
  }

  apply(expected: LifecycleExternalEffect): Promise<void> {
    this.current = expected;
    return Promise.resolve();
  }

  query(objectRef: string): Promise<LifecycleExternalEffect | null> {
    return Promise.resolve(this.current?.objectRef === objectRef ? this.current : null);
  }

  remove(): Promise<void> {
    this.current = null;
    return Promise.resolve();
  }
}
