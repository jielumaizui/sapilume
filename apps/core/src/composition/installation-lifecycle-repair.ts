import { randomBytes, randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { installationBootstrapCredentialAccountV2 } from '@sapilume/contracts/credential-account';
import type { CoreServiceController } from '@sapilume/agent-connector-bridge/core-service';
import type { InstallationCredentialStore } from '../platform/platform-adapter.js';
import { openDatabase } from './database-platform-policy.js';
import { SqliteInstallationRepository } from '../adapters/sqlite/installation-repository.js';
import { canonicalJsonScj1 } from '../support/canonical-json.js';
import { CONTROL_CENTER_BOOTSTRAP_SERVICE, CONNECTOR_BOOTSTRAP_SERVICE } from './control-center-credential.js';
import { attestExternalAssets } from './external-asset-inventory.js';
import { rootIdentityV1 } from './root-identity-v1.js';
import type { InstallLayout } from './install-layout.js';
import { stableCoreServiceDescriptor } from './install-layout.js';
import type { CurrentInstallationLifecyclePayload } from './installation-lifecycle-contract.js';
import { acquireInstallationLifecycleLock } from './installation-lifecycle-lock.js';
import { nativeLockDurability } from './native-lock-durability.js';
import { InstallationLifecycleStore } from './installation-lifecycle-store.js';
import { attestInstalledArtifacts } from './installed-artifact-attestation.js';
import { sha256Bytes } from './lifecycle-artifact-entry.js';
import type { LifecycleExternalEffectContext, LifecycleExternalEffectRegistry } from './lifecycle-external-effects.js';
import {
  discoverRepairOperationArtifact,
  publishRepairOperationArtifact,
  readRepairOperationArtifact,
  type RepairArtifactPlan,
} from './lifecycle-repair-artifact.js';
import { readLifecycleActionPlan, readLifecycleOperationFacts, removeLifecycleOperationArtifact } from './lifecycle-operation-artifact.js';
import { appendLifecycleTerminalReceipt, type LifecycleTerminalReceipt } from './lifecycle-terminal-receipts.js';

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
        await this.applyPlan(current, plan);
      }
    } finally {
      if (baton.isHeld()) baton.release();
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
          if (operation.phasePayload.phase === 'APPLYING') current = this.advance(current, baton, 'VERIFYING');
          if (
            current.coordinatorPayload.currentOperation?.kind === 'REPAIR' &&
            current.coordinatorPayload.currentOperation.phasePayload.phase === 'VERIFYING'
          ) {
            current = this.advance(current, baton, 'FINALIZING');
          }
        }
        this.finalize(current, baton);
      } finally {
        if (baton.isHeld()) baton.release();
      }
    }
    await this.dependencies.launcher.kickstart();
    await this.dependencies.verifyHealthy();
  }

  private beginRepair(
    current: CurrentInstallationLifecyclePayload,
    baton: ReturnType<typeof acquireInstallationLifecycleLock>,
  ): CurrentInstallationLifecyclePayload {
    if (
      current.launcherControl.installationState.mode !== 'ACTIVE' ||
      current.launcherControl.launcherView !== null ||
      current.launcherControl.operationControl !== null ||
      current.launcherControl.applicationBarrier.mode !== 'OPEN'
    ) {
      throw invalid('repair requires one normal active installation');
    }
    attestInstalledArtifacts(this.layout, current);
    if (current.coordinatorPayload.externalAssets === null) throw invalid('active installation external assets are absent');
    attestExternalAssets(current.coordinatorPayload.externalAssets, this.layout);
    const pair = current.launcherControl.installationState.activePair;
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

  private async diagnose(current: CurrentInstallationLifecyclePayload, expectedDefinition: string, serviceWasPresent: boolean): Promise<RepairArtifactPlan> {
    const operation = current.coordinatorPayload.currentOperation;
    if (operation?.kind !== 'REPAIR' || current.launcherControl.installationState.mode !== 'ACTIVE') throw invalid('repair diagnosis context is invalid');
    const pair = current.launcherControl.installationState.activePair;
    const context: LifecycleExternalEffectContext = { installationId: current.launcherControl.installationId };
    const planned = await this.dependencies.externalEffects.plan(context);
    if (!same(planned, current.coordinatorPayload.externalEffects)) throw invalid('native external effect plan differs from the store');
    const effectsComplete = await this.dependencies.externalEffects.query(planned, context);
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
    if (!effectsComplete) repairScope.push('EXTERNAL_EFFECTS');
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
      externalEffects: effectsComplete ? [] : planned,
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
    const externalEffects = actions.some(({ ownerKind }) => ownerKind === 'EXTERNAL_EFFECT') ? current.coordinatorPayload.externalEffects : [];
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
      credentialRefsToCreate,
      credentialRefsToRepair,
    };
    readRepairOperationArtifact({ descriptor: operation.phasePayload.operationArtifact, operationsRoot, plan });
    if (!same(facts['expectedPair'], plan.expectedPair) || operation.phasePayload.expectedPairRef.pairSha256 !== stateDigest(plan.expectedPair))
      throw invalid('repair expected pair differs');
    return plan;
  }

  private async applyPlan(current: CurrentInstallationLifecyclePayload, plan: RepairArtifactPlan): Promise<void> {
    const context = { installationId: current.launcherControl.installationId };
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

  private async verifyPlan(current: CurrentInstallationLifecyclePayload, _plan: RepairArtifactPlan, expectedDefinition: string): Promise<void> {
    if (this.dependencies.launcher.readInstalledDefinition() !== expectedDefinition) throw invalid('Core service definition did not repair exactly');
    attestInstalledArtifacts(this.layout, current);
    if (current.coordinatorPayload.externalAssets === null) throw invalid('external assets disappeared during repair');
    attestExternalAssets(current.coordinatorPayload.externalAssets, this.layout);
    const context = { installationId: current.launcherControl.installationId };
    if (!(await this.dependencies.externalEffects.query(current.coordinatorPayload.externalEffects, context)))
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
  ): CurrentInstallationLifecyclePayload {
    return this.store.compareAndSwap(current.launcherControl.storeRevision, baton, (value) => {
      const operation = value.coordinatorPayload.currentOperation;
      if (operation?.kind !== 'REPAIR') throw invalid('repair operation disappeared');
      return {
        ...value,
        launcherControl: { ...value.launcherControl, storeRevision: value.launcherControl.storeRevision + 1 },
        coordinatorPayload: {
          ...value.coordinatorPayload,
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
