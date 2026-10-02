import { createHash } from 'node:crypto';
import { canonicalJsonScj1 } from '../../support/canonical-json.js';
import { exactEligibleDataUseGrant } from '../data-lifecycle/data-lifecycle-contract.js';
import { modelInputPermissionsCurrent } from '../data-lifecycle/model-input-permission.js';
import { COGNITION_AUTOMATIC_WINDOW_PRIORITY, COGNITION_MANUAL_FILE_PRIORITY } from './cognition-contract.js';
import type { CognitionDependencies } from './cognition-dependencies.js';
import type { DistillationStateRecord } from './cognition-persistence-contract.js';
import type { CognitionReadinessReference, CognitionReadinessSnapshot } from './cognition-readiness-contract.js';

/** A readiness event pages the blocked coverage once; normal operation workers remain the only executors. */
export class CognitionReadinessRecovery {
  private provider: (() => CognitionReadinessSnapshot | null) | null = null;
  constructor(
    private readonly dependencies: CognitionDependencies,
    private readonly insert: (subjectKey: string, priority: number, sourceRevisionId: string | null, ref: CognitionReadinessReference) => string,
  ) {}

  attachProvider(provider: () => CognitionReadinessSnapshot | null): void {
    if (this.provider !== null) throw new Error('COGNITION_READINESS_PROVIDER_ALREADY_BOUND');
    this.provider = provider;
    this.notify();
  }

  notify(): void {
    const snapshot = this.provider?.() ?? null;
    const generation =
      snapshot === null
        ? null
        : createHash('sha256')
            .update(
              canonicalJsonScj1({
                profileId: snapshot.profileId,
                profileGeneration: snapshot.profileGeneration,
                permissionId: snapshot.permissionId,
                permissionGeneration: snapshot.permissionGeneration,
                inputPermissions: snapshot.inputPermissions,
                sourceScope: snapshot.sourceScope,
                agentRegistrationIds: snapshot.agentRegistrationIds,
              }),
            )
            .digest('hex');
    this.dependencies.repository.requestReadinessRecovery(
      snapshot === null || generation === null
        ? null
        : {
            generation,
            snapshot,
            afterSubjectKey: null,
            complete: false,
          },
    );
  }

  drain(): void {
    const repository = this.dependencies.repository;
    const pending = repository.readReadinessRecovery();
    if (pending === null || pending.complete || this.provider === null) return;
    this.notify();
    const scan = repository.readReadinessRecovery();
    if (scan === null || scan.complete) return;
    const grant = exactEligibleDataUseGrant(
      this.dependencies.dataLifecycle.checkEligibility({
        useKind: 'MODEL_PROCESSING',
        userId: this.dependencies.userId(),
        scope: scan.snapshot.permissionScope,
      }),
    );
    if (
      grant?.permissionId !== scan.snapshot.permissionId ||
      grant.generation !== scan.snapshot.permissionGeneration ||
      !modelInputPermissionsCurrent(this.dependencies.dataLifecycle, this.dependencies.userId(), scan.snapshot.inputPermissions) ||
      this.dependencies.modelProfileCurrent?.(scan.snapshot.profileId, scan.snapshot.profileGeneration) === false
    )
      return;
    repository.transact(() => {
      const page = repository.blockedReadinessSubjects(scan.afterSubjectKey, 20);
      for (const item of page) {
        const state = repository.getDistillationState(item.subjectKey);
        if (
          state === null ||
          repository.findNonTerminalSubjectOperationId(item.subjectKey) !== null ||
          repository.readinessAttempted(item.subjectKey, scan.generation) ||
          !this.unprocessed(state, scan.snapshot, item.blockedOperationId)
        )
          continue;
        this.insert(
          item.subjectKey,
          state.subjectKind === 'FILE_DISTILLATION' ? COGNITION_MANUAL_FILE_PRIORITY : COGNITION_AUTOMATIC_WINDOW_PRIORITY,
          state.sourceRevisionId,
          {
            generation: scan.generation,
            blockedOperationId: item.blockedOperationId,
            profileId: scan.snapshot.profileId,
            profileGeneration: scan.snapshot.profileGeneration,
            permissionId: scan.snapshot.permissionId,
            permissionGeneration: scan.snapshot.permissionGeneration,
          },
        );
      }
      repository.advanceReadinessRecovery(scan.generation, page.at(-1)?.subjectKey ?? scan.afterSubjectKey, page.length < 20);
    });
  }

  private unprocessed(state: DistillationStateRecord, snapshot: CognitionReadinessSnapshot, blockedOperationId: string): boolean {
    const blocked = this.dependencies.repository.getOperation(blockedOperationId);
    const beforeSeq =
      blocked?.windowPlan == null
        ? this.dependencies.repository.coverageScanProgress(state.subjectKey).scanThroughSeq
        : Math.max(0, blocked.windowPlan.startSeq - 1);
    const selected = (sourceId: string) =>
      (snapshot.sourceScope === null || snapshot.sourceScope.kind === 'ALL_CURRENT_AND_FUTURE' || snapshot.sourceScope.sourceIds.includes(sourceId)) &&
      snapshot.inputPermissions.some((permission) => permission.permissionScope.source.mode === 'ANY' || permission.permissionScope.source.value === sourceId);
    if (state.subjectKind === 'FILE_DISTILLATION') {
      if (state.sourceRevisionId === null) return false;
      const file = this.dependencies.sourceEvidence.readFileDistillationWindow(state.sourceRevisionId);
      return file !== null && selected(file.sourceId) && file.spans.length > beforeSeq && file.spans.some((span) => span.eligibleForCognition);
    }
    if (
      state.agentRegistrationId === null ||
      state.connectorInstallationId === null ||
      state.nativeSessionId === null ||
      !snapshot.agentRegistrationIds.includes(state.agentRegistrationId)
    )
      return false;
    const window = this.dependencies.sourceEvidence.readConversationStreamWindow({
      agentRegistrationId: state.agentRegistrationId,
      connectorInstallationId: state.connectorInstallationId,
      nativeSessionId: state.nativeSessionId,
      afterAcceptanceSeq: beforeSeq,
      limit: 1,
    });
    return (
      window.orderGap === null &&
      window.turns.some(
        (turn) => turn.integrity === 'COMPLETE' && turn.revisions.every((revision) => selected(revision.sourceId)) && turn.lastAcceptanceSeq > beforeSeq,
      )
    );
  }
}
