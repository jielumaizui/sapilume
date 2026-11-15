import { randomUUID } from 'node:crypto';
import type { OwnerWorkClaim, OwnerWorkFailure, OwnerWorkParticipant } from '../../support/durable-work/owner-work-contract.js';
import {
  DATA_USE_KINDS,
  type DataEligibility,
  type DataEligibilityPort,
  type DataEligibilityRequest,
  DataEligibilityRequestSchema,
  type DataUseGrant,
  type DataUseKind,
  dataUseGrantCovers,
  dataUseScopeTargetKey,
  type GrantDataUseCommand,
  GrantDataUseCommandSchema,
  type ParsedGrantDataUseCommand,
  sourceDeletionBarrierKey,
} from './data-lifecycle-contract.js';
import type { PortableArchiveOperationStore } from './portable-archive-operation-contract.js';

export type { DataEligibilityRequest, DataUseGrant, DataUseKind, DataUseScope } from './data-lifecycle-contract.js';

export interface DataUseOverview {
  readonly useKind: DataUseKind;
  readonly generation: number;
  readonly grants: readonly DataUseGrant[];
}

export interface DeletionBarrier {
  readonly generation: number;
  readonly sourceGeneration: number;
}

export type DeletionOperationStatus = 'pending' | 'completed' | 'failed';

export interface SourceDeletionOperationView {
  readonly operationId: string;
  readonly operationKind: SourceDeletionOperation['operationKind'];
  readonly sourceId: string;
  readonly deletionGeneration: number;
  readonly sourceGeneration: number;
  readonly status: DeletionOperationStatus;
  readonly completed: boolean;
  readonly failure: {
    readonly participantName: string;
    readonly errorCode: string;
    readonly attempts: number;
  } | null;
}

export interface SourceDeletionOperation {
  readonly operationId: string;
  readonly operationKind: 'DELETE_SOURCE_KEEP_COGNITION' | 'DELETE_SOURCE_AND_EXCLUSIVE_COGNITIONS';
  readonly sourceId: string;
  readonly deletionGeneration: number;
  readonly sourceGeneration: number;
}

export interface AgentRunDeletionOperation {
  readonly operationId: string;
  readonly runId: string;
  readonly runKey: string;
  readonly requestFingerprint: string;
  readonly deletionGeneration: number;
  readonly status: 'WAITING' | 'PARTIAL' | 'FAILED' | 'COMPLETED';
}

export interface SourceDeletionPreviewItem {
  readonly ordinal: number;
  readonly cognitionId: string;
  readonly currentRevisionId: string;
  readonly cognitionType: string;
  readonly statementExcerpt: string;
  readonly action: 'RETRACT';
  readonly provenanceHealth: 'HEALTHY' | 'DEGRADED' | 'MISSING';
  readonly basisCount: number;
}

/**
 * One durable human-readable export preview (P2-01E). cutDigest freezes the
 * cross-owner export cut (Source/Cognition owner watermarks, the global
 * deletion generation and includeEvidence) at request time; confirm and the
 * pre-publish fence re-verify it and treat any drift as DRIFTED. The bound
 * export operation is process-local, so exportOperationId is only an
 * identity fact — a restart simply requests a fresh preview.
 */
export interface ExportPreview {
  readonly previewId: string;
  readonly requestId: string;
  readonly userId: string;
  readonly includeEvidence: boolean;
  readonly cutDigest: string;
  readonly cognitionCount: number;
  readonly evidenceSpanCount: number;
  readonly estimatedBytes: number;
  readonly status: 'ACTIVE' | 'CONFIRMED' | 'EXPIRED';
  readonly createdAtMs: number;
  readonly expiresAtMs: number;
  readonly confirmedAtMs: number | null;
  readonly exportOperationId: string | null;
}

export interface SourceDeletionPreview {
  readonly previewId: string;
  readonly requestId: string;
  readonly userId: string;
  readonly sourceId: string;
  readonly sourceDisplayName: string | null;
  readonly sourceGeneration: number;
  readonly deletionGeneration: number;
  readonly cognitionWatermark: number;
  readonly currentHeadDigest: string;
  readonly candidateDigest: string;
  readonly candidateCount: number;
  readonly candidateBytes: number;
  readonly deleteCount: number;
  readonly degradeCount: number;
  readonly keepCount: number;
  readonly status: 'ACTIVE' | 'CONFIRMED' | 'EXPIRED';
  readonly createdAtMs: number;
  readonly expiresAtMs: number;
  readonly confirmedAtMs: number | null;
  readonly lifecycleOperationId: string | null;
}

/** A participant owns only its own physical/derived cleanup effect. */
export interface SourceDeletionParticipant {
  readonly participantName: string;
  applySourceDeletion(operation: SourceDeletionOperation): boolean;
}

/** One bounded, restart-safe cleanup quantum owned by the target module. */
export interface AgentRunDeletionParticipant {
  readonly participantName: 'EVOLUTION' | 'CONTEXT_PACKS' | 'AGENT_RUNTIME';
  applyAgentRunDeletion(operation: AgentRunDeletionOperation): boolean;
}

export type DeletionWork =
  | { readonly kind: 'SOURCE'; readonly operation: SourceDeletionOperation; readonly participantName: string; readonly attempts: number }
  | { readonly kind: 'AGENT_RUN'; readonly operation: AgentRunDeletionOperation; readonly participantName: string; readonly attempts: number };

export interface DeletionRetryPolicy {
  readonly maxAttempts: number;
  delayMs(attempt: number, operationId: string): number;
}

export interface DeletionTerminalFailure {
  readonly operationId: string;
  readonly sourceId: string;
  readonly participantName: string;
  readonly errorCode: string;
  readonly attempts: number;
}

export interface MaintenanceClaim {
  readonly operationId: string;
  readonly participantName: string;
  readonly claimToken: string;
  readonly leaseUntilMs: number;
}

export interface DataLifecycleOwnerGenerations {
  readonly permissionGeneration: number;
  readonly deletionGeneration: number;
}

export interface DataUseGrantHistoryCursor {
  readonly updatedAtMs: number;
  readonly permissionId: string;
}

export interface DataUseGrantHistoryPage {
  readonly grants: readonly DataUseGrant[];
  readonly nextCursor: DataUseGrantHistoryCursor | null;
}

/** DataLifecycle persistence seam; implementations may touch only dl_* tables. */
export interface DataLifecycleRepository {
  transact<T>(operation: () => T): T;
  getUseGeneration(useKind: DataUseKind): number | null;
  bumpUseGeneration(useKind: DataUseKind, nowMs: number): number;
  listCurrentGrants(): DataUseGrant[];
  listRevokedGrantsPage(input: { readonly userId: string; readonly after: DataUseGrantHistoryCursor | null; readonly limit: number }): DataUseGrant[];
  findGrantById(permissionId: string): DataUseGrant | null;
  findIdenticalGrantedGrant(command: ParsedGrantDataUseCommand): DataUseGrant | null;
  listGrantedGrants(useKind: DataUseKind, userId: string): DataUseGrant[];
  insertGrant(grant: DataUseGrant): void;
  revokeGrant(permissionId: string, generation: number, nowMs: number): boolean;
  createCompletedRevocation(input: { operationId: string; targetKey: string; useKind: DataUseKind; permissionGeneration: number; nowMs: number }): void;
  getDeletionGeneration(sourceId: string): number;
  bumpDeletionGeneration(sourceId: string, nowMs: number): number;
  ownerGenerations(): DataLifecycleOwnerGenerations;
  latestSourceTombstone(sourceId: string): DeletionBarrier | null;
  insertSourceTombstone(input: { sourceId: string; generation: number; sourceGeneration: number; nowMs: number }): void;
  getAgentRunDeletionGeneration(runKey: string): number;
  bumpAgentRunDeletionGeneration(runKey: string, nowMs: number): number;
  latestAgentRunTombstone(runKey: string): { readonly generation: number } | null;
  findAgentRunDeletion(operationId: string): AgentRunDeletionOperation | null;
  findAgentRunDeletionByRunId(runId: string): AgentRunDeletionOperation | null;
  createAgentRunDeletion(input: AgentRunDeletionOperation & { readonly participantNames: readonly string[]; readonly nowMs: number }): void;
  createSourceDeletion(
    input: SourceDeletionOperation & {
      participantNames: readonly string[];
      nowMs: number;
    },
  ): void;
  insertSourceDeletionPreview(preview: SourceDeletionPreview, items: readonly SourceDeletionPreviewItem[]): void;
  findSourceDeletionPreview(previewId: string): SourceDeletionPreview | null;
  findSourceDeletionPreviewByRequest(userId: string, requestId: string): SourceDeletionPreview | null;
  listSourceDeletionPreviewItems(previewId: string, afterOrdinal: number, limit: number): readonly SourceDeletionPreviewItem[];
  confirmSourceDeletionPreview(previewId: string, operationId: string, nowMs: number): boolean;
  insertExportPreview(preview: ExportPreview): void;
  findExportPreview(previewId: string): ExportPreview | null;
  findExportPreviewByRequest(userId: string, requestId: string): ExportPreview | null;
  confirmExportPreview(previewId: string, operationId: string, nowMs: number): boolean;
  maintainExportPreviews(nowMs: number, deleteBeforeMs: number, limit: number): number;
  claimDue(nowMs: number, limit: number, leaseMs: number): MaintenanceClaim[];
  claimOneForOperation(operationId: string, nowMs: number, leaseMs: number): MaintenanceClaim | null;
  claimedWork(claimToken: string): DeletionWork | null;
  completeClaim(claimToken: string, nowMs: number): void;
  continueClaim(claimToken: string, nowMs: number): void;
  failClaim(
    claimToken: string,
    input: {
      errorCode: string;
      nextRetryAtMs: number | null;
      terminal: boolean;
      failedAtMs: number;
    },
  ): void;
  renewClaim(claimToken: string, leaseUntilMs: number): boolean;
  recoverExpiredClaims(nowMs: number): number;
  sourceDeletionView(operationId: string): SourceDeletionOperationView | null;
  latestSourceDeletionView(sourceId: string): SourceDeletionOperationView | null;
  retrySourceDeletion(operationId: string, expectedGeneration: number, nowMs: number): boolean;
  failedDeletionOperations(): DeletionTerminalFailure[];
  maintainSourceDeletionPreviews(nowMs: number, deleteBeforeMs: number, limit: number): number;
  purgeCompletedOperations(limit: number, completedBeforeMs: number): number;
}

export class DataLifecycleStateCorrupt extends Error {
  readonly code = 'DATA_LIFECYCLE_STATE_CORRUPT';
  constructor() {
    super('The authoritative DataLifecycle state is missing or invalid');
    this.name = 'DataLifecycleStateCorrupt';
  }
}

export class DataUseGrantUnknown extends Error {
  readonly code = 'DATA_USE_GRANT_UNKNOWN';
  constructor(readonly permissionId: string) {
    super(`No DataUseGrant with id ${permissionId}`);
    this.name = 'DataUseGrantUnknown';
  }
}

export class DataUseCommandInvalid extends Error {
  readonly code = 'DATA_USE_COMMAND_INVALID';
  constructor(detail: string) {
    super(`The data use command is invalid: ${detail}`);
    this.name = 'DataUseCommandInvalid';
  }
}

export class SourceDeletionTargetStale extends Error {
  readonly code = 'SOURCE_DELETION_TARGET_STALE';
  constructor(
    readonly sourceId: string,
    readonly expectedSourceGeneration: number,
    readonly actualSourceGeneration: number,
  ) {
    super(`Source ${sourceId} changed from generation ${expectedSourceGeneration} to ${actualSourceGeneration}`);
    this.name = 'SourceDeletionTargetStale';
  }
}

export class SourceDeletionTargetUnknown extends Error {
  readonly code = 'SOURCE_DELETION_TARGET_UNKNOWN';
  constructor(readonly sourceId: string) {
    super(`No deletable source with id ${sourceId}`);
    this.name = 'SourceDeletionTargetUnknown';
  }
}

export class SourceDeletionOperationUnknown extends Error {
  readonly code = 'SOURCE_DELETE_OPERATION_UNKNOWN';
  constructor(readonly operationId: string) {
    super(`No source deletion operation with id ${operationId}`);
    this.name = 'SourceDeletionOperationUnknown';
  }
}

export class SourceDeletionRetryUnavailable extends Error {
  readonly code = 'SOURCE_DELETE_RETRY_UNAVAILABLE';
  constructor(readonly operationId: string) {
    super(`Source deletion operation ${operationId} is not retryable`);
    this.name = 'SourceDeletionRetryUnavailable';
  }
}

const COMPLETED_OPERATION_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

export class DataLifecycle implements DataEligibilityPort, OwnerWorkParticipant {
  readonly participantId = 'data-lifecycle';
  readonly lane = 'MAINTENANCE' as const;

  private participants = new Map<string, SourceDeletionParticipant>();
  private agentRunParticipants = new Map<string, AgentRunDeletionParticipant>();
  private retryPolicy: DeletionRetryPolicy | null = null;
  private claimLeaseMs = 0;
  private onTerminalFailure: ((failure: DeletionTerminalFailure) => void) | null = null;
  private onFailureStateChange: (() => void) | null = null;
  private expireWebSources: ((nowMs: number) => void) | null = null;
  private portableArchiveOperationStore: PortableArchiveOperationStore | null = null;
  private evolutionInvalidation: {
    readonly source: (sourceId: string) => void;
    readonly run: (runId: string) => void;
    readonly grant: (permissionId: string) => void;
    readonly useGranted: (grant: DataUseGrant) => void;
  } | null = null;

  constructor(private readonly repository: DataLifecycleRepository) {}

  attachWebSourceExpiry(expire: (nowMs: number) => void): void {
    if (this.expireWebSources !== null) throw new DataLifecycleStateCorrupt();
    this.expireWebSources = expire;
  }

  attachPortableArchiveOperationStore(store: PortableArchiveOperationStore): void {
    if (this.portableArchiveOperationStore !== null) throw new Error('portable archive operation store is already attached');
    this.portableArchiveOperationStore = store;
  }

  attachEvolutionInvalidation(input: {
    readonly source: (sourceId: string) => void;
    readonly run: (runId: string) => void;
    readonly grant: (permissionId: string) => void;
    readonly useGranted: (grant: DataUseGrant) => void;
  }): void {
    if (this.evolutionInvalidation !== null) throw new DataLifecycleStateCorrupt();
    this.evolutionInvalidation = input;
  }

  portableArchiveOperations(): PortableArchiveOperationStore {
    if (this.portableArchiveOperationStore === null) throw new DataLifecycleStateCorrupt();
    return this.portableArchiveOperationStore;
  }

  attachSourceDeletion(input: {
    participants: readonly SourceDeletionParticipant[];
    retryPolicy: DeletionRetryPolicy;
    claimLeaseMs: number;
    onTerminalFailure?: (failure: DeletionTerminalFailure) => void;
    onFailureStateChange?: () => void;
  }): void {
    if (this.retryPolicy !== null) throw new Error('source deletion is already attached');
    const names = input.participants.map((participant) => participant.participantName);
    if (names.length === 0 || names.some((name) => name.length === 0) || new Set(names).size !== names.length) {
      throw new Error('source deletion participant names must be non-empty and unique');
    }
    if (!Number.isInteger(input.retryPolicy.maxAttempts) || input.retryPolicy.maxAttempts < 1) {
      throw new Error('source deletion retry policy must be bounded');
    }
    if (!Number.isSafeInteger(input.claimLeaseMs) || input.claimLeaseMs < 1) {
      throw new Error('source deletion claim lease must be a positive safe integer');
    }
    this.participants = new Map(input.participants.map((participant) => [participant.participantName, participant]));
    this.retryPolicy = input.retryPolicy;
    this.claimLeaseMs = input.claimLeaseMs;
    this.onTerminalFailure = input.onTerminalFailure ?? null;
    this.onFailureStateChange = input.onFailureStateChange ?? null;
  }

  attachAgentRunDeletion(participants: readonly AgentRunDeletionParticipant[]): void {
    if (this.agentRunParticipants.size !== 0) throw new Error('agent Run deletion is already attached');
    const names = participants.map((participant) => participant.participantName);
    if (
      names.length !== 3 ||
      new Set(names).size !== names.length ||
      names[0] !== 'EVOLUTION' ||
      names[1] !== 'CONTEXT_PACKS' ||
      names[2] !== 'AGENT_RUNTIME'
    ) {
      throw new Error('agent Run deletion requires Evolution, Context and AgentRuntime in owner order exactly once');
    }
    this.agentRunParticipants = new Map(participants.map((participant) => [participant.participantName, participant]));
  }

  listUseOverviews(): DataUseOverview[] {
    const grantsByUse = new Map<DataUseKind, DataUseGrant[]>(DATA_USE_KINDS.map((useKind) => [useKind, []]));
    for (const grant of this.repository.listCurrentGrants()) grantsByUse.get(grant.useKind)!.push(grant);
    return DATA_USE_KINDS.map((useKind) => ({
      useKind,
      generation: this.currentUseGeneration(useKind),
      grants: grantsByUse.get(useKind)!,
    }));
  }

  listCurrentGrantedGrants(useKind: DataUseKind, userId: string): DataUseGrant[] {
    return this.repository.listGrantedGrants(useKind, userId);
  }

  listGrantHistoryPage(input: { readonly userId: string; readonly after: DataUseGrantHistoryCursor | null; readonly limit: number }): DataUseGrantHistoryPage {
    if (!Number.isSafeInteger(input.limit) || input.limit < 1 || input.limit > 100) throw new DataLifecycleStateCorrupt();
    const rows = this.repository.listRevokedGrantsPage({ ...input, limit: input.limit + 1 });
    const grants = rows.slice(0, input.limit);
    const last = grants.at(-1);
    return {
      grants,
      nextCursor:
        rows.length > input.limit && last !== undefined
          ? {
              updatedAtMs: last.updatedAtMs,
              permissionId: last.permissionId,
            }
          : null,
    };
  }

  /** One grant by identity; the per-operation authorization recheck reads this. */
  dataUseGrant(permissionId: string): DataUseGrant | null {
    return this.repository.findGrantById(permissionId);
  }

  ownerGenerations(): DataLifecycleOwnerGenerations {
    return this.repository.ownerGenerations();
  }

  grantUse(rawCommand: GrantDataUseCommand): DataUseGrant {
    const parsed = GrantDataUseCommandSchema.safeParse(rawCommand);
    if (!parsed.success) {
      throw new DataUseCommandInvalid(parsed.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`).join('; '));
    }
    return this.repository.transact(() => {
      const identical = this.repository.findIdenticalGrantedGrant(parsed.data);
      if (identical !== null) return identical;
      const nowMs = Date.now();
      const generation = this.repository.bumpUseGeneration(parsed.data.useKind, nowMs);
      const grant: DataUseGrant = {
        permissionId: randomUUID(),
        ...parsed.data,
        state: 'granted',
        generation,
        createdAtMs: nowMs,
        updatedAtMs: nowMs,
      };
      this.repository.insertGrant(grant);
      this.evolutionInvalidation?.useGranted(grant);
      return grant;
    });
  }

  revokeGrant(permissionId: string): DataUseGrant {
    return this.repository.transact(() => {
      const current = this.repository.findGrantById(permissionId);
      if (current === null) throw new DataUseGrantUnknown(permissionId);
      if (current.state === 'revoked') return current;
      const nowMs = Date.now();
      const generation = this.repository.bumpUseGeneration(current.useKind, nowMs);
      if (!this.repository.revokeGrant(permissionId, generation, nowMs)) throw new DataLifecycleStateCorrupt();
      const command = {
        useKind: current.useKind,
        userId: current.userId,
        scope: current.scope,
      };
      this.repository.createCompletedRevocation({
        operationId: randomUUID(),
        targetKey: dataUseScopeTargetKey(command),
        useKind: current.useKind,
        permissionGeneration: generation,
        nowMs,
      });
      this.evolutionInvalidation?.grant(permissionId);
      return { ...current, state: 'revoked', generation, updatedAtMs: nowMs };
    });
  }

  checkEligibility(rawRequest: DataEligibilityRequest): DataEligibility {
    const request = DataEligibilityRequestSchema.parse(rawRequest);
    return this.eligibilityFromGrants(request, this.repository.listGrantedGrants(request.useKind, request.userId));
  }

  /** Recheck one already selected permission; never discover a replacement grant. */
  checkGrantEligibility(permissionId: string, rawRequest: DataEligibilityRequest): DataEligibility {
    const request = DataEligibilityRequestSchema.parse(rawRequest);
    const grant = this.repository.findGrantById(permissionId);
    return this.eligibilityFromGrants(
      request,
      grant?.state === 'granted' && grant.userId === request.userId && grant.useKind === request.useKind ? [grant] : [],
    );
  }

  private eligibilityFromGrants(request: DataEligibilityRequest, grants: readonly DataUseGrant[]): DataEligibility {
    const matches = grants.filter((grant) => dataUseGrantCovers(request.useKind, grant.scope, request.scope));
    return {
      eligible: matches.length > 0,
      generation: this.currentUseGeneration(request.useKind),
      matchedGrants: matches,
    };
  }

  deletionBarrierFor(targetType: 'source', sourceId: string): DeletionBarrier | null {
    if (targetType !== 'source') throw new DataLifecycleStateCorrupt();
    return this.repository.latestSourceTombstone(sourceDeletionBarrierKey(sourceId));
  }

  /** Called inside the application composition transaction after Source generation validation. */
  beginSourceDeletion(
    sourceId: string,
    sourceGeneration: number,
    operationKind: SourceDeletionOperation['operationKind'] = 'DELETE_SOURCE_KEEP_COGNITION',
    operationId: string = randomUUID(),
  ): SourceDeletionOperation {
    this.requireAttached();
    const targetKey = sourceDeletionBarrierKey(sourceId);
    const current = this.repository.latestSourceTombstone(targetKey);
    if (current !== null) {
      throw new SourceDeletionTargetStale(sourceId, sourceGeneration, current.sourceGeneration);
    }
    const nowMs = Date.now();
    const deletionGeneration = this.repository.bumpDeletionGeneration(targetKey, nowMs);
    const operation: SourceDeletionOperation = {
      operationId,
      operationKind,
      sourceId,
      deletionGeneration,
      sourceGeneration,
    };
    this.repository.insertSourceTombstone({ sourceId, generation: deletionGeneration, sourceGeneration, nowMs });
    this.repository.createSourceDeletion({
      ...operation,
      participantNames: [...this.participants.keys()],
      nowMs,
    });
    this.evolutionInvalidation?.source(sourceId);
    return operation;
  }

  currentSourceDeletionGeneration(sourceId: string): number {
    return this.repository.getDeletionGeneration(sourceDeletionBarrierKey(sourceId));
  }

  currentAgentRunDeletionGeneration(runKey: string): number {
    return this.repository.getAgentRunDeletionGeneration(runKey);
  }

  agentRunDeletionBarrier(runKey: string): { readonly generation: number } | null {
    return this.repository.latestAgentRunTombstone(runKey);
  }

  agentRunDeletion(operationId: string): AgentRunDeletionOperation | null {
    return this.repository.findAgentRunDeletion(operationId);
  }

  agentRunDeletionByRunId(runId: string): AgentRunDeletionOperation | null {
    return this.repository.findAgentRunDeletionByRunId(runId);
  }

  beginAgentRunDeletion(input: {
    readonly operationId: string;
    readonly runId: string;
    readonly runKey: string;
    readonly requestFingerprint: string;
  }): AgentRunDeletionOperation {
    this.requireAttached();
    if (this.agentRunParticipants.size !== 3) throw new Error('agent Run deletion participants are not attached');
    const nowMs = Date.now();
    const deletionGeneration = this.repository.bumpAgentRunDeletionGeneration(input.runKey, nowMs);
    const operation: AgentRunDeletionOperation = { ...input, deletionGeneration, status: 'WAITING' };
    this.repository.createAgentRunDeletion({ ...operation, participantNames: [...this.agentRunParticipants.keys()], nowMs });
    this.evolutionInvalidation?.run(input.runId);
    return operation;
  }

  driveAgentRunDeletion(operationId: string, maxQuanta = 3): AgentRunDeletionOperation {
    this.requireAttached();
    if (!Number.isSafeInteger(maxQuanta) || maxQuanta < 1) throw new DataLifecycleStateCorrupt();
    for (let quantum = 0; quantum < maxQuanta; quantum += 1) {
      const claim = this.repository.claimOneForOperation(operationId, Date.now(), this.claimLeaseMs);
      if (claim === null) break;
      try {
        if (!this.executeClaimed(claim.claimToken)) break;
      } catch (error) {
        this.failClaimed(claim.claimToken, this.errorCode(error));
        break;
      }
    }
    const operation = this.repository.findAgentRunDeletion(operationId);
    if (operation === null) throw new DataLifecycleStateCorrupt();
    return operation;
  }

  createSourceDeletionPreview(preview: SourceDeletionPreview, items: readonly SourceDeletionPreviewItem[]): SourceDeletionPreview {
    const existing = this.repository.findSourceDeletionPreviewByRequest(preview.userId, preview.requestId);
    if (existing !== null) return existing;
    this.repository.insertSourceDeletionPreview(preview, items);
    return preview;
  }

  sourceDeletionPreview(previewId: string): SourceDeletionPreview | null {
    return this.repository.findSourceDeletionPreview(previewId);
  }

  sourceDeletionPreviewByRequest(userId: string, requestId: string): SourceDeletionPreview | null {
    return this.repository.findSourceDeletionPreviewByRequest(userId, requestId);
  }

  sourceDeletionPreviewItems(previewId: string, afterOrdinal: number, limit: number): readonly SourceDeletionPreviewItem[] {
    return this.repository.listSourceDeletionPreviewItems(previewId, afterOrdinal, limit);
  }

  confirmSourceDeletionPreview(previewId: string, operationId: string, nowMs: number): void {
    if (!this.repository.confirmSourceDeletionPreview(previewId, operationId, nowMs)) {
      throw new DataLifecycleStateCorrupt();
    }
  }

  /** Idempotent per (user, request): a replay returns the stored preview. */
  createExportPreview(preview: ExportPreview): ExportPreview {
    const existing = this.repository.findExportPreviewByRequest(preview.userId, preview.requestId);
    if (existing !== null) return existing;
    this.repository.insertExportPreview(preview);
    return preview;
  }

  exportPreview(previewId: string): ExportPreview | null {
    return this.repository.findExportPreview(previewId);
  }

  exportPreviewByRequest(userId: string, requestId: string): ExportPreview | null {
    return this.repository.findExportPreviewByRequest(userId, requestId);
  }

  /** State CAS: only an unexpired ACTIVE preview binds its export operation. */
  confirmExportPreview(previewId: string, operationId: string, nowMs: number): boolean {
    return this.repository.confirmExportPreview(previewId, operationId, nowMs);
  }

  driveSourceDeletion(operationId: string): SourceDeletionOperationView {
    this.requireAttached();
    while (true) {
      const claim = this.repository.claimOneForOperation(operationId, Date.now(), this.claimLeaseMs);
      if (claim === null) break;
      try {
        if (!this.executeClaimed(claim.claimToken)) break;
      } catch (error) {
        this.failClaimed(claim.claimToken, this.errorCode(error));
        break;
      }
    }
    const view = this.repository.sourceDeletionView(operationId);
    if (view === null) throw new SourceDeletionOperationUnknown(operationId);
    return view;
  }

  sourceDeletionOperationView(operationId: string): SourceDeletionOperationView | null {
    return this.repository.sourceDeletionView(operationId);
  }

  latestSourceDeletionOperationView(sourceId: string): SourceDeletionOperationView | null {
    return this.repository.latestSourceDeletionView(sourceId);
  }

  retryFailedSourceDeletion(input: { operationId: string; expectedDeletionGeneration: number }): SourceDeletionOperationView {
    this.requireAttached();
    if (!this.repository.retrySourceDeletion(input.operationId, input.expectedDeletionGeneration, Date.now())) {
      throw new SourceDeletionRetryUnavailable(input.operationId);
    }
    const view = this.driveSourceDeletion(input.operationId);
    this.onFailureStateChange?.();
    return view;
  }

  claimDue(nowMs: number, limit: number): readonly OwnerWorkClaim[] {
    this.requireAttached();
    this.expireWebSources?.(nowMs);
    this.repository.maintainSourceDeletionPreviews(nowMs, nowMs - COMPLETED_OPERATION_RETENTION_MS, 100);
    this.repository.maintainExportPreviews(nowMs, nowMs - COMPLETED_OPERATION_RETENTION_MS, 100);
    this.repository.purgeCompletedOperations(100, nowMs - COMPLETED_OPERATION_RETENTION_MS);
    return this.repository.claimDue(nowMs, limit, this.claimLeaseMs).map((claim) => ({
      ownerId: this.participantId,
      workId: `${claim.operationId} ${claim.participantName}`,
      claimToken: claim.claimToken,
      leaseUntilMs: claim.leaseUntilMs,
      deadlineMs: claim.leaseUntilMs,
    }));
  }

  renewClaim(claim: OwnerWorkClaim, leaseUntilMs: number): boolean {
    return this.repository.renewClaim(claim.claimToken, leaseUntilMs);
  }

  async executeClaim(claim: OwnerWorkClaim, _signal: AbortSignal): Promise<void> {
    this.executeClaimed(claim.claimToken);
  }

  failClaim(claim: OwnerWorkClaim, failure: OwnerWorkFailure): void {
    if (this.repository.claimedWork(claim.claimToken) !== null) {
      this.failClaimed(claim.claimToken, failure.errorCode);
    }
  }

  recoverExpiredClaims(nowMs: number): number {
    return this.repository.recoverExpiredClaims(nowMs);
  }

  failedDeletionOperations(): DeletionTerminalFailure[] {
    return this.repository.failedDeletionOperations();
  }

  purgeCompletedLifecycleOperations(limit = 100): number {
    return this.repository.purgeCompletedOperations(limit, Number.MAX_SAFE_INTEGER);
  }

  private currentUseGeneration(useKind: DataUseKind): number {
    const generation = this.repository.getUseGeneration(useKind);
    if (generation === null) throw new DataLifecycleStateCorrupt();
    return generation;
  }

  private requireAttached(): DeletionRetryPolicy {
    if (this.retryPolicy === null) throw new Error('source deletion participants are not attached');
    return this.retryPolicy;
  }

  private executeClaimed(claimToken: string): boolean {
    const work = this.repository.claimedWork(claimToken);
    if (work === null) throw new DataLifecycleStateCorrupt();
    const participant = work.kind === 'SOURCE' ? this.participants.get(work.participantName) : this.agentRunParticipants.get(work.participantName);
    if (participant === undefined) {
      this.failClaimed(claimToken, 'DELETE_PARTICIPANT_MISSING');
      return false;
    }
    return this.repository.transact(() => {
      const complete =
        work.kind === 'SOURCE'
          ? (participant as SourceDeletionParticipant).applySourceDeletion(work.operation)
          : (participant as AgentRunDeletionParticipant).applyAgentRunDeletion(work.operation);
      if (complete) this.repository.completeClaim(claimToken, Date.now());
      else this.repository.continueClaim(claimToken, Date.now());
      return complete;
    });
  }

  private failClaimed(claimToken: string, errorCode: string): void {
    const retryPolicy = this.requireAttached();
    const work = this.repository.claimedWork(claimToken);
    if (work === null) return;
    const attempts = work.attempts + 1;
    const terminal = attempts >= retryPolicy.maxAttempts;
    const failedAtMs = Date.now();
    this.repository.failClaim(claimToken, {
      errorCode,
      nextRetryAtMs: terminal ? null : failedAtMs + retryPolicy.delayMs(attempts, work.operation.operationId),
      terminal,
      failedAtMs,
    });
    if (terminal && work.kind === 'SOURCE') {
      this.onTerminalFailure?.({
        operationId: work.operation.operationId,
        sourceId: work.operation.sourceId,
        participantName: work.participantName,
        errorCode,
        attempts,
      });
      this.onFailureStateChange?.();
    }
  }

  private errorCode(error: unknown): string {
    if (typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'string') {
      return error.code;
    }
    return error instanceof Error ? error.name : 'SOURCE_DELETE_PARTICIPANT_FAILED';
  }
}
