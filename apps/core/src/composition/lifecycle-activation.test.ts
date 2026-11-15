import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { CoreServiceController, CoreServiceDescriptor } from '@sapilume/agent-connector-bridge/core-service';
import { secureNativeFiles } from '@sapilume/agent-connector-bridge/secure-native-files';
import { afterEach, describe, expect, it } from 'vitest';
import { canonicalJsonScj1 } from '../support/canonical-json.js';
import { runAllCleanups } from '../support/resource-cleanup.js';
import { lifecyclePayloadFixture } from '../test-support/installation-lifecycle-fixture.js';
import { createInstallationFixtureRoot } from '../test-support/temporary-installation-root.js';
import { rootIdentityV1 } from './fs-target-discipline.js';
import {
  type InstallationLifecyclePayload,
  InstallationLifecyclePayloadSchema,
  InstallationLifecyclePayloadV1Schema,
} from './installation-lifecycle-contract.js';
import { acquireInstallationLifecycleLock, type InstallationLifecycleLockBaton } from './installation-lifecycle-lock.js';
import { InstallationLifecycleStore } from './installation-lifecycle-store.js';
import { attestStableCoreActivation, finalizeInstallActivation } from './lifecycle-activation.js';
import { nativeLockDurability } from './native-lock-durability.js';

const roots: string[] = [];
const batons: InstallationLifecycleLockBaton[] = [];
afterEach(() => {
  runAllCleanups('lifecycle activation fixture cleanup failed', [
    ...batons
      .splice(0)
      .reverse()
      .map((baton) => () => baton.release()),
    ...roots
      .splice(0)
      .reverse()
      .map((root) => () => rmSync(root, { recursive: true, force: true })),
  ]);
});

const digest = (value: string): string => createHash('sha256').update(Buffer.from(value, 'utf8')).digest('hex');
const pairDigest = (value: unknown): string => digest(canonicalJsonScj1(value, Error));

/** Host-faithful lifecycle identity: tests must describe the platform they actually run on. */
const HOST_PLATFORM: 'darwin' | 'win32' = process.platform === 'win32' ? 'win32' : 'darwin';
const HOST_ARCH: 'x64' | 'arm64' = process.arch === 'x64' ? 'x64' : 'arm64';
const HOST = { platform: HOST_PLATFORM, arch: HOST_ARCH } as const;

class OwnedService implements CoreServiceController {
  readonly serviceKind = 'macos-launch-agent' as const;
  readonly serviceId = 'com.sapilume.test';
  readonly definitionPath: string;
  constructor(
    private readonly definition: string,
    root: string,
    private readonly owned = true,
  ) {
    this.definitionPath = join(root, 'service.plist');
  }
  renderDefinition(): string {
    return this.definition;
  }
  readInstalledDefinition(): string | null {
    return this.definition;
  }
  install(): Promise<void> {
    return Promise.resolve();
  }
  kickstart(): Promise<void> {
    return Promise.resolve();
  }
  unload(): Promise<void> {
    return Promise.resolve();
  }
  removeDefinition(): void {}
  uninstall(): Promise<void> {
    return Promise.resolve();
  }
  isLoaded(): Promise<boolean> {
    return Promise.resolve(this.owned);
  }
  loadedPid(): Promise<number | null> {
    return Promise.resolve(this.owned ? process.pid : null);
  }
  ownsRuntime(): Promise<boolean> {
    return Promise.resolve(this.owned);
  }
  uninstallRecoveryAction(): string {
    return 'test';
  }
}

function createArtifact(controlRoot: string, operationId: string) {
  const operationsRoot = join(controlRoot, 'operations');
  const root = join(operationsRoot, operationId);
  mkdirSync(root, { recursive: true, mode: 0o700 });
  chmodSync(operationsRoot, 0o700);
  chmodSync(root, 0o700);
  const facts = canonicalJsonScj1({ schema: 'INSTALL_FACTS_V1', target: 'test' }, Error);
  writeFileSync(join(root, 'facts.scj1'), facts, { mode: 0o600 });
  const manifest = canonicalJsonScj1(
    {
      schema: 'LIFECYCLE_OPERATION_ARTIFACT_MANIFEST_V1',
      operationId,
      kind: 'INSTALL',
      entries: [
        {
          path: 'facts.scj1',
          contentSchema: 'INSTALL_FACTS_V1',
          bytes: Buffer.byteLength(facts),
          sha256: digest(facts),
        },
      ],
    },
    Error,
  );
  const manifestPath = join(root, 'manifest.scj1');
  writeFileSync(manifestPath, manifest, { mode: 0o600 });
  if (process.platform === 'win32') {
    // Windows cleanup owners verify the protected owner-only DACL on every
    // artifact object; POSIX keeps its mode-bit discipline instead.
    secureNativeFiles.sealWindowsOwnerOnlyPath(join(root, 'facts.scj1'), false);
    secureNativeFiles.sealWindowsOwnerOnlyPath(manifestPath, false);
    secureNativeFiles.sealWindowsOwnerOnlyPath(root, true);
    secureNativeFiles.sealWindowsOwnerOnlyPath(operationsRoot, true);
  }
  return {
    root,
    rootIdentity: rootIdentityV1(root, Error, HOST_PLATFORM),
    manifestPath,
    manifestBytes: Buffer.byteLength(manifest),
    manifestSha256: digest(manifest),
  };
}

function fixture(phase: 'RESTART_VERIFYING' | 'FINALIZING') {
  const installationRoot = createInstallationFixtureRoot(join(tmpdir(), 'sapilume-activation-'), roots);
  const controlRoot = join(installationRoot, 'control');
  mkdirSync(controlRoot, { recursive: true, mode: 0o700 });
  const operationId = randomUUID();
  const attemptId = randomUUID();
  const artifact = createArtifact(controlRoot, operationId);
  const base = lifecyclePayloadFixture(installationRoot, 'ACTIVE', HOST);
  if (base.launcherControl.installationState.mode !== 'ACTIVE') throw new Error('fixture must be active');
  const pair = base.launcherControl.installationState.activePair;
  const uiRoot = join(pair.executableRoot, pair.uiRootRelative);
  mkdirSync(uiRoot, { recursive: true, mode: 0o700 });
  const definition = 'stable-test-definition';
  const service = new OwnedService(definition, installationRoot);
  const serviceDefinitionDigest = digest(definition);
  const activationReceipt =
    phase === 'FINALIZING'
      ? {
          schema: 'LIFECYCLE_ACTIVATION_RECEIPT_V1' as const,
          operationId,
          pairRef: { pairId: pair.pairId, pairSha256: pairDigest(pair) },
          activePairBindingId: pair.activePairBindingId,
          serviceDefinitionDigest,
          buildIdentity: pair.buildIdentity,
          schemaFamily: pair.schemaFamily,
          schemaVersion: pair.schemaVersion,
          restoreEpoch: pair.restoreEpoch,
          health: 'PASSED' as const,
          ui: 'PASSED' as const,
          observedAtMs: 9,
        }
      : null;
  const payload = InstallationLifecyclePayloadSchema.parse({
    ...base,
    launcherControl: {
      ...base.launcherControl,
      activePairRevision: 1,
      applicationBarrier: { mode: 'CLOSED', revision: 1, reason: 'install', sinceMs: 2 },
      launcherView:
        phase === 'RESTART_VERIFYING'
          ? {
              targetPair: pair,
              previousPair: null,
              activationPhase: 'RESTART_VERIFYING',
              operationId,
              baseActivePairRevision: 0,
              launchAttempt: { attemptId, pairId: pair.pairId, phase: 'TARGET', state: 'INTENT', startedAtMs: 3 },
            }
          : null,
      operationControl: { operationId, kindToken: 'INSTALL', status: 'RUNNING', updatedAtMs: 3 },
    },
    coordinatorPayload: {
      ...base.coordinatorPayload,
      serviceRef: {
        serviceKind: service.serviceKind,
        serviceId: service.serviceId,
        definitionPath: service.definitionPath,
        definitionDigest: serviceDefinitionDigest,
      },
      currentOperation: {
        operationId,
        kind: 'INSTALL',
        phasePayload: {
          schema: 'INSTALL_PHASE_V1',
          phase,
          installMode: 'FRESH',
          baseStoreRevision: 0,
          operationArtifact: artifact,
          sourceStateRef: null,
          targetPairRef: { pairId: pair.pairId, pairSha256: pairDigest(pair) },
          serviceDefinitionDigest,
          activationReceipt,
          plannedIdentities: {
            pairId: pair.pairId,
            executableGenerationId: pair.executableGenerationId,
            dataGenerationId: pair.dataGenerationId,
            activePairBindingId: pair.activePairBindingId,
          },
        },
      },
    },
  }) as InstallationLifecyclePayload;
  const baton = acquireInstallationLifecycleLock(controlRoot, 'CORE', nativeLockDurability);
  batons.push(baton);
  const storePath = join(controlRoot, 'installation-lifecycle.json');
  new InstallationLifecycleStore(storePath).create(payload, baton);
  const serviceDescriptor: CoreServiceDescriptor = {
    programArguments: [],
    environment: {},
    stdoutPath: '',
    stderrPath: '',
  };
  return {
    operationId,
    attemptId,
    artifact,
    baton,
    pair,
    service,
    serviceDescriptor,
    storePath,
    uiRoot,
    generationsRoot: join(installationRoot, 'generations'),
  };
}

describe('stable Core activation', () => {
  it('accepts a healthy v1 lifecycle store during ordinary pre-migration boot', async () => {
    const installationRoot = createInstallationFixtureRoot(join(tmpdir(), 'sapilume-v1-activation-'), roots);
    const controlRoot = join(installationRoot, 'control');
    mkdirSync(controlRoot, { recursive: true, mode: 0o700 });
    const current = lifecyclePayloadFixture(installationRoot, 'ACTIVE', HOST);
    if (current.launcherControl.installationState.mode !== 'ACTIVE') throw new Error('active fixture required');
    const legacy = InstallationLifecyclePayloadV1Schema.parse({
      ...current,
      storeVersion: 1,
      coordinatorPayload: {
        ...current.coordinatorPayload,
        schema: 'INSTALLATION_LIFECYCLE_COORDINATOR_V1',
      },
    });
    const payloadScj1 = canonicalJsonScj1(legacy, Error);
    const storePath = join(controlRoot, 'installation-lifecycle.json');
    writeFileSync(
      storePath,
      canonicalJsonScj1(
        {
          schema: 'INSTALLATION_LIFECYCLE_FILE_V1',
          schemaVersion: 1,
          payload: legacy,
          payloadSha256: digest(payloadScj1),
        },
        Error,
      ),
      { mode: 0o600 },
    );
    const uiRoot = join(installationRoot, 'ui');
    mkdirSync(uiRoot, { mode: 0o700 });
    const baton = acquireInstallationLifecycleLock(controlRoot, 'CORE', nativeLockDurability);
    batons.push(baton);
    const service = new OwnedService('unused-v1-definition', installationRoot);

    await expect(
      attestStableCoreActivation({
        storePath,
        generationsRoot: join(installationRoot, 'generations'),
        baton,
        pair: current.launcherControl.installationState.activePair,
        launchAttemptToken: null,
        uiRoot,
        nowMs: 10,
        service,
        serviceDescriptor: { programArguments: [], environment: {}, stdoutPath: '', stderrPath: '' },
      }),
    ).resolves.toBe(true);
  });

  it('attests the native service and commits only after artifact absence', async () => {
    const value = fixture('RESTART_VERIFYING');
    await expect(
      attestStableCoreActivation({
        ...value,
        launchAttemptToken: value.attemptId,
        nowMs: 10,
      }),
    ).resolves.toBe(true);
    const stored = new InstallationLifecycleStore(value.storePath).read()!;
    expect(stored.launcherControl.applicationBarrier.mode).toBe('OPEN');
    expect(stored.coordinatorPayload.currentOperation).toBeNull();
    expect(stored.coordinatorPayload.terminalReceipts.at(-1)?.summaryCode).toBe('INSTALL_COMPLETED');
  });

  it('leaves the exact operation untouched when native service ownership fails', async () => {
    const value = fixture('RESTART_VERIFYING');
    const foreign = new OwnedService('stable-test-definition', roots.at(-1)!, false);
    await expect(
      attestStableCoreActivation({
        ...value,
        service: foreign,
        launchAttemptToken: value.attemptId,
        nowMs: 10,
      }),
    ).rejects.toThrow('STABLE_CORE_BOOTSTRAP_INVALID: native service binding is not exact');
    expect(new InstallationLifecycleStore(value.storePath).read()?.launcherControl.storeRevision).toBe(0);
  });

  it('resumes the terminal CAS from a durable FINALIZING phase', () => {
    const value = fixture('FINALIZING');
    finalizeInstallActivation({
      storePath: value.storePath,
      baton: value.baton,
      operationId: value.operationId,
      nowMs: 11,
    });
    const stored = new InstallationLifecycleStore(value.storePath).read()!;
    expect(stored.launcherControl.applicationBarrier.mode).toBe('OPEN');
    expect(stored.coordinatorPayload.currentOperation).toBeNull();
  });
});
