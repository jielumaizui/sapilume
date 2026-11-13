import { z } from 'zod';
import {
  InstallationLifecyclePayloadV1BaseSchema,
  InstallationLifecyclePayloadV2BaseSchema,
  InstallationLifecyclePayloadV3BaseSchema,
  sha256,
  strictAscending,
} from './installation-lifecycle-schema-foundation.js';

export * from './installation-lifecycle-schema-foundation.js';

type LifecyclePayload =
  | z.infer<typeof InstallationLifecyclePayloadV1BaseSchema>
  | z.infer<typeof InstallationLifecyclePayloadV2BaseSchema>
  | z.infer<typeof InstallationLifecyclePayloadV3BaseSchema>;

function validateBaselinePhase(payload: LifecyclePayload, context: z.RefinementCtx): void {
  const operation = payload.coordinatorPayload.currentOperation;
  const control = payload.launcherControl.operationControl;
  const state = payload.launcherControl.installationState;
  const view = payload.launcherControl.launcherView;
  const issue = (message: string): void => context.addIssue({ code: 'custom', message });
  if (operation?.kind === 'BASELINE_ADOPT') {
    const staging = 'dataStaging' in operation.phasePayload ? operation.phasePayload.dataStaging : undefined;
    if (
      staging != null &&
      (operation.phasePayload.phase !== 'PREPARING' ||
        state.mode !== 'LIFECYCLE_PREPARING' ||
        view !== null ||
        payload.launcherControl.applicationBarrier.mode !== 'CLOSED' ||
        control?.status !== 'RUNNING')
    )
      issue('baseline materialization ownership is outside its closed preparation');
    const phases = [
      'PREPARING',
      'STORE_PREPARED',
      'DB_BOUND',
      'SERVICE_SWITCH_INTENT',
      'SERVICE_SWITCHED',
      'RESTART_VERIFYING',
      'TARGET_ATTESTED',
      'LEGACY_RETIRING',
      'FINALIZING',
    ];
    const phase = phases.indexOf(operation.phasePayload.phase);
    if (
      phase < 1 !== (operation.phasePayload.targetPairRef === null) ||
      phase < 3 !== (operation.phasePayload.operationArtifact === null) ||
      phase < 6 !== (operation.phasePayload.activationReceipt === null)
    )
      issue('baseline phase payload is inconsistent');
  }
}

function validateLifecyclePayload(payload: LifecyclePayload, context: z.RefinementCtx): void {
  const issue = (message: string): void => context.addIssue({ code: 'custom', message });
  const control = payload.launcherControl.operationControl;
  const operation = payload.coordinatorPayload.currentOperation;
  if (
    (control === null) !== (operation === null) ||
    (control !== null && operation !== null && (control.operationId !== operation.operationId || control.kindToken !== operation.kind))
  ) {
    issue('operation control and coordinator operation disagree');
  }
  if (control !== null && payload.coordinatorPayload.terminalReceipts.some(({ operationId }) => operationId === control.operationId)) {
    issue('current operation already has a terminal receipt');
  }
  if (
    (payload.launcherControl.installationState.mode === 'UNINSTALLED_DATA_RETAINED' ||
      payload.launcherControl.installationState.mode === 'UNINSTALLED_DATA_DELETED') &&
    payload.launcherControl.launcherView !== null
  ) {
    issue('uninstalled installation has a launcher view');
  }
  const state = payload.launcherControl.installationState;
  const view = payload.launcherControl.launcherView;
  if (state.mode === 'ACTIVE') {
    const pair = state.activePair;
    if (pair.pairId === pair.executableGenerationId || pair.pairId === pair.dataGenerationId || pair.executableGenerationId === pair.dataGenerationId)
      issue('active pair identities are not independent');
    if (!pair.executableRoot.endsWith(`/${pair.executableGenerationId}`) && !pair.executableRoot.endsWith(`\\${pair.executableGenerationId}`))
      issue('executable generation root does not match its identity');
    if (!pair.dataDir.endsWith(`/${pair.dataGenerationId}`) && !pair.dataDir.endsWith(`\\${pair.dataGenerationId}`))
      issue('data generation root does not match its identity');
    if (pair.platform !== pair.executableRootIdentity.platform || pair.platform !== pair.dataDirIdentity.platform) issue('active pair root platforms disagree');
  } else if (state.mode === 'UNINSTALLED_DATA_RETAINED') {
    const retained = state.retainedDataGeneration;
    if (!retained.dataDir.endsWith(`/${retained.dataGenerationId}`) && !retained.dataDir.endsWith(`\\${retained.dataGenerationId}`))
      issue('retained data root does not match its identity');
    if (retained.platform !== retained.dataDirIdentity.platform) issue('retained data root platform disagrees');
    if (
      payload.coordinatorPayload.credentialRefs.length !== 0 ||
      payload.coordinatorPayload.externalAssets !== null ||
      payload.coordinatorPayload.externalEffects.length !== 0
    )
      issue('retained installation still owns runtime credentials or external effects');
  } else if (state.mode === 'UNINSTALLED_DATA_DELETED') {
    if (
      payload.coordinatorPayload.serviceRef !== null ||
      payload.coordinatorPayload.credentialRefs.length !== 0 ||
      payload.coordinatorPayload.externalAssets !== null ||
      payload.coordinatorPayload.externalEffects.length !== 0
    ) {
      issue('deleted-data installation still owns service, credentials or external effects');
    }
  } else if (
    (operation?.kind !== 'BASELINE_ADOPT' &&
      !(operation?.kind === 'INSTALL' && operation.phasePayload.installMode === 'FRESH' && operation.phasePayload.phase === 'PREPARING')) ||
    view !== null ||
    payload.launcherControl.applicationBarrier.mode !== 'CLOSED'
  ) {
    issue('baseline preparation state is outside its closed baseline operation');
  }
  if (view !== null) {
    if (
      state.mode !== 'ACTIVE' ||
      control === null ||
      operation === null ||
      payload.launcherControl.applicationBarrier.mode !== 'CLOSED' ||
      view.operationId !== operation.operationId ||
      view.operationId !== control.operationId
    )
      issue('launcher view is not bound to one closed active operation');
    if (state.mode === 'ACTIVE') {
      const active = state.activePair;
      const base = view.baseActivePairRevision;
      const revision = payload.launcherControl.activePairRevision;
      const beforeSwitch = view.activationPhase === 'PREPARED' || view.activationPhase === 'ACTIVATING';
      const switchedTarget =
        view.activationPhase === 'RESTART_VERIFYING' || (view.activationPhase === 'ROLLING_BACK' && active.pairId === view.targetPair.pairId);
      const switchedPrevious = view.activationPhase === 'ROLLING_BACK' && view.previousPair !== null && active.pairId === view.previousPair.pairId;
      if (beforeSwitch && (view.previousPair === null || active.pairId !== view.previousPair.pairId || revision !== base || view.launchAttempt !== null))
        issue('pre-switch launcher view is inconsistent');
      if (switchedTarget && (active.pairId !== view.targetPair.pairId || revision !== base + 1)) issue('target launcher view is inconsistent');
      if (switchedPrevious && revision !== base + 2) issue('rollback launcher view is inconsistent');
      if (!beforeSwitch && !switchedTarget && !switchedPrevious) issue('launcher view is outside the transition table');
      if (view.launchAttempt !== null) {
        const expectedPair = view.launchAttempt.phase === 'TARGET' ? view.targetPair : view.previousPair;
        if (
          expectedPair === null ||
          view.launchAttempt.pairId !== expectedPair.pairId ||
          (view.launchAttempt.phase === 'TARGET' && view.activationPhase !== 'RESTART_VERIFYING') ||
          (view.launchAttempt.phase === 'ROLLBACK_PREVIOUS' && view.activationPhase !== 'ROLLING_BACK')
        )
          issue('launch attempt is not bound to the current transition');
      }
    }
  }
  validateBaselinePhase(payload, context);
  if (operation?.kind === 'INSTALL') {
    const phase = ['PREPARING', 'MATERIALIZED', 'QUARANTINE_READY', 'RESTART_VERIFYING', 'FINALIZING'].indexOf(operation.phasePayload.phase);
    if (
      phase < 1 !== (operation.phasePayload.targetPairRef === null) ||
      phase < 2 !== (operation.phasePayload.operationArtifact === null) ||
      phase < 4 !== (operation.phasePayload.activationReceipt === null) ||
      (operation.phasePayload.installMode === 'FRESH') !== (operation.phasePayload.sourceStateRef === null) ||
      operation.phasePayload.plannedIdentities.pairId === operation.phasePayload.plannedIdentities.executableGenerationId ||
      operation.phasePayload.plannedIdentities.pairId === operation.phasePayload.plannedIdentities.dataGenerationId ||
      operation.phasePayload.plannedIdentities.executableGenerationId === operation.phasePayload.plannedIdentities.dataGenerationId
    )
      issue('install phase payload is inconsistent');
    const preparation = operation.phasePayload.ownedPreparation;
    const platform = payload.launcherControl.stableRuntime.platform;
    if (preparation !== undefined) {
      if (phase > 1) issue('install preparation ownership must leave the Store when its artifact is bound');
      for (const container of preparation.containers) {
        if (container.parentIdentity.platform !== platform || (container.key === 'LOGS_PARENT' && platform !== 'darwin')) {
          issue('install container ownership differs from its platform');
        }
      }
      if (platform !== 'darwin' && preparation.initialLogs.length !== 0) issue('Windows INSTALL does not redirect initial log files');
    }
    const terminalParent = operation.phasePayload.rollbackOperationsParent;
    if (
      terminalParent !== undefined &&
      (control?.status !== 'ROLLED_BACK' ||
        preparation !== undefined ||
        (terminalParent !== null && (terminalParent.key !== 'OPERATIONS_PARENT' || terminalParent.identity.platform !== platform)))
    ) {
      issue('install operations-parent cleanup is outside its terminal handoff');
    }
  }
  if (operation?.kind === 'REPAIR') {
    const scopes = ['SERVICE', 'EXTERNAL_EFFECTS', 'CREDENTIAL_REFS'];
    if (!strictAscending(operation.phasePayload.repairScope, (left, right) => scopes.indexOf(left) - scopes.indexOf(right)))
      issue('repair scopes are not sorted and unique');
    const phase = ['PREPARING', 'DIAGNOSED', 'APPLYING', 'VERIFYING', 'FINALIZING'].indexOf(operation.phasePayload.phase);
    if (phase < 2 !== (operation.phasePayload.operationArtifact === null)) issue('repair phase payload is inconsistent');
  }
  if (operation?.kind === 'UNINSTALL') {
    const phase = operation.phasePayload;
    const retainedPhases = ['PREPARING', 'DB_REVOKED', 'EFFECTS_CLEANED', 'SERVICE_REMOVED', 'DATA_RETAINED', 'FINALIZING'];
    const deletePhases = ['PREPARING', 'DELETE_AUTHORIZED', 'DATA_DELETED', 'FINALIZING'];
    if (
      (phase.uninstallMode === 'RETAIN_DATA' &&
        (phase.deletionAuthorizationDigest !== null || phase.retainedSnapshotRef === null || !retainedPhases.includes(phase.phase))) ||
      (phase.uninstallMode === 'DELETE_DATA' &&
        (phase.deletionAuthorizationDigest === null || phase.retainedSnapshotRef !== null || !deletePhases.includes(phase.phase))) ||
      (phase.phase !== 'PREPARING' && phase.operationArtifact === null)
    ) {
      issue('uninstall phase payload is inconsistent');
    }
  }
  if (operation?.kind === 'PORTABLE_RESTORE_ACTIVATION') {
    const phase = operation.phasePayload;
    const state = payload.launcherControl.installationState;
    const active = state.mode === 'ACTIVE' ? state.activePair : null;
    const rolledBack = control?.status === 'ROLLED_BACK';
    const finalizingTarget = phase.phase === 'FINALIZING' && !rolledBack && phase.activationReceipt !== null && active?.pairId === phase.targetPairRef.pairId;
    const finalizingRollback =
      phase.phase === 'FINALIZING' && rolledBack && phase.activationReceipt === null && active?.pairId === phase.previousPairRef.pairId;
    if (
      phase.previousPairRef.pairId === phase.targetPairRef.pairId ||
      (phase.phase !== 'FINALIZING' && phase.activationReceipt !== null) ||
      (phase.phase === 'FINALIZING' && !finalizingTarget && !finalizingRollback) ||
      (phase.phase === 'FINALIZING' && view !== null)
    ) {
      issue('portable restore activation phase payload is inconsistent');
    }
  }
  if (operation?.kind === 'PACKAGE_UPGRADE') {
    const phase = operation.phasePayload;
    const phases = [
      'PREFLIGHT',
      'PACKAGE_VERIFYING',
      'BARRIER_DRAINING',
      'BACKUP_VERIFYING',
      'CANDIDATE_MATERIALIZING',
      'CANDIDATE_MIGRATING',
      'CANDIDATE_ATTESTING',
      'QUARANTINE_READY',
      'ACTIVATING',
      'RESTART_VERIFYING',
      'FINALIZING',
    ];
    const index = phases.indexOf(phase.phase);
    const rolledBack = control?.status === 'ROLLED_BACK';
    const activePair = state.mode === 'ACTIVE' ? state.activePair : null;
    const finalizingTarget =
      phase.phase === 'FINALIZING' && !rolledBack && phase.activationReceipt !== null && activePair?.pairId === phase.targetPairRef?.pairId;
    const finalizingRollback =
      phase.phase === 'FINALIZING' && rolledBack && phase.activationReceipt === null && activePair?.pairId === phase.previousPairRef.pairId;
    if (
      (index < 4 && phase.targetPairRef !== null) ||
      (index > 4 && phase.targetPairRef === null) ||
      (index < 3 && phase.backupReceipt !== null) ||
      (index > 3 && phase.backupReceipt === null) ||
      index < 5 !== (phase.operationArtifact === null) ||
      (index < 5 && phase.candidateReceipts.migrate !== null) ||
      (index > 5 && phase.candidateReceipts.migrate === null) ||
      (index < 6 && phase.candidateReceipts.attest !== null) ||
      (index > 6 && phase.candidateReceipts.attest === null) ||
      (phase.phase !== 'FINALIZING' && phase.activationReceipt !== null) ||
      (phase.phase === 'FINALIZING' && !finalizingTarget && !finalizingRollback) ||
      (phase.phase === 'FINALIZING' && view !== null)
    )
      issue('package upgrade phase payload is inconsistent');
    if (
      phase.targetPairRef?.pairId === phase.previousPairRef.pairId ||
      phase.trustIdentity.policyId !== phase.packageIdentity.policyId ||
      phase.trustIdentity.policyEpoch !== phase.packageIdentity.policyEpoch ||
      phase.trustIdentity.policyFingerprint !== phase.packageIdentity.policyFingerprint ||
      (phase.backupReceipt !== null &&
        (phase.backupReceipt.sourcePairRef.pairId !== phase.previousPairRef.pairId ||
          phase.backupReceipt.sourcePairRef.pairSha256 !== phase.previousPairRef.pairSha256))
    ) {
      issue('package upgrade identities disagree');
    }
    for (const [expectedPhase, receipt] of [
      ['MIGRATE', phase.candidateReceipts.migrate],
      ['ATTEST', phase.candidateReceipts.attest],
    ] as const) {
      if (
        receipt !== null &&
        (receipt.operationId !== operation.operationId ||
          receipt.phase !== expectedPhase ||
          receipt.packageDigest !== phase.packageIdentity.packageDigest ||
          receipt.buildIdentity !== phase.packageIdentity.buildIdentity ||
          (phase.targetPairRef !== null && receipt.pairId !== phase.targetPairRef.pairId))
      ) {
        issue('candidate receipt is not bound to the package upgrade');
      }
    }
    if (
      phase.activationReceipt !== null &&
      (phase.activationReceipt.operationId !== operation.operationId ||
        phase.activationReceipt.pairRef.pairId !== phase.targetPairRef?.pairId ||
        phase.activationReceipt.pairRef.pairSha256 !== phase.targetPairRef?.pairSha256 ||
        phase.activationReceipt.buildIdentity !== phase.packageIdentity.buildIdentity)
    ) {
      issue('activation receipt is not bound to the package upgrade');
    }
  }
  if (payload.storeVersion === 3) {
    const coordinator = payload.coordinatorPayload;
    const active = coordinator.activePackageIdentity;
    const packageHighwater = active === null ? undefined : coordinator.packageHighwaters.find(({ channel }) => channel === active.channel);
    if ((active === null) !== (coordinator.trustHighwater === null) || (active === null) !== (coordinator.packageHighwaters.length === 0))
      issue('active package and highwaters are not initialized together');
    if (
      active !== null &&
      (packageHighwater === undefined ||
        packageHighwater.packageId !== active.packageId ||
        packageHighwater.packageDigest !== active.packageDigest ||
        packageHighwater.buildIdentity !== active.buildIdentity ||
        packageHighwater.buildSequence !== active.buildSequence ||
        packageHighwater.platform !== active.platform ||
        packageHighwater.arch !== active.arch ||
        coordinator.trustHighwater?.policyId !== active.policyId ||
        coordinator.trustHighwater.policyEpoch !== active.policyEpoch ||
        coordinator.trustHighwater.policyFingerprint !== active.policyFingerprint)
    )
      issue('active package does not match package and trust highwaters');
  }
}

export const InstallationLifecyclePayloadV1Schema = InstallationLifecyclePayloadV1BaseSchema.superRefine(validateLifecyclePayload);
export const InstallationLifecyclePayloadSchema = InstallationLifecyclePayloadV2BaseSchema.superRefine(validateLifecyclePayload);
export const InstallationLifecyclePayloadV3Schema = InstallationLifecyclePayloadV3BaseSchema.superRefine(validateLifecyclePayload);

export type InstallationLifecyclePayloadV1 = z.infer<typeof InstallationLifecyclePayloadV1Schema>;
export type InstallationLifecyclePayload = z.infer<typeof InstallationLifecyclePayloadSchema>;
export type InstallationLifecyclePayloadV3 = z.infer<typeof InstallationLifecyclePayloadV3Schema>;
export type CurrentInstallationLifecyclePayload = InstallationLifecyclePayload | InstallationLifecyclePayloadV3;

export function parseCurrentInstallationLifecyclePayload(input: unknown): CurrentInstallationLifecyclePayload {
  return typeof input === 'object' && input !== null && 'storeVersion' in input && input.storeVersion === 3
    ? InstallationLifecyclePayloadV3Schema.parse(input)
    : InstallationLifecyclePayloadSchema.parse(input);
}
export type ActivePair = Extract<InstallationLifecyclePayload['launcherControl']['installationState'], { mode: 'ACTIVE' }>['activePair'];

export const InstallationLifecycleFileV1Schema = z
  .object({
    schema: z.literal('INSTALLATION_LIFECYCLE_FILE_V1'),
    schemaVersion: z.literal(1),
    payload: InstallationLifecyclePayloadV1Schema,
    payloadSha256: sha256,
  })
  .strict()
  .readonly();

export const InstallationLifecycleFileV2Schema = z
  .object({
    schema: z.literal('INSTALLATION_LIFECYCLE_FILE_V1'),
    schemaVersion: z.literal(1),
    payload: InstallationLifecyclePayloadSchema,
    payloadSha256: sha256,
  })
  .strict()
  .readonly();

export const InstallationLifecycleFileV3Schema = z
  .object({
    schema: z.literal('INSTALLATION_LIFECYCLE_FILE_V1'),
    schemaVersion: z.literal(1),
    payload: InstallationLifecyclePayloadV3Schema,
    payloadSha256: sha256,
  })
  .strict()
  .readonly();
