import { createHash, randomUUID } from 'node:crypto';
import { canonicalJsonScj1 } from '../support/canonical-json.js';
import { externalSearchScopeDigest } from '../support/external-search-scope-digest.js';
import type { SqliteExternalSearchAuthorizationStore } from '../adapters/sqlite/data-lifecycle-external-search-authorization-store.js';
import type { SqliteDatabase } from '../adapters/sqlite/database.js';
import type { DataLifecycle } from '../modules/data-lifecycle/data-lifecycle.js';
import { dataUseGrantCovers, exactDataUseScope } from '../modules/data-lifecycle/data-lifecycle-contract.js';
import {
  ApproveExternalSearchAuthorizationSchema,
  type ExternalSearchAuthorization,
  type ApproveExternalSearchAuthorization,
  type ExternalSearchAuthorizationPreconditions,
} from '../modules/data-lifecycle/external-search-authorization.js';
import type { SourceEvidence } from '../modules/source-evidence/source-evidence.js';
import type { P5Settings } from '../modules/user-control/p5-settings.js';
import type { ExternalSearchProfileCommand } from './external-search-profile-command.js';
import type { SqliteSourceExternalSearchRepository } from '../adapters/sqlite/source-external-search-repository.js';
import { assertPublicSpanDeclarations } from './public-evidence-query-policy.js';

/** Cross-owner command; no approval body or remote-work state is copied into this coordinator. */
export class ExternalSearchAuthorizationCommand {
  constructor(
    private readonly dependencies: {
      readonly db: SqliteDatabase;
      readonly store: SqliteExternalSearchAuthorizationStore;
      readonly dataLifecycle: DataLifecycle;
      readonly sourceEvidence: SourceEvidence;
      readonly settings: P5Settings;
      readonly profile: ExternalSearchProfileCommand;
      readonly userId: () => string;
      readonly operations: SqliteSourceExternalSearchRepository;
      readonly onConfigurationChanged?: () => void;
    },
  ) {}

  read(): ExternalSearchAuthorization | null {
    return this.dependencies.store.read(this.dependencies.userId());
  }

  reconcilePublicQueries(): void {
    this.dependencies.onConfigurationChanged?.();
  }

  preconditions(): ExternalSearchAuthorizationPreconditions {
    const authorization = this.read();
    const settings = this.dependencies.settings.read();
    const profile = this.dependencies.profile.read();
    const generations = this.dependencies.dataLifecycle.ownerGenerations();
    return {
      authorizationGeneration: authorization?.generation ?? 0,
      p5Revision: settings.p5Revision,
      automaticSearchRevision: settings.automaticSearchRevision,
      profileGeneration: profile?.generation ?? null,
      profileReady: profile !== null && profile.enabled && profile.credentialSlots.some((slot) => slot.status === 'READY'),
      dataPermissionGeneration: generations.permissionGeneration,
      deletionGeneration: generations.deletionGeneration,
      restoreEpoch: this.restoreEpoch(),
    };
  }

  approve(raw: ApproveExternalSearchAuthorization): ExternalSearchAuthorization {
    const input = ApproveExternalSearchAuthorizationSchema.parse(raw);
    return this.dependencies.db.transaction(() => {
      const { dataLifecycle, sourceEvidence, settings, profile, store } = this.dependencies;
      const userId = this.dependencies.userId();
      const current = store.read(userId);
      const currentProfile = profile.read();
      const currentSettings = settings.read();
      const generations = dataLifecycle.ownerGenerations();
      const restoreEpoch = this.restoreEpoch();
      const scopeDigest = externalSearchScopeDigest(input.scope);
      const fingerprint = createHash('sha256').update(canonicalJsonScj1(input)).digest('hex');
      if (current?.approvalCommandId === input.commandId) {
        const receipt = sourceEvidence.runFeedback.findCommand(userId, input.commandId);
        if (receipt?.typedKind !== 'EXTERNAL_SEARCH_APPROVAL_V1' || receipt.fingerprint !== fingerprint || current.scopeDigest !== scopeDigest)
          throw new Error('EXTERNAL_SEARCH_AUTHORIZATION_CONFLICT');
        return current;
      }
      if (
        (current?.generation ?? 0) !== input.expectedAuthorizationGeneration ||
        current?.state === 'ACTIVE' ||
        currentProfile === null ||
        currentProfile.generation !== input.expectedProfileGeneration ||
        !currentProfile.enabled ||
        !currentProfile.credentialSlots.some((slot) => slot.status === 'READY') ||
        currentProfile.destinationFingerprint !== input.scope.providerApiDestinationFingerprint ||
        currentProfile.fetchEgressClass !== input.scope.resultFetchEgressClass ||
        canonicalJsonScj1(currentProfile.resultHostAllowlist) !== canonicalJsonScj1(input.scope.hostAllowlist) ||
        currentSettings.p5Revision !== input.expectedP5Revision ||
        currentSettings.automaticSearchRevision !== input.expectedAutomaticSearchRevision ||
        !currentSettings.p5Enabled ||
        !currentSettings.automaticSearchEnabled ||
        generations.permissionGeneration !== input.expectedDataPermissionGeneration ||
        generations.deletionGeneration !== input.expectedDeletionGeneration ||
        restoreEpoch !== input.expectedRestoreEpoch ||
        (input.scope.validUntilMs !== null && input.scope.validUntilMs <= Date.now())
      )
        throw new Error('EXTERNAL_SEARCH_AUTHORIZATION_STALE');
      assertPublicSpanDeclarations(sourceEvidence, input.scope.publicInputPolicy?.declaredPublicSpans ?? []);
      const sourceId = sourceEvidence.runFeedback.allocateSourceId();
      const captureScope = exactDataUseScope({ source: sourceId, operation: input.commandId });
      const captureGrant = dataLifecycle.grantUse({ useKind: 'USER_COMMAND_CAPTURE', userId, scope: captureScope });
      const captureEligibility = dataLifecycle.checkEligibility({ useKind: 'USER_COMMAND_CAPTURE', userId, scope: captureScope });
      const matched = dataLifecycle.dataUseGrant(captureGrant.permissionId);
      if (
        matched?.state !== 'granted' ||
        matched.generation !== captureGrant.generation ||
        !dataUseGrantCovers('USER_COMMAND_CAPTURE', matched.scope, captureScope) ||
        captureEligibility.generation !== captureGrant.generation ||
        !captureEligibility.matchedGrants.some((grant) => grant.permissionId === captureGrant.permissionId) ||
        dataLifecycle.deletionBarrierFor('source', sourceId) !== null
      )
        throw new Error('EXTERNAL_SEARCH_APPROVAL_CAPTURE_DENIED');
      const saved = sourceEvidence.runFeedback.record({
        sourceId,
        userId,
        commandId: input.commandId,
        externalSearchApprovalId: input.commandId,
        text: input.approvalText,
        permissionGeneration: captureGrant.generation,
        fingerprint,
      });
      const span = sourceEvidence.read({ mode: 'EXACT_SPANS', purpose: 'EXPLICIT_COMMAND', evidenceSpanIds: [saved.record.evidenceSpanId] }).spans[0];
      if (span?.role !== 'USER' || !span.eligibleForCognition || span.quote !== input.approvalText) throw new Error('EXTERNAL_SEARCH_APPROVAL_SPAN_STALE');
      const searchGrant = dataLifecycle.grantUse({
        useKind: 'EXTERNAL_SEARCH_QUERY',
        userId,
        scope: exactDataUseScope({
          operation: 'EXTERNAL_EVIDENCE_SEARCH',
          provider: 'TAVILY_SEARCH_V1',
          profileGeneration: currentProfile.generation,
          binding: 'PUBLIC_ABSTRACTED_GAP_V1',
          destinationFingerprint: currentProfile.destinationFingerprint,
        }),
      });
      const fetchGrant = dataLifecycle.grantUse({
        useKind: 'EXTERNAL_PUBLIC_FETCH',
        userId,
        scope: exactDataUseScope({ operation: 'EXTERNAL_EVIDENCE_FETCH', binding: input.scope.resultFetchEgressClass }),
      });
      if (searchGrant.permissionId === fetchGrant.permissionId) throw new Error('EXTERNAL_SEARCH_GRANT_CONFLICT');
      const nowMs = Date.now();
      const record: ExternalSearchAuthorization = {
        authorizationId: current?.authorizationId ?? randomUUID(),
        userId,
        generation: input.expectedAuthorizationGeneration + 1,
        state: 'ACTIVE',
        scope: input.scope,
        scopeDigest,
        searchPermissionId: searchGrant.permissionId,
        fetchPermissionId: fetchGrant.permissionId,
        approvalEvidenceSpanId: saved.record.evidenceSpanId,
        approvalCommandId: input.commandId,
        profileId: currentProfile.profileId,
        profileGeneration: currentProfile.generation,
        dataPermissionGeneration: dataLifecycle.ownerGenerations().permissionGeneration,
        deletionGeneration: generations.deletionGeneration,
        restoreEpoch,
        createdAtMs: current?.createdAtMs ?? nowMs,
        updatedAtMs: nowMs,
        revokedAtMs: null,
      };
      return store.save(record, input.expectedAuthorizationGeneration);
    });
  }

  revoke(expectedGeneration: number): ExternalSearchAuthorization {
    return this.dependencies.db.transaction(() => {
      const current = this.read();
      if (current === null) throw new Error('EXTERNAL_SEARCH_AUTHORIZATION_UNKNOWN');
      if (current.state === 'REVOKED' && current.generation === expectedGeneration + 1) return current;
      if (current.state !== 'ACTIVE' || current.generation !== expectedGeneration) throw new Error('EXTERNAL_SEARCH_AUTHORIZATION_STALE');
      this.dependencies.dataLifecycle.revokeGrant(current.searchPermissionId);
      this.dependencies.dataLifecycle.revokeGrant(current.fetchPermissionId);
      const nowMs = Date.now();
      const revoked = this.dependencies.store.save(
        {
          ...current,
          generation: current.generation + 1,
          state: 'REVOKED',
          dataPermissionGeneration: this.dependencies.dataLifecycle.ownerGenerations().permissionGeneration,
          updatedAtMs: nowMs,
          revokedAtMs: nowMs,
        },
        expectedGeneration,
      );
      this.dependencies.operations.invalidateUnsentAuthorization(current.authorizationId, nowMs);
      return revoked;
    });
  }

  invalidateForDeletedApprovalSource(sourceId: string): boolean {
    const current = this.read();
    if (current?.state !== 'ACTIVE') return false;
    const approval = this.dependencies.sourceEvidence.runFeedback.findCommand(current.userId, current.approvalCommandId);
    if (approval?.record.sourceId !== sourceId) return false;
    this.revoke(current.generation);
    return true;
  }

  private restoreEpoch(): number {
    const epoch = this.dependencies.db.get<{ restore_epoch: number }>('SELECT restore_epoch FROM sl_schema_metadata WHERE metadata_id = 1')?.restore_epoch;
    if (epoch === undefined || !Number.isSafeInteger(epoch) || epoch < 0) throw new Error('EXTERNAL_SEARCH_RESTORE_EPOCH_INVALID');
    return epoch;
  }
}
