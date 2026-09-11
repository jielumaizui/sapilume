import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import type { CoreServiceDescriptor } from '@sapilume/agent-connector-bridge/core-service';
import { InMemorySecureCredentialStore } from '../platform/platform-adapter.js';
import { InstallationLifecycleStore } from '../composition/installation-lifecycle-store.js';
import { acquireInstallationLifecycleLock } from '../composition/installation-lifecycle-lock.js';
import { type LifecycleExternalEffect } from '../composition/lifecycle-external-effects.js';
import { nativeLockDurability } from '../composition/native-lock-durability.js';
import { applyStableLauncherTransition } from '../composition/stable-launcher-store.js';
import { CompletingLifecycleService, TestLifecycleEffectOwner } from './lifecycle-native-fixtures.js';

export class FailingLifecycleEffectOwner extends TestLifecycleEffectOwner {
  private failed = false;
  override apply(expected: LifecycleExternalEffect): Promise<void> {
    if (!this.failed) {
      this.failed = true;
      return Promise.reject(new Error('simulated native effect crash'));
    }
    return super.apply(expected);
  }
}

export class ArmedInstallEffectOwner extends TestLifecycleEffectOwner {
  private failNextApply = false;

  armFailure(): void {
    this.failNextApply = true;
  }

  override apply(expected: LifecycleExternalEffect): Promise<void> {
    if (this.failNextApply) {
      this.failNextApply = false;
      return Promise.reject(new Error('simulated reinstall effect crash'));
    }
    return super.apply(expected);
  }
}

export class ArmedInstallCredentialStore extends InMemorySecureCredentialStore {
  private failCreateAt: number | null = null;
  private armedCreateIndex = 0;

  armFailure(index: number): void {
    this.failCreateAt = index;
    this.armedCreateIndex = 0;
  }

  override create(service: string, account: string, secret: string): Promise<void> {
    if (this.failCreateAt !== null) {
      const index = this.armedCreateIndex;
      this.armedCreateIndex += 1;
      if (index === this.failCreateAt) {
        this.failCreateAt = null;
        return Promise.reject(new Error(`simulated reinstall credential ${index} crash`));
      }
    }
    return super.create(service, account, secret);
  }
}

export class RetirementDriftLifecycleEffectOwner extends FailingLifecycleEffectOwner {
  private driftInjected = false;

  constructor(
    objectRef: string,
    private readonly lifecycleStorePath: string,
  ) {
    super(objectRef);
  }

  override query(objectRef: string): Promise<LifecycleExternalEffect | null> {
    const phase = new InstallationLifecycleStore(this.lifecycleStorePath).read()?.coordinatorPayload.currentOperation?.phasePayload.phase;
    if (!this.driftInjected && phase === 'LEGACY_RETIRING') {
      this.driftInjected = true;
      return Promise.resolve(null);
    }
    return super.query(objectRef);
  }
}

export class FailingStableUnloadService extends CompletingLifecycleService {
  private failedStableUnload = false;
  override unload(descriptor?: CoreServiceDescriptor): Promise<void> {
    if (!this.failedStableUnload && descriptor?.programArguments.some((value) => value.includes('stable-launcher')) === true) {
      this.failedStableUnload = true;
      return Promise.reject(new Error('simulated supervisor crash after target attestation'));
    }
    return super.unload();
  }
}

export class BootstrapRequiredLifecycleService extends CompletingLifecycleService {
  private unloaded = false;

  override install(descriptor: CoreServiceDescriptor): Promise<void> {
    this.unloaded = false;
    this.seedInstalled(descriptor);
    return Promise.resolve();
  }

  override async kickstart(): Promise<void> {
    if (this.unloaded) throw new Error('test service must be bootstrapped after unload');
    await super.kickstart();
  }

  override async unload(): Promise<void> {
    this.unloaded = true;
    await super.unload();
  }
}

export class DefinitionPresentWithoutRegistrationService extends CompletingLifecycleService {
  installCalls = 0;
  kickstartCalls = 0;

  override async install(descriptor: CoreServiceDescriptor): Promise<void> {
    this.installCalls += 1;
    if (this.installCalls === 1) {
      this.seedInstalled(descriptor);
      await this.unload();
      throw new Error('simulated bootstrap failure after definition write');
    }
    await super.install(descriptor);
  }

  override async kickstart(): Promise<void> {
    this.kickstartCalls += 1;
    throw new Error('registration-absent recovery must bootstrap instead of kickstart');
  }
}

export class FailOnceCredentialDeleteStore extends InMemorySecureCredentialStore {
  private failed = false;
  override delete(service: string, account: string): Promise<void> {
    if (!this.failed) {
      this.failed = true;
      return Promise.reject(new Error('simulated credential cleanup crash'));
    }
    return super.delete(service, account);
  }
}

export class CrashAfterServiceRemoval extends CompletingLifecycleService {
  private failed = false;
  override async uninstall(_descriptor?: CoreServiceDescriptor): Promise<void> {
    await super.uninstall();
    if (!this.failed) {
      this.failed = true;
      throw new Error('simulated crash after service removal');
    }
  }
}

export class HardCrashLifecycleService extends CompletingLifecycleService {
  override async install(descriptor: CoreServiceDescriptor): Promise<void> {
    this.seedInstalled(descriptor);
    const baton = acquireInstallationLifecycleLock(join(this.root, 'control'), 'CORE', nativeLockDurability);
    try {
      const store = new InstallationLifecycleStore(this.storePath);
      const beforeIntent = store.read()!;
      const attemptId = randomUUID();
      const withIntent = store.compareAndSwap(beforeIntent.launcherControl.storeRevision, baton, (value) => ({
        ...value,
        launcherControl: applyStableLauncherTransition({
          control: value.launcherControl,
          transition: 'WRITE_TARGET_INTENT',
          nowMs: 10,
          attemptId,
        }),
      }));
      store.compareAndSwap(withIntent.launcherControl.storeRevision, baton, (value) => ({
        ...value,
        launcherControl: applyStableLauncherTransition({
          control: value.launcherControl,
          transition: 'HANDLE_TARGET_HARD_CRASH',
          nowMs: 11,
        }),
      }));
    } finally {
      baton.release();
    }
  }
}

export class BaselineHardCrashLifecycleService extends CompletingLifecycleService {
  override async install(descriptor: CoreServiceDescriptor): Promise<void> {
    if (!descriptor.programArguments.some((value) => value.includes('stable-launcher'))) {
      this.seedInstalled(descriptor);
      return;
    }
    this.seedInstalled(descriptor);
    setTimeout(() => {
      this.crashTarget();
    }, 0);
  }

  private crashTarget(): void {
    const baton = acquireInstallationLifecycleLock(join(this.root, 'control'), 'CORE', nativeLockDurability);
    try {
      const store = new InstallationLifecycleStore(this.storePath);
      const beforeIntent = store.read()!;
      const attemptId = randomUUID();
      const withIntent = store.compareAndSwap(beforeIntent.launcherControl.storeRevision, baton, (value) => ({
        ...value,
        launcherControl: applyStableLauncherTransition({
          control: value.launcherControl,
          transition: 'WRITE_TARGET_INTENT',
          nowMs: 10,
          attemptId,
        }),
      }));
      store.compareAndSwap(withIntent.launcherControl.storeRevision, baton, (value) => ({
        ...value,
        launcherControl: applyStableLauncherTransition({
          control: value.launcherControl,
          transition: 'HANDLE_TARGET_HARD_CRASH',
          nowMs: 11,
        }),
      }));
    } finally {
      baton.release();
    }
  }
}
