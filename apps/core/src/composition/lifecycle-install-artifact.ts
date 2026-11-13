import { join } from 'node:path';
import { readUtf8RegularFileNoFollow } from '@sapilume/agent-connector-bridge/safe-files';
import { parseCanonicalJsonScj1 } from '../support/canonical-json.js';
import type { PreparedFreshInstall } from './installation-artifact-materializer.js';
import { installContainerPath, installLogPath, type InstallLayout } from './install-layout.js';
import { type InstallationLifecyclePayload, InstallationLifecyclePayloadSchema } from './installation-lifecycle-contract.js';
import {
  INSTALL_CONTAINER_KEYS,
  INSTALL_LOG_STREAMS,
  InstallContainerStateSchema,
  InstallInitialLogStateSchema,
  InstallOwnedPreparationSchema,
  type InstallContainerState,
  type InstallInitialLogState,
  type InstallMaterializationParents,
  type InstallOwnedPreparation,
} from './installation-owned-preparation-contract.js';
import { ExternalEffectSchema } from './installation-lifecycle-schema-foundation.js';
import { buildLifecycleActionPlan, credentialPresenceState, lifecycleStateBytes } from './lifecycle-action-plan.js';
import { lifecycleArtifactEntryRef, scj1Bytes, sha256Bytes } from './lifecycle-artifact-entry.js';
import type { LifecycleExternalEffect, LifecycleExternalEffectApplyEntry } from './lifecycle-external-effects.js';
import { type LifecycleOperationArtifactEntry, publishLifecycleOperationArtifact, type ReadLifecycleAction } from './lifecycle-operation-artifact.js';

type InstallArtifact = NonNullable<
  Extract<NonNullable<InstallationLifecyclePayload['coordinatorPayload']['currentOperation']>, { kind: 'INSTALL' }>['phasePayload']['operationArtifact']
>;

const invalid = (detail: string): Error => new Error(`LIFECYCLE_INSTALL_ARTIFACT_INVALID: ${detail}`);
const scj1 = (value: unknown): Buffer => scj1Bytes(value, invalid);

export function decodeInstallExternalEffectApplyPlan(actions: readonly ReadLifecycleAction[]): readonly LifecycleExternalEffectApplyEntry[] {
  return Object.freeze(
    actions
      .filter(({ ownerKind }) => ownerKind === 'EXTERNAL_EFFECT')
      .map((action) => {
        if (action.after === null || (action.actionKind !== 'REGISTER' && action.actionKind !== 'REPLACE')) {
          throw invalid('external effect action is invalid');
        }
        if (process.platform === 'win32' && action.actionKind === 'REGISTER') {
          throw invalid('legacy external effect registration has no persisted absence evidence');
        }
        if (
          process.platform !== 'win32' &&
          action.actionKind === 'REPLACE' &&
          (action.before === null || !Buffer.from(action.before).equals(Buffer.from(action.after)))
        )
          throw invalid('preserved external effect states differ');
        const parsed = parseCanonicalJsonScj1(Buffer.from(action.after).toString('utf8'), invalid);
        const effect = process.platform === 'win32' ? ExternalEffectSchema.parse(parsed) : (parsed as LifecycleExternalEffect);
        if (effect.objectRef !== action.objectRef) throw invalid('external effect state object ref differs from its action');
        if (action.actionKind === 'REPLACE') {
          if (action.before === null) throw invalid('external effect prestate is absent');
          if (!Buffer.from(action.before).equals(Buffer.from(action.after))) {
            const before = parseCanonicalJsonScj1(Buffer.from(action.before).toString('utf8'), invalid);
            if (process.platform !== 'win32' || before === null || typeof before !== 'object' || Array.isArray(before))
              throw invalid('external effect prestate is invalid');
            const state = before as Record<string, unknown>;
            if (Object.keys(state).sort().join(',') === 'effect,schema' && state['schema'] === 'EXTERNAL_EFFECT_ABSENT_PRESTATE_V1') {
              if (!scj1(state['effect']).equals(scj1(effect))) throw invalid('external effect absence prestate differs from its definition');
              return Object.freeze({ effect, disposition: 'REGISTER' as const });
            }
            if (
              Object.keys(state).sort().join(',') !== 'effect,nativeState,schema' ||
              state['schema'] !== 'EXTERNAL_EFFECT_NATIVE_PRESTATE_V1' ||
              typeof state['nativeState'] !== 'string' ||
              state['nativeState'].length === 0 ||
              Buffer.byteLength(state['nativeState']) > 256 * 1024 ||
              !scj1(state['effect']).equals(scj1(effect))
            )
              throw invalid('external effect prestate differs from its definition');
            return Object.freeze({ effect, disposition: 'REPLACE' as const, beforeState: state['nativeState'] });
          }
        }
        return Object.freeze({ effect, disposition: action.actionKind === 'REGISTER' ? 'REGISTER' : 'PRESERVE' });
      }),
  );
}

/** Reads only the fixed INSTALL CREATE rights; old action plans remain unowned. */
export function decodeInstallOwnedActions(actions: readonly ReadLifecycleAction[], layout: InstallLayout, platform: 'darwin' | 'win32') {
  const containers: InstallContainerState[] = [];
  const initialLogs: InstallInitialLogState[] = [];
  for (const action of actions) {
    if (action.ownerKind !== 'INSTALL_CONTAINER' && action.ownerKind !== 'INSTALL_LOG') continue;
    if (action.actionKind !== 'CREATE' || action.before !== null || action.after === null) throw invalid('INSTALL ownership action is not CREATE');
    const state = parseCanonicalJsonScj1(Buffer.from(action.after).toString('utf8'), invalid);
    if (action.ownerKind === 'INSTALL_CONTAINER') {
      const container = InstallContainerStateSchema.parse(state);
      if (
        container.identity.platform !== platform ||
        (container.key === 'LOGS_PARENT' && platform !== 'darwin') ||
        action.objectRef !== installContainerPath(layout, container.key) ||
        containers.some(({ key }) => key === container.key)
      ) {
        throw invalid('INSTALL container ownership differs from its fixed path');
      }
      containers.push(container);
    } else {
      const log = InstallInitialLogStateSchema.parse(state);
      if (platform !== 'darwin' || action.objectRef !== installLogPath(layout, log.stream) || initialLogs.some(({ stream }) => stream === log.stream)) {
        throw invalid('INSTALL log ownership differs from its fixed path');
      }
      initialLogs.push(log);
    }
  }
  containers.sort((a, b) => INSTALL_CONTAINER_KEYS.indexOf(a.key) - INSTALL_CONTAINER_KEYS.indexOf(b.key));
  initialLogs.sort((a, b) => INSTALL_LOG_STREAMS.indexOf(a.stream) - INSTALL_LOG_STREAMS.indexOf(b.stream));
  InstallOwnedPreparationSchema.parse({
    schema: 'INSTALL_OWNED_PREPARATION_V1',
    containers: containers.map(({ key, parentIdentity, identity }) => ({ key, parentIdentity, createdIdentity: identity })),
    initialLogs: initialLogs.map(({ stream, logsRootIdentity, fileIdentity }) => ({ stream, logsRootIdentity, createdIdentity: fileIdentity })),
  });
  return Object.freeze({ containers: Object.freeze(containers), initialLogs: Object.freeze(initialLogs) });
}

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
  readonly effectApplyPlan: readonly LifecycleExternalEffectApplyEntry[];
  readonly removeDataOnRollback: boolean;
  readonly ownedPreparation: InstallOwnedPreparation | undefined;
  readonly preparedParents: InstallMaterializationParents;
}): InstallArtifact {
  const ownership = InstallOwnedPreparationSchema.parse(input.ownedPreparation ?? { schema: 'INSTALL_OWNED_PREPARATION_V1', containers: [], initialLogs: [] });
  if (
    ownership.containers.some(({ createdIdentity }) => createdIdentity === null) ||
    ownership.initialLogs.some(({ createdIdentity }) => createdIdentity === null)
  ) {
    throw invalid('INSTALL preparation ownership is incomplete');
  }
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
    ...input.effectApplyPlan.map((entry) => ({
      ownerKind: 'EXTERNAL_EFFECT' as const,
      actionKind: entry.disposition === 'REGISTER' && process.platform !== 'win32' ? ('REGISTER' as const) : ('REPLACE' as const),
      objectRef: entry.effect.objectRef,
      ...(entry.disposition === 'REGISTER' && process.platform !== 'win32'
        ? {}
        : {
            before: lifecycleStateBytes(
              scj1(
                entry.disposition === 'REGISTER'
                  ? {
                      schema: 'EXTERNAL_EFFECT_ABSENT_PRESTATE_V1',
                      effect: entry.effect,
                    }
                  : entry.disposition === 'PRESERVE'
                    ? entry.effect
                    : {
                        schema: 'EXTERNAL_EFFECT_NATIVE_PRESTATE_V1',
                        effect: entry.effect,
                        nativeState: entry.beforeState,
                      },
              ),
            ),
          }),
      after: lifecycleStateBytes(scj1(entry.effect)),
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
    ...ownership.containers.map(({ key, parentIdentity, createdIdentity }) => ({
      ownerKind: 'INSTALL_CONTAINER' as const,
      actionKind: 'CREATE' as const,
      objectRef: installContainerPath(input.layout, key),
      after: lifecycleStateBytes(scj1(InstallContainerStateSchema.parse({ schema: 'INSTALL_CONTAINER_V1', key, parentIdentity, identity: createdIdentity }))),
    })),
    ...ownership.initialLogs.map(({ stream, logsRootIdentity, createdIdentity }) => ({
      ownerKind: 'INSTALL_LOG' as const,
      actionKind: 'CREATE' as const,
      objectRef: installLogPath(input.layout, stream),
      after: lifecycleStateBytes(
        scj1(InstallInitialLogStateSchema.parse({ schema: 'INSTALL_INITIAL_LOG_V1', stream, logsRootIdentity, fileIdentity: createdIdentity })),
      ),
    })),
  ]);
  const serviceOrdinal = (input.sourceInstallationState === null ? 0 : 1) + input.credentialRefs.length + input.effectApplyPlan.length;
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
    expectedParent: input.preparedParents.operations,
    entries: [facts, cleanup.plan, ...cleanup.states],
    platform: input.prepared.pair.platform,
  });
}
