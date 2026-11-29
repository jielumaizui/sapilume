import { randomBytes, randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { join } from 'node:path';
import type { CoreServiceController } from '@sapilume/agent-connector-bridge/core-service';
import { installationBootstrapCredentialAccountV2 } from '@sapilume/contracts/credential-account';
import { SqliteInstallationRepository } from '../adapters/sqlite/installation-repository.js';
import type { InstallationCredentialStore } from '../platform/platform-adapter.js';
import { canonicalJsonScj1, parseCanonicalJsonScj1 } from '../support/canonical-json.js';
import { cleanupAndRethrow } from '../support/resource-cleanup.js';
import { CONNECTOR_BOOTSTRAP_SERVICE, CONTROL_CENTER_BOOTSTRAP_SERVICE } from './control-center-credential.js';
import { openDatabase } from './database-platform-policy.js';
import { attestExternalAssets } from './external-asset-inventory.js';
import {
  applyExternalAssetRefresh,
  type ExternalAssetRefresh,
  externalAssetsMatchSource,
  finalizeExternalAssetRefresh,
  prepareExternalAssetRefresh,
} from './external-asset-refresh.js';
import type { InstallLayout } from './install-layout.js';
import { stableCoreServiceDescriptor } from './install-layout.js';
import type { ActivePair, CurrentInstallationLifecyclePayload } from './installation-lifecycle-contract.js';
import { acquireInstallationLifecycleLock } from './installation-lifecycle-lock.js';
import { InstallationLifecycleStore } from './installation-lifecycle-store.js';
import { attestInstalledArtifacts } from './installed-artifact-attestation.js';
import { sha256Bytes } from './lifecycle-artifact-entry.js';
import type {
  LifecycleExternalEffect,
  LifecycleExternalEffectContext,
  LifecycleExternalEffectRefresh,
  LifecycleExternalEffectRegistry,
} from './lifecycle-external-effects.js';
import { readLifecycleActionPlan, readLifecycleOperationFacts, removeLifecycleOperationArtifact } from './lifecycle-operation-artifact.js';
import {
  discoverRepairOperationArtifact,
  publishRepairOperationArtifact,
  type RepairArtifactPlan,
  readRepairOperationArtifact,
} from './lifecycle-repair-artifact.js';
import { appendLifecycleTerminalReceipt, type LifecycleTerminalReceipt } from './lifecycle-terminal-receipts.js';
import { nativeLockDurability } from './native-lock-durability.js';
import { rootIdentityV1 } from './root-identity-v1.js';

type RepairOperation = Extract<NonNullable<CurrentInstallationLifecyclePayload['coordinatorPayload']['currentOperation']>, { kind: 'REPAIR' }>;
type RepairScope = RepairOperation['phasePayload']['repairScope'][number];

const invalid = (detail: string): Error => new Error(`INSTALLATION_LIFECYCLE_REPAIR_INVALID: ${detail}`);
const stateDigest = (value: unknown): string => sha256Bytes(Buffer.from(canonicalJsonScj1(value, invalid), 'utf8'));

function same(left: unknown, right: unknown): boolean {
  return canonicalJsonScj1(left, invalid) === canonicalJsonScj1(right, invalid);
}

/** Internal REPAIR engine; the public lifecycle coordinator remains the only command owner. */
export class InstallationLifecycleRepairEngine {
  private readonly store: InstallationLifecycleStore;

  constructor(
    private readonly layout: InstallLayout,
    private readonly dependencies: {
      readonly launcher: CoreServiceController;
      readonly credentials: InstallationCredentialStore;
      readonly externalEffects: LifecycleExternalEffectRegistry;
      readonly verifyHealthy: () => Promise<void>;
      readonly stopTimeoutMs?: number | undefined;
      readonly pollIntervalMs?: number | undefined;
      readonly executingEntrypoint?: string | undefined;
    },
  ) {
    this.store = new InstallationLifecycleStore(layout.lifecycleStorePath);
  }

  async execute(): Promise<void> {
    const descriptor = stableCoreServiceDescriptor(this.layout);
    const expectedDefinition = this.dependencies.launcher.renderDefinition(descriptor);
    const installedBefore = this.dependencies.launcher.readInstalledDefinition();
    if (installedBefore !== null && installedBefore !== expectedDefinition) throw invalid('foreign Core service definition blocks repair');
    if (installedBefore !== null) {
      await this.assertRepairMayStopService(expectedDefinition);
      await this.dependencies.launcher.unload(descriptor);
      const deadline = Date.now() + (this.dependencies.stopTimeoutMs ?? 30_000);
      while ((await this.dependencies.launcher.loadedPid()) !== null) {
        if (Date.now() >= deadline) throw invalid('Core service did not stop');
        await new Promise((resolve) => setTimeout(resolve, this.dependencies.pollIntervalMs ?? 50));
      }
    }

    let baton = acquireInstallationLifecycleLock(this.layout.controlRoot, 'INSTALLER', nativeLockDurability);
    let operationId: string;
    let resumeFinalizing = false;
    try {
      let current = this.store.read();
      if (current === null) throw invalid('repair requires an installation lifecycle store');
      const existing = current.coordinatorPayload.currentOperation;
      if (existing === null) current = this.beginRepair(current, baton);
      else if (existing.kind !== 'REPAIR' || current.launcherControl.operationControl?.operationId !== existing.operationId) {
        throw invalid('another lifecycle operation blocks repair');
      }
      operationId = current.coordinatorPayload.currentOperation!.operationId;
      current = await this.prepareApplying(current, baton, expectedDefinition, installedBefore !== null);
      const operation = current.coordinatorPayload.currentOperation;
      if (operation?.kind === 'REPAIR' && operation.phasePayload.phase === 'FINALIZING') {
        this.finalize(current, baton);
        resumeFinalizing = true;
      } else {
        const plan = this.readPlan(current, expectedDefinition);
        if (operation?.phasePayload.phase === 'APPLYING') {
          await this.applyPlan(current, plan);
          if (plan.assetRefresh != null || (plan.effectReplacements?.length ?? 0) > 0) {
            await this.verifyPlan(current, plan, expectedDefinition, false);
            current = this.advance(current, baton, 'VERIFYING', plan);
          }
        }
      }
    } catch (error) {
      cleanupAndRethrow(error, 'lifecycle operation and lock release failed', [() => baton.release()]);
    } finally {
      baton.release();
    }

    if (!resumeFinalizing) {
      await this.dependencies.launcher.install(descriptor);
      baton = acquireInstallationLifecycleLock(this.layout.controlRoot, 'INSTALLER', nativeLockDurability);
      try {
        let current = this.store.read();
        if (current === null) throw invalid('repair store disappeared');
        const operation = current.coordinatorPayload.currentOperation;
        if (operation?.kind !== 'REPAIR' || operation.operationId !== operationId!) throw invalid('repair operation changed');
        if (operation.phasePayload.phase !== 'FINALIZING') {
          const plan = this.readPlan(current, expectedDefinition);
          await this.verifyPlan(current, plan, expectedDefinition);
          if (operation.phasePayload.phase === 'APPLYING') current = this.advance(current, baton, 'VERIFYING', plan);
          if (
            current.coordinatorPayload.currentOperation?.kind === 'REPAIR' &&
            current.coordinatorPayload.currentOperation.phasePayload.phase === 'VERIFYING'
          ) {
            if (plan.assetRefresh != null) finalizeExternalAssetRefresh(this.layout, plan.operationId, plan.assetRefresh);
            current = this.advance(current, baton, 'FINALIZING');
          }
        }
        this.finalize(current, baton);
      } catch (error) {
        cleanupAndRethrow(error, 'lifecycle operation and lock release failed', [() => baton.release()]);
      } finally {
        baton.release();
      }
    }
    await this.dependencies.launcher.kickstart();
    await this.dependencies.verifyHealthy();
  }

  private normalActivePair(current: CurrentInstallationLifecyclePayload): ActivePair {
    if (
      current.launcherControl.installationState.mode !== 'ACTIVE' ||
      current.launcherControl.launcherView !== null ||
      current.launcherControl.operationControl !== null ||
      current.launcherControl.applicationBarrier.mode !== 'OPEN'
    ) {
      throw invalid('repair requires one normal active installation');
    }
    return current.launcherControl.installationState.activePair;
  }

  private isActiveEntrypoint(pair: ActivePair): boolean {
    const entrypoint = this.dependencies.executingEntrypoint ?? process.argv[1];
    return entrypoint !== undefined && realpathSync(entrypoint) === realpathSync(join(pair.executableRoot, pair.entrypointRelative));
  }

  private async assertRepairMayStopService(expectedDefinition: string): Promise<void> {
    const current = this.store.read();
    if (current === null) throw invalid('repair requires an installation lifecycle store');
    const { installationState, operationControl, storeRevision } = current.launcherControl;
    const operation = current.coordinatorPayload.currentOperation;
    if (operation === null) this.normalActivePair(current);
    else if (operation.kind !== 'REPAIR' || operationControl?.operationId !== operation.operationId) throw invalid('another lifecycle operation blocks repair');
    if (installationState.mode !== 'ACTIVE') throw invalid('repair requires an active installation');

    const phase = operation?.phasePayload.phase;
    if (phase !== 'FINALIZING' && !this.isActiveEntrypoint(installationState.activePair)) {
      if (phase === 'APPLYING' || phase === 'VERIFYING') this.readPlan(current, expectedDefinition);
      else await this.planNativeDefinitions(current, installationState.activePair);
    }
    if (this.store.read()?.launcherControl.storeRevision !== storeRevision) throw invalid('installation changed before stopping Core for repair');
  }

  private beginRepair(
    current: CurrentInstallationLifecyclePayload,
    baton: ReturnType<typeof acquireInstallationLifecycleLock>,
  ): CurrentInstallationLifecyclePayload {
    const pair = this.normalActivePair(current);
    attestInstalledArtifacts(this.layout, current);
    if (current.coordinatorPayload.externalAssets === null) throw invalid('active installation external assets are absent');
    attestExternalAssets(current.coordinatorPayload.externalAssets, this.layout);
    const observedPair = {
      ...pair,
      executableRootIdentity: rootIdentityV1(pair.executableRoot, invalid, pair.platform),
      dataDirIdentity: rootIdentityV1(pair.dataDir, invalid, pair.platform),
    };
    const observedExternalAssets = {
      ...current.coordinatorPayload.externalAssets,
      rootIdentity: rootIdentityV1(current.coordinatorPayload.externalAssets.root, invalid, pair.platform),
    };
    const database = openDatabase(join(pair.dataDir, 'sapilume.db'), 5_000);
    try {
      new SqliteInstallationRepository(database).assertActivePairBinding({
        installationId: current.launcherControl.installationId,
        controlCenterPort: current.launcherControl.controlCenterPort,
        dataGenerationId: pair.dataGenerationId,
        activePairBindingId: pair.activePairBindingId,
      });
    } finally {
      database.close();
    }
    const operationId = randomUUID();
    const pairRef = { pairId: observedPair.pairId, pairSha256: stateDigest(observedPair) };
    return this.store.compareAndSwap(current.launcherControl.storeRevision, baton, (value) => ({
      ...value,
      launcherControl: {
        ...value.launcherControl,
        storeRevision: value.launcherControl.storeRevision + 1,
        installationState: { ...value.launcherControl.installationState, activePair: observedPair },
        applicationBarrier: {
          mode: 'CLOSED',
          revision: value.launcherControl.applicationBarrier.revision + 1,
          reason: 'REPAIR',
          sinceMs: Date.now(),
        },
        operationControl: { operationId, kindToken: 'REPAIR', status: 'RUNNING', updatedAtMs: Date.now() },
      },
      coordinatorPayload: {
        ...value.coordinatorPayload,
        externalAssets: observedExternalAssets,
        currentOperation: {
          operationId,
          kind: 'REPAIR',
          phasePayload: {
            schema: 'REPAIR_PHASE_V1',
            phase: 'PREPARING',
            baseStoreRevision: current.launcherControl.storeRevision,
            operationArtifact: null,
            repairScope: ['SERVICE'],
            expectedPairRef: pairRef,
          },
        },
      },
    }));
  }

  private async prepareApplying(
    current: CurrentInstallationLifecyclePayload,
    baton: ReturnType<typeof acquireInstallationLifecycleLock>,
    expectedDefinition: string,
    serviceWasPresent: boolean,
  ): Promise<CurrentInstallationLifecyclePayload> {
    let operation = current.coordinatorPayload.currentOperation;
    if (operation?.kind !== 'REPAIR') throw invalid('repair operation is absent');
    if (operation.phasePayload.phase === 'FINALIZING' || operation.phasePayload.phase === 'VERIFYING' || operation.phasePayload.phase === 'APPLYING')
      return current;
    const plan = await this.diagnose(current, expectedDefinition, serviceWasPresent);
    if (operation.phasePayload.phase === 'PREPARING') {
      current = this.store.compareAndSwap(current.launcherControl.storeRevision, baton, (value) => {
        const live = value.coordinatorPayload.currentOperation;
        if (live?.kind !== 'REPAIR' || live.operationId !== plan.operationId || live.phasePayload.phase !== 'PREPARING')
          throw invalid('repair changed during diagnosis');
        return {
          ...value,
          launcherControl: { ...value.launcherControl, storeRevision: value.launcherControl.storeRevision + 1 },
          coordinatorPayload: {
            ...value.coordinatorPayload,
            currentOperation: {
              ...live,
              phasePayload: { ...live.phasePayload, phase: 'DIAGNOSED', repairScope: [...plan.repairScope] },
            },
          },
        };
      });
      operation = current.coordinatorPayload.currentOperation;
    }
    if (operation?.kind !== 'REPAIR' || operation.phasePayload.phase !== 'DIAGNOSED') throw invalid('repair cannot publish its artifact from this phase');
    const operationsRoot = current.coordinatorPayload.roots.operationsRoot;
    const artifact =
      discoverRepairOperationArtifact({
        operationsRoot,
        platform: plan.expectedPair.platform,
        operationId: plan.operationId,
      }) ?? publishRepairOperationArtifact({ operationsRoot, platform: plan.expectedPair.platform, plan });
    readRepairOperationArtifact({ descriptor: artifact, operationsRoot, plan });
    return this.store.compareAndSwap(current.launcherControl.storeRevision, baton, (value) => {
      const live = value.coordinatorPayload.currentOperation;
      if (
        live?.kind !== 'REPAIR' ||
        live.operationId !== plan.operationId ||
        live.phasePayload.phase !== 'DIAGNOSED' ||
        live.phasePayload.operationArtifact !== null
      )
        throw invalid('repair changed before artifact binding');
      return {
        ...value,
        launcherControl: { ...value.launcherControl, storeRevision: value.launcherControl.storeRevision + 1 },
        coordinatorPayload: {
          ...value.coordinatorPayload,
          currentOperation: {
            ...live,
            phasePayload: { ...live.phasePayload, phase: 'APPLYING', operationArtifact: artifact },
          },
        },
      };
    });
  }

  private async planNativeDefinitions(current: CurrentInstallationLifecyclePayload, pair: ActivePair) {
    if (current.coordinatorPayload.externalAssets === null) throw invalid('external asset receipt is absent');
    const context = {
      installationId: current.launcherControl.installationId,
      nativeAssetsSourceRoot: join(pair.executableRoot, 'agent-assets'),
    } satisfies LifecycleExternalEffectContext;
    const planned = await this.dependencies.externalEffects.plan(context);
    // A different checkout may repair missing current objects, but must not supply new native definitions.
    if (
      !this.isActiveEntrypoint(pair) &&
      (!same(planned, current.coordinatorPayload.externalEffects) ||
        !externalAssetsMatchSource(current.coordinatorPayload.externalAssets, this.layout, context.nativeAssetsSourceRoot))
    )
      throw invalid('native definition refresh requires the active executable');
    return { context, planned, externalAssets: current.coordinatorPayload.externalAssets };
  }

  private async diagnose(current: CurrentInstallationLifecyclePayload, expectedDefinition: string, serviceWasPresent: boolean): Promise<RepairArtifactPlan> {
    const operation = current.coordinatorPayload.currentOperation;
    if (operation?.kind !== 'REPAIR' || current.launcherControl.installationState.mode !== 'ACTIVE') throw invalid('repair diagnosis context is invalid');
    const pair = current.launcherControl.installationState.activePair;
    attestInstalledArtifacts(this.layout, current);
    const { context, planned, externalAssets } = await this.planNativeDefinitions(current, pair);
    const { replacements } = await this.dependencies.externalEffects.prepareRefresh(current.coordinatorPayload.externalEffects, context);
    const assetRefresh = await prepareExternalAssetRefresh({
      layout: this.layout,
      operationId: operation.operationId,
      before: externalAssets,
      sourceRoot: context.nativeAssetsSourceRoot,
      platform: pair.platform,
    });
    const unchanged = planned.filter((effect) => !replacements.some(({ after }) => after.kind === effect.kind));
    const effectsComplete = replacements.length === 0 && (await this.dependencies.externalEffects.querySubset(unchanged, context));
    const missing: Array<{ service: string; account: string }> = [];
    const accessDrifted: Array<{ service: string; account: string }> = [];
    const bootstrapAccount = installationBootstrapCredentialAccountV2(current.launcherControl.installationId);
    for (const ref of current.coordinatorPayload.credentialRefs) {
      const observation = await this.dependencies.credentials.inspect(ref.service, ref.account);
      if (observation.presence === 'ABSENT') {
        const bootstrap = ref.account === bootstrapAccount && (ref.service === CONTROL_CENTER_BOOTSTRAP_SERVICE || ref.service === CONNECTOR_BOOTSTRAP_SERVICE);
        if (!bootstrap) throw invalid(`credential ${ref.service} cannot be reconstructed by repair`);
        missing.push(ref);
      } else if (observation.accessPolicy === 'DRIFTED') {
        accessDrifted.push(ref);
      }
    }
    const repairScope: RepairScope[] = ['SERVICE'];
    if (!effectsComplete || assetRefresh !== null) repairScope.push('EXTERNAL_EFFECTS');
    if (missing.length > 0 || accessDrifted.length > 0) repairScope.push('CREDENTIAL_REFS');
    const stateRef = {
      storeRevision: operation.phasePayload.baseStoreRevision,
      stateSha256: stateDigest(current.launcherControl.installationState),
    };
    return {
      operationId: operation.operationId,
      repairScope,
      expectedPair: pair,
      beforeStateRef: stateRef,
      expectedStateRef: stateRef,
      serviceId: this.dependencies.launcher.serviceId,
      serviceDefinition: Buffer.from(expectedDefinition, 'utf8'),
      serviceWasPresent,
      externalEffects: effectsComplete && assetRefresh === null ? [] : planned,
      effectReplacements: replacements,
      assetRefresh,
      credentialRefsToCreate: missing,
      credentialRefsToRepair: accessDrifted,
    };
  }

  private readPlan(current: CurrentInstallationLifecyclePayload, expectedDefinition: string): RepairArtifactPlan {
    const operation = current.coordinatorPayload.currentOperation;
    if (operation?.kind !== 'REPAIR' || operation.phasePayload.operationArtifact === null || current.launcherControl.installationState.mode !== 'ACTIVE')
      throw invalid('repair artifact is unavailable');
    const operationsRoot = current.coordinatorPayload.roots.operationsRoot;
    const facts = readLifecycleOperationFacts({
      descriptor: operation.phasePayload.operationArtifact,
      operationId: operation.operationId,
      kind: 'REPAIR',
      operationsRoot,
    });
    const actions = readLifecycleActionPlan({
      descriptor: operation.phasePayload.operationArtifact,
      operationId: operation.operationId,
      kind: 'REPAIR',
      operationsRoot,
      planRef: facts['actionPlanRef'],
    });
    const service = actions.filter(({ ownerKind }) => ownerKind === 'SERVICE');
    if (
      service.length !== 1 ||
      service[0]!.objectRef !== this.dependencies.launcher.serviceId ||
      service[0]!.after === null ||
      !Buffer.from(service[0]!.after).equals(Buffer.from(expectedDefinition, 'utf8')) ||
      !['CREATE', 'REPLACE'].includes(service[0]!.actionKind)
    )
      throw invalid('repair service action differs');
    const credentialActions = actions.filter(({ ownerKind }) => ownerKind === 'CREDENTIAL');
    const parsedCredentialActions = credentialActions.map(({ actionKind, objectRef }) => {
      const [serviceName, account, ...extra] = objectRef.split('\u0000');
      if (
        serviceName === undefined ||
        account === undefined ||
        extra.length > 0 ||
        !['CREATE', 'REPLACE'].includes(actionKind) ||
        !current.coordinatorPayload.credentialRefs.some((ref) => ref.service === serviceName && ref.account === account)
      ) {
        throw invalid('repair credential action differs from the store');
      }
      return { actionKind, service: serviceName, account };
    });
    const credentialKeys = parsedCredentialActions.map(({ service: serviceName, account }) => `${serviceName}\u0000${account}`);
    if (new Set(credentialKeys).size !== credentialKeys.length) throw invalid('repair credential action is duplicated');
    const credentialRefsToCreate = parsedCredentialActions
      .filter(({ actionKind }) => actionKind === 'CREATE')
      .map(({ service: serviceName, account }) => ({ service: serviceName, account }));
    const credentialRefsToRepair = parsedCredentialActions
      .filter(({ actionKind }) => actionKind === 'REPLACE')
      .map(({ service: serviceName, account }) => ({ service: serviceName, account }));
    const effectActions = actions.filter(({ ownerKind }) => ownerKind === 'EXTERNAL_EFFECT');
    const externalEffects = effectActions.map((action) => {
      if (action.after === null || !['REGISTER', 'REPLACE'].includes(action.actionKind)) throw invalid('native effect action is invalid');
      const effect = parseCanonicalJsonScj1(action.after, invalid) as LifecycleExternalEffect;
      if (effect.objectRef !== action.objectRef) throw invalid('native effect action identity differs');
      return effect;
    });
    const effectReplacements: LifecycleExternalEffectRefresh[] = effectActions.flatMap((action, index) => {
      if (action.actionKind !== 'REPLACE') return [];
      if (action.before === null) throw invalid('native effect refresh prestate is absent');
      const before = parseCanonicalJsonScj1(action.before, invalid, { maximumBytes: 8 * 1024 * 1024 }) as { effect: LifecycleExternalEffect; state: string };
      const after = externalEffects[index]!;
      const stored = current.coordinatorPayload.externalEffects.find(({ kind }) => kind === after.kind);
      if (
        before.effect.kind !== after.kind ||
        before.effect.objectRef !== after.objectRef ||
        typeof before.state !== 'string' ||
        stored === undefined ||
        (!same(stored, before.effect) && !same(stored, after))
      )
        throw invalid('native effect refresh differs from the store');
      return [{ before: before.effect, after, beforeState: before.state }];
    });
    const assetActions = actions.filter(({ ownerKind }) => ownerKind === 'EXTERNAL_ASSET');
    if (assetActions.length > 1) throw invalid('asset refresh action is duplicated');
    let assetRefresh: ExternalAssetRefresh | null = null;
    if (assetActions.length === 1) {
      const action = assetActions[0]!;
      if (action.actionKind !== 'REPLACE' || action.before === null || action.after === null || action.objectRef !== this.layout.externalAssetsRoot)
        throw invalid('asset refresh action differs');
      type State = { descriptor: ExternalAssetRefresh['before']; inventory: string };
      const before = parseCanonicalJsonScj1(action.before, invalid, { maximumBytes: 16 * 1024 * 1024 }) as State;
      const after = parseCanonicalJsonScj1(action.after, invalid, { maximumBytes: 16 * 1024 * 1024 }) as State;
      if (!same(current.coordinatorPayload.externalAssets, before.descriptor) && !same(current.coordinatorPayload.externalAssets, after.descriptor))
        throw invalid('asset refresh differs from the store');
      assetRefresh = { before: before.descriptor, after: after.descriptor, beforeInventory: before.inventory, afterInventory: after.inventory };
    }
    const plan: RepairArtifactPlan = {
      operationId: operation.operationId,
      repairScope: operation.phasePayload.repairScope,
      expectedPair: current.launcherControl.installationState.activePair,
      beforeStateRef: facts['beforeStateRef'] as RepairArtifactPlan['beforeStateRef'],
      expectedStateRef: facts['expectedStateRef'] as RepairArtifactPlan['expectedStateRef'],
      serviceId: this.dependencies.launcher.serviceId,
      serviceDefinition: Buffer.from(expectedDefinition, 'utf8'),
      serviceWasPresent: service[0]!.actionKind === 'REPLACE',
      externalEffects,
      effectReplacements,
      assetRefresh,
      credentialRefsToCreate,
      credentialRefsToRepair,
    };
    if ((assetRefresh !== null || effectReplacements.length > 0) && !this.isActiveEntrypoint(plan.expectedPair))
      throw invalid('native definition refresh resume requires the active executable');
    readRepairOperationArtifact({ descriptor: operation.phasePayload.operationArtifact, operationsRoot, plan });
    if (!same(facts['expectedPair'], plan.expectedPair) || operation.phasePayload.expectedPairRef.pairSha256 !== stateDigest(plan.expectedPair))
      throw invalid('repair expected pair differs');
    return plan;
  }

  private async applyPlan(current: CurrentInstallationLifecyclePayload, plan: RepairArtifactPlan): Promise<void> {
    const context = { installationId: current.launcherControl.installationId, nativeAssetsSourceRoot: join(plan.expectedPair.executableRoot, 'agent-assets') };
    attestInstalledArtifacts(this.layout, current);
    if (plan.assetRefresh != null) applyExternalAssetRefresh(this.layout, plan.operationId, plan.assetRefresh);
    await this.dependencies.externalEffects.applyRefresh(plan.effectReplacements ?? [], context);
    if (plan.externalEffects.length > 0) await this.dependencies.externalEffects.apply(plan.externalEffects, context);
    for (const ref of plan.credentialRefsToCreate) {
      if ((await this.dependencies.credentials.inspect(ref.service, ref.account)).presence === 'ABSENT') {
        await this.dependencies.credentials.create(ref.service, ref.account, randomBytes(32).toString('base64url'));
      }
    }
    for (const ref of plan.credentialRefsToRepair) {
      const observation = await this.dependencies.credentials.inspect(ref.service, ref.account);
      if (observation.presence !== 'PRESENT') throw invalid('credential disappeared before access repair');
      if (observation.accessPolicy === 'DRIFTED') await this.dependencies.credentials.repairAccess(ref.service, ref.account);
    }
  }

  private async verifyPlan(
    current: CurrentInstallationLifecyclePayload,
    plan: RepairArtifactPlan,
    expectedDefinition: string,
    verifyService = true,
  ): Promise<void> {
    if (verifyService && this.dependencies.launcher.readInstalledDefinition() !== expectedDefinition)
      throw invalid('Core service definition did not repair exactly');
    attestInstalledArtifacts(this.layout, current);
    if (current.coordinatorPayload.externalAssets === null) throw invalid('external assets disappeared during repair');
    attestExternalAssets(plan.assetRefresh?.after ?? current.coordinatorPayload.externalAssets, this.layout);
    const context = { installationId: current.launcherControl.installationId, nativeAssetsSourceRoot: join(plan.expectedPair.executableRoot, 'agent-assets') };
    if (
      !(await this.dependencies.externalEffects.query(
        plan.externalEffects.length === 0 ? current.coordinatorPayload.externalEffects : plan.externalEffects,
        context,
      ))
    )
      throw invalid('external effects did not repair exactly');
    for (const ref of current.coordinatorPayload.credentialRefs) {
      const observation = await this.dependencies.credentials.inspect(ref.service, ref.account);
      if (observation.presence !== 'PRESENT') throw invalid('credential remained absent after repair');
      if (observation.accessPolicy !== 'CURRENT') throw invalid('credential access remained drifted after repair');
    }
  }

  private advance(
    current: CurrentInstallationLifecyclePayload,
    baton: ReturnType<typeof acquireInstallationLifecycleLock>,
    phase: 'VERIFYING' | 'FINALIZING',
    plan?: RepairArtifactPlan,
  ): CurrentInstallationLifecyclePayload {
    return this.store.compareAndSwap(current.launcherControl.storeRevision, baton, (value) => {
      const operation = value.coordinatorPayload.currentOperation;
      if (operation?.kind !== 'REPAIR') throw invalid('repair operation disappeared');
      return {
        ...value,
        launcherControl: { ...value.launcherControl, storeRevision: value.launcherControl.storeRevision + 1 },
        coordinatorPayload: {
          ...value.coordinatorPayload,
          ...(phase === 'VERIFYING' && plan !== undefined
            ? {
                externalEffects: plan.externalEffects.length === 0 ? value.coordinatorPayload.externalEffects : [...plan.externalEffects],
                externalAssets: plan.assetRefresh?.after ?? value.coordinatorPayload.externalAssets,
              }
            : {}),
          currentOperation: { ...operation, phasePayload: { ...operation.phasePayload, phase } },
        },
      };
    });
  }

  private finalize(current: CurrentInstallationLifecyclePayload, baton: ReturnType<typeof acquireInstallationLifecycleLock>): void {
    const operation = current.coordinatorPayload.currentOperation;
    if (operation?.kind !== 'REPAIR' || operation.phasePayload.phase !== 'FINALIZING' || operation.phasePayload.operationArtifact === null)
      throw invalid('repair is not finalizing');
    removeLifecycleOperationArtifact({
      descriptor: operation.phasePayload.operationArtifact,
      operationId: operation.operationId,
      kind: 'REPAIR',
      operationsRoot: current.coordinatorPayload.roots.operationsRoot,
    });
    this.store.compareAndSwap(current.launcherControl.storeRevision, baton, (value) => {
      const finalStoreRevision = value.launcherControl.storeRevision + 1;
      const terminal: LifecycleTerminalReceipt = {
        schema: 'LIFECYCLE_TERMINAL_RECEIPT_V1',
        operationId: operation.operationId,
        kind: 'REPAIR',
        outcome: 'COMPLETED',
        completedAtMs: Date.now(),
        finalStoreRevision,
        summaryCode: 'REPAIR_COMPLETED',
      };
      return {
        ...value,
        launcherControl: {
          ...value.launcherControl,
          storeRevision: finalStoreRevision,
          operationalHealth: 'HEALTHY',
          applicationBarrier: {
            mode: 'OPEN',
            revision: value.launcherControl.applicationBarrier.revision + 1,
            reason: 'REPAIR_COMPLETED',
            sinceMs: Date.now(),
          },
          operationControl: null,
        },
        coordinatorPayload: {
          ...value.coordinatorPayload,
          currentOperation: null,
          terminalReceipts: appendLifecycleTerminalReceipt(value.coordinatorPayload.terminalReceipts, terminal),
        },
      };
    });
  }
}
