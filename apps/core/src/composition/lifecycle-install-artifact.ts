import { join } from 'node:path';
import { readUtf8RegularFileNoFollow } from '@sapilume/agent-connector-bridge/safe-files';
import type { PreparedFreshInstall } from './development-fresh-install-materializer.js';
import type { InstallLayout } from './install-layout.js';
import { InstallationLifecyclePayloadSchema, type InstallationLifecyclePayload } from './installation-lifecycle-contract.js';
import { buildLifecycleActionPlan, credentialPresenceState, lifecycleStateBytes } from './lifecycle-action-plan.js';
import type { LifecycleExternalEffect } from './lifecycle-external-effects.js';
import { publishLifecycleOperationArtifact, type LifecycleOperationArtifactEntry } from './lifecycle-operation-artifact.js';
import { lifecycleArtifactEntryRef, scj1Bytes, sha256Bytes } from './lifecycle-artifact-entry.js';

type InstallArtifact = NonNullable<
  Extract<NonNullable<InstallationLifecyclePayload['coordinatorPayload']['currentOperation']>, { kind: 'INSTALL' }>['phasePayload']['operationArtifact']
>;

const invalid = (detail: string): Error => new Error(`LIFECYCLE_INSTALL_ARTIFACT_INVALID: ${detail}`);
const scj1 = (value: unknown): Buffer => scj1Bytes(value, invalid);

/** Constructs the single durable starting point for a fresh INSTALL. */
export function createInitialInstallationPayload(input: {
  readonly layout: InstallLayout;
  readonly controlCenterPort: number;
  readonly installationId: string;
  readonly operationId: string;
  readonly planned: Pick<PreparedFreshInstall, 'stableRuntime' | 'stableLauncher'>;
  readonly plannedIdentities: {
    readonly pairId: string;
    readonly executableGenerationId: string;
    readonly dataGenerationId: string;
    readonly activePairBindingId: string;
  };
  readonly definitionDigest: string;
  readonly nowMs: number;
}): InstallationLifecyclePayload {
  return InstallationLifecyclePayloadSchema.parse({
    schema: 'INSTALLATION_LIFECYCLE_STORE',
    storeVersion: 2,
    launcherControl: {
      schema: 'STABLE_LAUNCHER_STORE_PROJECTION_V1',
      storeRevision: 0,
      installationId: input.installationId,
      operationalHealth: 'HEALTHY',
      applicationBarrier: { mode: 'CLOSED', revision: 0, reason: 'FRESH_INSTALL_PREPARING', sinceMs: input.nowMs },
      activePairRevision: 0,
      controlCenterPort: input.controlCenterPort,
      stableRuntime: input.planned.stableRuntime,
      stableLauncher: input.planned.stableLauncher,
      installationState: { mode: 'LIFECYCLE_PREPARING', activePair: null, retainedDataGeneration: null },
      launcherView: null,
      operationControl: {
        operationId: input.operationId,
        kindToken: 'INSTALL',
        status: 'RUNNING',
        updatedAtMs: input.nowMs,
      },
    },
    coordinatorPayload: {
      schema: 'INSTALLATION_LIFECYCLE_COORDINATOR_V2',
      createdAtMs: input.nowMs,
      roots: {
        installationRoot: input.layout.installationRoot,
        controlRoot: input.layout.controlRoot,
        managedOutputRoot: input.layout.managedOutputRoot,
        generationsRoot: input.layout.generationsRoot,
        operationsRoot: join(input.layout.controlRoot, 'operations'),
      },
      serviceRef: null,
      credentialRefs: [],
      externalAssets: null,
      externalEffects: [],
      currentOperation: {
        operationId: input.operationId,
        kind: 'INSTALL',
        phasePayload: {
          schema: 'INSTALL_PHASE_V1',
          phase: 'PREPARING',
          installMode: 'FRESH',
          baseStoreRevision: 0,
          operationArtifact: null,
          sourceStateRef: null,
          targetPairRef: null,
          serviceDefinitionDigest: input.definitionDigest,
          activationReceipt: null,
          plannedIdentities: input.plannedIdentities,
        },
      },
      terminalReceipts: [],
    },
  });
}

/** Freezes the complete INSTALL denominator before the first native mutation. */
export function publishInstallOperationArtifact(input: {
  readonly layout: InstallLayout;
  readonly operationId: string;
  readonly installMode: 'FRESH' | 'RETAINED_REINSTALL' | 'FRESH_REINSTALL';
  readonly sourceStateRef: { readonly storeRevision: number; readonly stateSha256: string } | null;
  readonly sourceInstallationState: InstallationLifecyclePayload['launcherControl']['installationState'] | null;
  readonly prepared: PreparedFreshInstall;
  readonly definitionBytes: Uint8Array;
  readonly serviceId: string;
  readonly credentialRefs: readonly { service: string; account: string }[];
  readonly plannedEffects: readonly LifecycleExternalEffect[];
  readonly removeDataOnRollback: boolean;
}): InstallArtifact {
  const launcherBytes = Buffer.from(readUtf8RegularFileNoFollow(input.prepared.stableLauncher.path, 192 * 1024).content, 'utf8');
  if (sha256Bytes(launcherBytes) !== input.prepared.stableLauncher.digest) throw invalid('stable launcher bytes differ from the prepared descriptor');
  const cleanup = buildLifecycleActionPlan('cleanup-plan.scj1', [
    ...(input.sourceInstallationState === null
      ? []
      : [
          {
            ownerKind: 'IDENTITY' as const,
            actionKind: 'REPLACE' as const,
            objectRef: `${input.layout.lifecycleStorePath}#installationState`,
            before: lifecycleStateBytes(scj1(input.sourceInstallationState)),
            after: lifecycleStateBytes(
              scj1({
                mode: 'ACTIVE',
                activePair: input.prepared.pair,
                retainedDataGeneration: null,
              }),
            ),
          },
        ]),
    ...input.credentialRefs.map(({ service, account }) => ({
      ownerKind: 'CREDENTIAL' as const,
      actionKind: 'CREATE' as const,
      objectRef: `${service}\u0000${account}`,
      after: credentialPresenceState(service, account, 'PRESENT'),
    })),
    ...input.plannedEffects.map((effect) => ({
      ownerKind: 'EXTERNAL_EFFECT' as const,
      actionKind: 'REGISTER' as const,
      objectRef: effect.objectRef,
      after: lifecycleStateBytes(scj1(effect)),
    })),
    {
      ownerKind: 'SERVICE',
      actionKind: 'CREATE',
      objectRef: input.serviceId,
      after: lifecycleStateBytes(input.definitionBytes),
    },
    {
      ownerKind: 'EXTERNAL_ASSET',
      actionKind: 'CREATE',
      objectRef: input.prepared.externalAssets.root,
      after: lifecycleStateBytes(scj1(input.prepared.externalAssets)),
    },
    {
      ownerKind: 'EXECUTABLE',
      actionKind: 'CREATE',
      objectRef: input.prepared.pair.executableRoot,
      after: lifecycleStateBytes(input.prepared.executableInventoryBytes),
    },
    ...(input.installMode === 'FRESH'
      ? [
          {
            ownerKind: 'EXECUTABLE',
            actionKind: 'CREATE',
            objectRef: input.prepared.stableRuntime.root,
            after: lifecycleStateBytes(input.prepared.runtimeInventoryBytes),
          } as const,
          {
            ownerKind: 'EXECUTABLE',
            actionKind: 'CREATE',
            objectRef: input.prepared.stableLauncher.path,
            after: lifecycleStateBytes(launcherBytes),
          } as const,
        ]
      : []),
    ...(input.removeDataOnRollback
      ? [
          {
            ownerKind: 'DATA' as const,
            actionKind: 'CREATE' as const,
            objectRef: input.prepared.pair.dataDir,
            after: lifecycleStateBytes(
              scj1({
                dataDir: input.prepared.pair.dataDir,
                dataDirIdentity: input.prepared.pair.dataDirIdentity,
                activePairBindingId: input.prepared.pair.activePairBindingId,
              }),
            ),
          },
        ]
      : []),
  ]);
  const serviceOrdinal = (input.sourceInstallationState === null ? 0 : 1) + input.credentialRefs.length + input.plannedEffects.length;
  const serviceDefinition = cleanup.states.find(({ path }) => path === `action-states/${String(serviceOrdinal).padStart(3, '0')}/after.bin`);
  if (serviceDefinition === undefined) throw invalid('service definition state is absent');
  const facts: LifecycleOperationArtifactEntry = Object.freeze({
    path: 'facts.scj1',
    contentSchema: 'INSTALL_FACTS_V1',
    content: scj1({
      schema: 'INSTALL_FACTS_V1',
      operationId: input.operationId,
      installMode: input.installMode,
      targetPair: input.prepared.pair,
      serviceDefinitionRef: lifecycleArtifactEntryRef(serviceDefinition),
      createdCredentialRefs: input.credentialRefs,
      cleanupPlanRef: lifecycleArtifactEntryRef(cleanup.plan),
    }),
  });
  return publishLifecycleOperationArtifact({
    operationId: input.operationId,
    kind: 'INSTALL',
    operationsRoot: join(input.layout.controlRoot, 'operations'),
    entries: [facts, cleanup.plan, ...cleanup.states],
    platform: input.prepared.pair.platform,
  });
}
