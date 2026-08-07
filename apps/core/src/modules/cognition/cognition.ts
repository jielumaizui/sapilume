import { createHash, randomUUID } from 'node:crypto';
import type {
  OwnerWorkClaim,
  OwnerWorkFailure,
  OwnerWorkParticipant,
} from '../../support/durable-work/owner-work-contract.js';
import type {
  DataEligibility,
  DataEligibilityRequest,
  DeletionRetryPolicy,
  LifecycleOperation,
  ParticipantResult,
} from '../data-lifecycle/data-lifecycle.js';
import { sourceTargetKey } from '../data-lifecycle/data-lifecycle-contract.js';
import type {
  ConfigurationStore,
  EvidenceBundle,
  EvidenceReadRequest,
} from '../source-evidence/source-evidence-contract.js';
import { ConfigurationValueInvalid } from '../source-evidence/source-evidence.js';
import type { ExactQuoteResolution } from '../source-evidence/source-evidence.js';
import type { SourceDeletionTarget } from '../data-lifecycle/data-lifecycle.js';
import {
  CognitionModelCallAborted,
  CognitionModelPermanentFailure,
  CognitionModelTransientFailure,
  type CognitionModelPort,
  type CognitionModelRequest,
  type CognitionModelSpanRole,
} from './cognition-model-port.js';
import {
  COGNITION_EXPLICIT_COMMAND_PRIORITY,
  COGNITION_PROCESSOR_VERSION,
  COGNITION_TERMINAL_STATES,
  CognitionCommandInvalid,
  CognitionOperationNotAvailable,
  CognitionStateCorrupt,
  CognitionSubmitRequestSchema,
  CognitionWorkInvariantViolation,
  ENABLED_EXPLICIT_COMMAND_KINDS,
  SOURCE_ROLE_ALLOWED_TYPES,
  TERMINAL_STATE_TO_FINAL_RESULT,
  TYPE_ALLOWED_INFLUENCE,
  cognitionProposalIdentity,
  normalizeStatementText,
  type CognitionChannel,
  type CognitionCommandKind,
  type CognitionCommandView,
  type CognitionOperationState,
  type CognitionPermissionSnapshot,
  type CognitionSubmitReceipt,
  type CognitionTargetSpanRef,
  type ExplicitCommandResult,
} from './cognition-contract.js';
import type { AllowedInfluence, CognitionType } from './cognition-model-port.js';
import type { ProcessingLocation } from '../data-lifecycle/data-lifecycle-contract.js';
import type { EffectiveCognitionScope, CognitionTargetHint, CognitionTriggerKind } from './cognition-contract.js';

// ---------------------------------------------------------------------------
// Cognition persistence seam: record shapes and the repository interface.
// Implementations may only mutate cg_* state.
// ---------------------------------------------------------------------------

export interface CognitionTriggerInsert {
  readonly triggerId: string;
  readonly kind: CognitionTriggerKind;
  readonly sourceRevisionId: string | null;
  readonly observedDeletionGeneration: number;
  readonly processorVersion: string;
  readonly priority: number;
  readonly createdAtMs: number;
}

export interface CognitionOperationInsert {
  readonly operationId: string;
  readonly triggerId: string;
  readonly state: CognitionOperationState;
  readonly inputDigest: string;
  readonly permissionSnapshot: CognitionPermissionSnapshot | null;
  readonly interpretationRounds: number;
  readonly retryCount: number;
  readonly nextRunAtMs: number | null;
  readonly waitingDeadlineMs: number | null;
  readonly lastErrorCode: string | null;
  readonly claimToken: string | null;
  readonly claimedAtMs: number | null;
  readonly leaseUntilMs: number | null;
  readonly resultRevisionId: string | null;
  readonly failureCode: string | null;
  readonly createdAtMs: number;
  readonly updatedAtMs: number;
  readonly terminalAtMs: number | null;
}

export interface CognitionExplicitCommandInsert {
  readonly commandId: string;
  readonly operationId: string;
  readonly channel: CognitionChannel;
  readonly kind: CognitionCommandKind;
  readonly commandText: string;
  readonly projectId: string | null;
  readonly callerIdempotencyKey: string;
  readonly agentRegistrationId: string | null;
  readonly targetHint: CognitionTargetHint | null;
  readonly finalResult: ExplicitCommandResult | null;
  readonly finalCognitionId: string | null;
  readonly finalDetailCode: string | null;
  readonly notificationDeliveredAtMs: number | null;
  readonly createdAtMs: number;
  readonly finalizedAtMs: number | null;
}

/** The operation row joined with its trigger facts. */
export interface CognitionOperationRecord {
  readonly operationId: string;
  readonly triggerId: string;
  readonly state: CognitionOperationState;
  readonly inputDigest: string;
  readonly permissionSnapshot: CognitionPermissionSnapshot | null;
  readonly interpretationRounds: number;
  readonly retryCount: number;
  readonly nextRunAtMs: number | null;
  readonly waitingDeadlineMs: number | null;
  readonly lastErrorCode: string | null;
  readonly claimToken: string | null;
  readonly claimedAtMs: number | null;
  readonly leaseUntilMs: number | null;
  readonly resultRevisionId: string | null;
  readonly failureCode: string | null;
  readonly createdAtMs: number;
  readonly updatedAtMs: number;
  readonly terminalAtMs: number | null;
  readonly triggerKind: CognitionTriggerKind;
  readonly sourceRevisionId: string | null;
  readonly targetSpanRefs: readonly CognitionTargetSpanRef[];
  readonly contextSpanRefs: readonly CognitionTargetSpanRef[];
  readonly observedDeletionGeneration: number;
  readonly processorVersion: string;
  readonly priority: number;
}

export interface CognitionCommandRecord {
  readonly commandId: string;
  readonly operationId: string;
  readonly channel: CognitionChannel;
  readonly kind: CognitionCommandKind;
  readonly commandText: string;
  readonly projectId: string | null;
  readonly callerIdempotencyKey: string;
  readonly agentRegistrationId: string | null;
  readonly targetHint: CognitionTargetHint | null;
  readonly finalResult: ExplicitCommandResult | null;
  readonly finalCognitionId: string | null;
  readonly finalDetailCode: string | null;
  readonly notificationDeliveredAtMs: number | null;
  readonly createdAtMs: number;
  readonly finalizedAtMs: number | null;
}

export interface CognitionOperationClaim {
  readonly operationId: string;
  readonly claimToken: string;
  readonly claimedAtMs: number;
  readonly leaseUntilMs: number;
}

export interface CognitionOperationTransition {
  readonly state: CognitionOperationState;
  readonly permissionSnapshot?: CognitionPermissionSnapshot | null;
  readonly interpretationRounds?: number;
  readonly retryCount?: number;
  readonly nextRunAtMs?: number | null;
  readonly waitingDeadlineMs?: number | null;
  readonly lastErrorCode?: string | null;
  readonly resultRevisionId?: string | null;
  readonly failureCode?: string | null;
  readonly terminalAtMs?: number | null;
  /** Release the held claim (terminal or re-queued); the lease fields clear. */
  readonly releaseClaim?: boolean;
}

export interface CognitionCommandFinalization {
  readonly finalResult: ExplicitCommandResult;
  readonly finalCognitionId: string | null;
  readonly finalDetailCode: string | null;
  readonly finalizedAtMs: number;
}

export interface CognitionModelCallInsert {
  readonly modelCallId: string;
  readonly operationId: string;
  readonly roundNo: number;
  readonly httpAttempts: number;
  readonly repairUsed: number;
  readonly latencyMs: number;
  readonly status: 'SUCCEEDED' | 'TRANSIENT_FAILURE' | 'PERMANENT_FAILURE' | 'ABORTED';
  readonly errorCode: string | null;
  readonly createdAtMs: number;
}

export interface CognitionInterpretationInsert {
  readonly interpretationId: string;
  readonly operationId: string;
  readonly modelCallId: string;
  readonly roundNo: number;
  readonly statement: string;
  readonly proposedType: CognitionType;
  readonly proposedScope: 'TASK_LOCAL' | 'PROJECT' | 'PROJECT_AGENT' | 'USER_GLOBAL';
  readonly proposedAllowedInfluence: readonly AllowedInfluence[];
  readonly persistence: 'DURABLE' | 'TASK_LOCAL';
  readonly temporalValidity: 'STANDING';
  readonly uncertainty: 'LOW' | 'MEDIUM' | 'HIGH';
  readonly targetSpanIds: readonly string[];
  readonly sourceRevisionIds: readonly string[];
  readonly createdAtMs: number;
}

export type CognitionInterpretationRecord = CognitionInterpretationInsert;

export interface CognitionProposalInsert {
  readonly proposalId: string;
  readonly proposalIdentity: string;
  readonly operationId: string;
  readonly canonicalStatement: string;
  readonly statementDigest: string;
  readonly type: CognitionType;
  readonly effectiveScope: EffectiveCognitionScope;
  readonly scopeProjectId: string;
  readonly scopeAgentRegistrationId: string | null;
  readonly effectiveAllowedInfluence: readonly AllowedInfluence[];
  readonly temporalValidity: 'STANDING';
  readonly disposition: 'COMMITTED' | 'NO_CHANGE_IDEMPOTENT' | 'DEFERRED';
  readonly cognitionId: string | null;
  readonly createdAtMs: number;
}

export type CognitionProposalRecord = CognitionProposalInsert;

/** The one canonical commit: cognition + first revision + evidence links. */
export interface CognitionCommitInsert {
  readonly cognitionId: string;
  readonly revisionId: string;
  readonly statement: string;
  readonly type: CognitionType;
  readonly effectiveScope: EffectiveCognitionScope;
  readonly scopeProjectId: string;
  readonly scopeAgentRegistrationId: string | null;
  readonly allowedInfluence: readonly AllowedInfluence[];
  readonly temporalValidity: 'STANDING';
  readonly uncertainty: 'LOW' | 'MEDIUM' | 'HIGH';
  readonly assertion: 'USER_CONFIRMED' | 'AUTO_DERIVED' | 'SOURCE_ASSERTED_UNVERIFIED';
  readonly createdByOperationId: string;
  readonly basisSpanRefs: readonly (CognitionTargetSpanRef & { readonly ordinal: number })[];
  readonly createdAtMs: number;
}

export interface CognitionRepository {
  /** Runs the callback inside one database transaction. */
  transact<T>(operation: () => T): T;
  insertTrigger(record: CognitionTriggerInsert): void;
  insertOperation(record: CognitionOperationInsert): void;
  insertExplicitCommand(record: CognitionExplicitCommandInsert): void;
  getOperation(operationId: string): CognitionOperationRecord | null;
  findCommandByIdempotency(
    channel: CognitionChannel,
    callerIdempotencyKey: string,
  ): CognitionCommandRecord | null;
  findCommandByOperationId(operationId: string): CognitionCommandRecord | null;
  findCommandById(commandId: string): CognitionCommandRecord | null;
  /** Persists the resolved target span refs and the barrier observation. */
  updateTriggerTargetRefs(
    triggerId: string,
    sourceRevisionId: string | null,
    targetSpanRefs: readonly CognitionTargetSpanRef[],
    contextSpanRefs: readonly CognitionTargetSpanRef[] | null,
    observedDeletionGeneration: number,
  ): void;
  claimDue(nowMs: number, limit: number, leaseMs: number): CognitionOperationClaim[];
  claimSpecific(operationId: string, leaseMs: number): CognitionOperationClaim | null;
  renewClaim(operationId: string, claimToken: string, leaseUntilMs: number): boolean;
  /** Restart-only recovery; interpreting becomes retry_pending for a redrive. */
  recoverExpiredClaims(nowMs: number, errorCode: string): number;
  /** CAS on the held claim token; false means the claim is no longer held. */
  transitionOperation(
    operationId: string,
    claimToken: string,
    transition: CognitionOperationTransition,
  ): boolean;
  /** CAS on "not yet final": the first final answer wins. */
  finalizeCommand(commandId: string, finalization: CognitionCommandFinalization): boolean;
  finalizeCommandForOperation(
    operationId: string,
    finalization: CognitionCommandFinalization,
  ): boolean;
  markCommandNotificationDelivered(commandId: string, deliveredAtMs: number): boolean;
  /** Non-terminal operations with their resolved target refs (delete sweep). */
  listNonTerminalOperationTargets(): Array<{
    operationId: string;
    targetSpanRefs: readonly CognitionTargetSpanRef[];
  }>;
  /** Delete sweep: discard a non-terminal operation and clear any live claim. */
  discardOperationForDeletedSource(operationId: string, terminalAtMs: number): boolean;
  insertModelCall(record: CognitionModelCallInsert): void;
  insertInterpretation(record: CognitionInterpretationInsert): void;
  listInterpretations(operationId: string): CognitionInterpretationRecord[];
  findProposalByIdentity(proposalIdentity: string): CognitionProposalRecord | null;
  insertProposal(record: CognitionProposalInsert): void;
  /** Cognition head + first revision + BASIS evidence links in one call. */
  insertCognitionWithFirstRevision(record: CognitionCommitInsert): void;
}

/** The narrow Evidence read the Cognition owner may use. */
export interface CognitionEvidencePort {
  read(request: EvidenceReadRequest): EvidenceBundle;
  resolveExactQuote(input: { projectId: string; quote: string }): ExactQuoteResolution;
  findSourceDeletionTarget(sourceId: string): SourceDeletionTarget | null;
}

/** The narrow eligibility/barrier read the Cognition owner may use. */
export interface CognitionEligibilityPort {
  checkEligibility(request: DataEligibilityRequest): DataEligibility;
  deletionBarrierFor(
    targetType: string,
    targetKey: string,
  ): { generation: number; sourceGeneration: number } | null;
}

/** The resolved active model for one interpretation round. */
export interface CognitionModelResolution {
  readonly adapter: CognitionModelPort;
  readonly profileId: string;
  readonly profileGeneration: number;
  readonly processingLocation: ProcessingLocation;
}

export interface CognitionTerminalFailure {
  readonly operationId: string;
  readonly errorCode: string;
  readonly attempts: number;
}

// ---------------------------------------------------------------------------
// CognitionConfiguration: the four F1-05 typed keys (implementation plan §9.5)
// ---------------------------------------------------------------------------

export const COGNITION_INTERPRETATION_MAX_ROUNDS_KEY = 'cognition.interpretation.max_rounds';
export const COGNITION_MODEL_TOTAL_ATTEMPTS_KEY = 'cognition.model.total_attempts';
export const COGNITION_MODEL_STRUCTURED_REPAIR_KEY = 'cognition.model.structured_repair';
export const COGNITION_MODEL_CONCURRENCY_KEY = 'cognition.model.concurrency';

const COGNITION_CONFIGURATION_KEYS = {
  [COGNITION_INTERPRETATION_MAX_ROUNDS_KEY]: { defaultValue: 3, hardMinimum: 1, hardMaximum: 3 },
  [COGNITION_MODEL_TOTAL_ATTEMPTS_KEY]: { defaultValue: 3, hardMinimum: 1, hardMaximum: 3 },
  [COGNITION_MODEL_STRUCTURED_REPAIR_KEY]: { defaultValue: 1, hardMinimum: 0, hardMaximum: 1 },
  [COGNITION_MODEL_CONCURRENCY_KEY]: { defaultValue: 1, hardMinimum: 1, hardMaximum: 1 },
} as const;

export type CognitionConfigurationKey = keyof typeof COGNITION_CONFIGURATION_KEYS;
export const COGNITION_CONFIGURATION_KEY_LIST = Object.keys(
  COGNITION_CONFIGURATION_KEYS,
) as readonly CognitionConfigurationKey[];

export function cognitionConfigurationKeyBounds(key: CognitionConfigurationKey): {
  defaultValue: number;
  hardMinimum: number;
  hardMaximum: number;
} {
  return COGNITION_CONFIGURATION_KEYS[key];
}

export interface CognitionConfigurationView {
  readonly savedValue: number | null;
  readonly effectiveValue: number;
  readonly revision: number;
  readonly updatedAtMs: number | null;
}

export class CognitionConfigurationStoreMissing extends Error {
  readonly code = 'COGNITION_CONFIGURATION_STORE_MISSING';

  constructor() {
    super('The typed configuration store is not wired for the cognition owner');
    this.name = 'CognitionConfigurationStoreMissing';
  }
}

/**
 * The owning typed commands of the four F1-05 cognition.* keys (owner
 * Cognition / NEXT_OPERATION, and the MODEL runner for concurrency). Only
 * the four registered keys are accepted; there is no generic setter.
 */
export class CognitionConfiguration {
  constructor(private readonly configurationStore: ConfigurationStore | null = null) {}

  view(key: CognitionConfigurationKey): CognitionConfigurationView {
    const store = this.requireStore();
    const bounds = COGNITION_CONFIGURATION_KEYS[key];
    const saved = store.readValue(key);
    if (saved === null) {
      return {
        savedValue: null,
        effectiveValue: bounds.defaultValue,
        revision: 0,
        updatedAtMs: null,
      };
    }
    const parsed: unknown = JSON.parse(saved.valueJson);
    if (parsed === null) {
      return {
        savedValue: null,
        effectiveValue: bounds.defaultValue,
        revision: saved.revision,
        updatedAtMs: saved.updatedAtMs,
      };
    }
    if (!Number.isInteger(parsed)) {
      throw new ConfigurationValueInvalid(key, 'stored value is not an integer');
    }
    return {
      savedValue: parsed as number,
      effectiveValue: parsed as number,
      revision: saved.revision,
      updatedAtMs: saved.updatedAtMs,
    };
  }

  /** The effective value consumed by the next operation (NEXT_OPERATION). */
  effective(key: CognitionConfigurationKey): number {
    return this.view(key).effectiveValue;
  }

  /** Owner typed command: validates the hard range and persists with a CAS. */
  configure(key: CognitionConfigurationKey, value: number, expectedRevision: number): number {
    const bounds = COGNITION_CONFIGURATION_KEYS[key];
    if (
      !Number.isInteger(value) ||
      value < bounds.hardMinimum ||
      value > bounds.hardMaximum
    ) {
      throw new ConfigurationValueInvalid(
        key,
        `integer ${bounds.hardMinimum}-${bounds.hardMaximum} required`,
      );
    }
    return this.requireStore().saveValue({
      key,
      valueJson: JSON.stringify(value),
      expectedRevision,
      applyMode: 'NEXT_OPERATION',
    });
  }

  /** Owner typed command: removes the override so the default applies again. */
  reset(key: CognitionConfigurationKey, expectedRevision: number): number {
    return this.requireStore().resetValue({ key, expectedRevision, applyMode: 'NEXT_OPERATION' });
  }

  /** Content-free rejected receipt for a failed attempt. */
  recordRejected(key: CognitionConfigurationKey, expectedRevision: number): void {
    this.requireStore().recordRejectedRevision({
      key,
      expectedRevision,
      applyMode: 'NEXT_OPERATION',
    });
  }

  /** Content-free revision history of one registered key. */
  history(key: CognitionConfigurationKey) {
    return this.requireStore().listRevisions(key);
  }

  private requireStore(): ConfigurationStore {
    if (this.configurationStore === null) {
      throw new CognitionConfigurationStoreMissing();
    }
    return this.configurationStore;
  }
}

// ---------------------------------------------------------------------------
// Cognition: the explicit command pipeline and the MODEL lane owner
// ---------------------------------------------------------------------------

export interface CognitionDependencies {
  repository: CognitionRepository;
  sourceEvidence: CognitionEvidencePort;
  dataLifecycle: CognitionEligibilityPort;
  modelResolver: () => Promise<CognitionModelResolution | null>;
  configuration: CognitionConfiguration;
  userId: () => string;
  modelTimeoutMs: () => number;
  evidenceWaitMaxMs: () => number;
  retryPolicy: DeletionRetryPolicy;
  claimLeaseMs: number;
  onTerminalFailure?: ((failure: CognitionTerminalFailure) => void) | undefined;
}

/** Hard guard against an impossible state loop inside one drive pass. */
const DRIVE_PASS_STATE_GUARD = 8;

type TerminalFinalization = {
  readonly state: CognitionOperationState & (typeof COGNITION_TERMINAL_STATES)[number];
  readonly finalResult: ExplicitCommandResult;
  readonly detailCode: string | null;
  readonly cognitionId?: string | null;
  readonly resultRevisionId?: string | null;
};

/**
 * Cognition (detailed design §9, implementation plan §11 F1-05): the single
 * owner of cg_* truth. Browser, Codex MCP and (F1-06) the Hook-detected
 * explicit intent all enter through `submit`; the MODEL lane claims
 * cg_operations, and the delete-barrier participant discards in-flight work
 * of a deleted source. The model call never holds a SQLite transaction; the
 * commit transaction re-checks evidence, the deletion barrier, the frozen
 * permission snapshot, the proposal identity and the expected head.
 */
export class Cognition implements OwnerWorkParticipant {
  readonly participantId = 'cognition';
  readonly lane = 'MODEL' as const;

  constructor(private readonly dependencies: CognitionDependencies) {}

  // ---- submit / status (the unified entry) ----

  /**
   * The one explicit-command entry. Idempotent per (channel, caller key);
   * the command, trigger and MODEL operation commit in one transaction —
   * that commit is the owner-work handoff, there is no outbox second table.
   * Manually constructed CORRECT/FORGET/CHANGE_SCOPE are rejected before any
   * write with OPERATION_NOT_AVAILABLE.
   */
  submit(rawRequest: unknown): CognitionSubmitReceipt {
    const parsed = CognitionSubmitRequestSchema.safeParse(rawRequest);
    if (!parsed.success) {
      throw new CognitionCommandInvalid(
        parsed.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`).join('; '),
      );
    }
    const input = parsed.data;
    if (!ENABLED_EXPLICIT_COMMAND_KINDS.includes(input.kind as never)) {
      throw new CognitionOperationNotAvailable(input.kind);
    }
    return this.dependencies.repository.transact(() => {
      const existing = this.dependencies.repository.findCommandByIdempotency(
        input.channel,
        input.callerIdempotencyKey,
      );
      if (existing !== null) {
        return {
          commandId: existing.commandId,
          operationId: existing.operationId,
          replayed: true,
        };
      }
      const now = Date.now();
      const triggerId = randomUUID();
      const operationId = randomUUID();
      const commandId = randomUUID();
      this.dependencies.repository.insertTrigger({
        triggerId,
        kind: 'EXPLICIT_COMMAND',
        sourceRevisionId: null,
        observedDeletionGeneration: 0,
        processorVersion: COGNITION_PROCESSOR_VERSION,
        priority: COGNITION_EXPLICIT_COMMAND_PRIORITY,
        createdAtMs: now,
      });
      this.dependencies.repository.insertOperation({
        operationId,
        triggerId,
        state: 'received',
        inputDigest: `sha256:${createHash('sha256')
          .update(
            JSON.stringify({
              kind: input.kind,
              commandText: normalizeStatementText(input.commandText),
              projectId: input.projectId,
              targetHint: input.targetHint,
            }),
            'utf8',
          )
          .digest('hex')}`,
        permissionSnapshot: null,
        interpretationRounds: 0,
        retryCount: 0,
        nextRunAtMs: now,
        waitingDeadlineMs: null,
        lastErrorCode: null,
        claimToken: null,
        claimedAtMs: null,
        leaseUntilMs: null,
        resultRevisionId: null,
        failureCode: null,
        createdAtMs: now,
        updatedAtMs: now,
        terminalAtMs: null,
      });
      this.dependencies.repository.insertExplicitCommand({
        commandId,
        operationId,
        channel: input.channel,
        kind: input.kind,
        commandText: input.commandText,
        projectId: input.projectId,
        callerIdempotencyKey: input.callerIdempotencyKey,
        agentRegistrationId: input.agentRegistrationId,
        targetHint: input.targetHint,
        finalResult: null,
        finalCognitionId: null,
        finalDetailCode: null,
        notificationDeliveredAtMs: null,
        createdAtMs: now,
        finalizedAtMs: null,
      });
      return { commandId, operationId, replayed: false };
    });
  }

  /** The content-free status projection of one command + its operation. */
  commandView(operationId: string): CognitionCommandView | null {
    const command = this.dependencies.repository.findCommandByOperationId(operationId);
    if (command === null) {
      return null;
    }
    const operation = this.dependencies.repository.getOperation(operationId);
    if (operation === null) {
      throw new CognitionStateCorrupt();
    }
    return {
      commandId: command.commandId,
      operationId: command.operationId,
      channel: command.channel,
      kind: command.kind,
      state: operation.state,
      projectId: command.projectId,
      finalResult: command.finalResult,
      finalCognitionId: command.finalCognitionId,
      finalDetailCode: command.finalDetailCode,
      notificationDelivered: command.notificationDeliveredAtMs !== null,
      createdAtMs: command.createdAtMs,
      finalizedAtMs: command.finalizedAtMs,
    };
  }

  /** The one-time notification projection: true only for the first delivery. */
  markNotificationDelivered(commandId: string): boolean {
    return this.dependencies.repository.markCommandNotificationDelivered(commandId, Date.now());
  }

  /** Narrow status-scoping read: which Agent registration owns this command. */
  commandAgentRegistrationId(commandId: string): string | null {
    return (
      this.dependencies.repository.findCommandById(commandId)?.agentRegistrationId ?? null
    );
  }

  // ---- OwnerWorkParticipant (MODEL lane) ----

  claimDue(nowMs: number, limit: number): readonly OwnerWorkClaim[] {
    return this.dependencies.repository
      .claimDue(nowMs, limit, this.dependencies.claimLeaseMs)
      .map((claimed) => ({
        ownerId: this.participantId,
        workId: claimed.operationId,
        claimToken: claimed.claimToken,
        leaseUntilMs: claimed.leaseUntilMs,
        deadlineMs: claimed.leaseUntilMs,
      }));
  }

  /** The interactive-drive claim seam (same CAS as the lane claim). */
  claimSpecific(operationId: string): OwnerWorkClaim | null {
    const claimed = this.dependencies.repository.claimSpecific(
      operationId,
      this.dependencies.claimLeaseMs,
    );
    if (claimed === null) {
      return null;
    }
    return {
      ownerId: this.participantId,
      workId: claimed.operationId,
      claimToken: claimed.claimToken,
      leaseUntilMs: claimed.leaseUntilMs,
      deadlineMs: claimed.leaseUntilMs,
    };
  }

  /**
   * The bounded interactive wait behind every submit entry point (detailed
   * design §10.2): drive the operation through the same claim/execute path
   * the MODEL lane uses until it reaches its final result or the budget is
   * spent — never a transport shortcut that answers "saved" early. Whatever
   * remains is picked up later by the lane.
   */
  async driveInteractive(operationId: string, deadlineMs: number): Promise<void> {
    for (;;) {
      const view = this.commandView(operationId);
      if (view === null || view.finalResult !== null || Date.now() >= deadlineMs) {
        return;
      }
      const claim = this.claimSpecific(operationId);
      if (claim === null) {
        return;
      }
      const signal = AbortSignal.timeout(Math.max(1, deadlineMs - Date.now()));
      await this.executeClaim(claim, signal);
    }
  }

  renewClaim(claim: OwnerWorkClaim, leaseUntilMs: number): boolean {
    return this.dependencies.repository.renewClaim(claim.workId, claim.claimToken, leaseUntilMs);
  }

  async executeClaim(claim: OwnerWorkClaim, signal: AbortSignal): Promise<void> {
    const held = this.dependencies.repository.getOperation(claim.workId);
    if (
      held === null ||
      held.claimToken !== claim.claimToken ||
      COGNITION_TERMINAL_STATES.includes(held.state as never)
    ) {
      throw new CognitionWorkInvariantViolation(claim.workId);
    }
    await this.driveClaimed(claim, signal);
    const after = this.dependencies.repository.getOperation(claim.workId);
    if (after !== null && after.claimToken === claim.claimToken) {
      // A successful pass must have released the claim (terminal or re-queued).
      throw new CognitionWorkInvariantViolation(claim.workId);
    }
  }

  failClaim(claim: OwnerWorkClaim, failure: OwnerWorkFailure): void {
    const row = this.dependencies.repository.getOperation(claim.workId);
    if (row === null) {
      throw new CognitionWorkInvariantViolation(claim.workId);
    }
    if (row.claimToken !== claim.claimToken) {
      // The owner itself already transitioned the row (a terminal state or a
      // fresh claim): this stale failure must never touch another claim.
      if (COGNITION_TERMINAL_STATES.includes(row.state as never) || row.claimToken !== null) {
        return;
      }
      throw new CognitionWorkInvariantViolation(claim.workId);
    }
    const attempts = row.retryCount + 1;
    if (attempts >= this.dependencies.retryPolicy.maxAttempts) {
      this.terminate(row, claim.claimToken, {
        state: 'failed',
        finalResult: 'FAILED',
        detailCode: failure.errorCode,
      });
      this.dependencies.onTerminalFailure?.({
        operationId: row.operationId,
        errorCode: failure.errorCode,
        attempts,
      });
      return;
    }
    this.dependencies.repository.transitionOperation(row.operationId, claim.claimToken, {
      state: 'retry_pending',
      retryCount: attempts,
      nextRunAtMs: Date.now() + this.dependencies.retryPolicy.delayMs(attempts, row.operationId),
      lastErrorCode: failure.errorCode,
      releaseClaim: true,
    });
  }

  /** Restart-only recovery: expired leases become claimable again. */
  recoverExpiredClaims(nowMs: number): number {
    return this.dependencies.repository.recoverExpiredClaims(
      nowMs,
      'COGNITION_OPERATION_LEASE_EXPIRED',
    );
  }

  // ---- LifecycleParticipant (delete barrier sweep) ----

  /**
   * F1-05 sweeps SOURCE_ID deletes: every non-terminal operation whose
   * target evidence belongs to the deleted source is discarded and its
   * command finalized REFUSED. The barrier also rechecks at commit time, so
   * a delete landing mid-model-call can never be committed.
   */
  supports(operation: LifecycleOperation): boolean {
    return (
      operation.operationKind === 'DELETE_SOURCE' && operation.targetIdentityKind === 'SOURCE_ID'
    );
  }

  apply(operation: LifecycleOperation): Promise<ParticipantResult> {
    if (!this.supports(operation) || operation.targetIdentityKind !== 'SOURCE_ID') {
      throw new CognitionStateCorrupt();
    }
    const sourceId = operation.sourceId;
    const now = Date.now();
    const affected = this.dependencies.repository
      .listNonTerminalOperationTargets()
      .filter((entry) => entry.targetSpanRefs.some((ref) => ref.sourceId === sourceId))
      .map((entry) => entry.operationId);
    for (const operationId of affected) {
      this.dependencies.repository.discardOperationForDeletedSource(operationId, now);
      this.dependencies.repository.finalizeCommandForOperation(operationId, {
        finalResult: 'REFUSED',
        finalCognitionId: null,
        finalDetailCode: 'DISCARDED_DELETED_GENERATION',
        finalizedAtMs: now,
      });
    }
    return Promise.resolve({ outcome: 'APPLIED' });
  }

  // ---- The state machine drive ----

  private async driveClaimed(claim: OwnerWorkClaim, signal: AbortSignal): Promise<void> {
    for (let guard = 0; guard < DRIVE_PASS_STATE_GUARD; guard += 1) {
      const current = this.dependencies.repository.getOperation(claim.workId);
      if (current === null || current.claimToken !== claim.claimToken) {
        return;
      }
      switch (current.state) {
        case 'received':
        case 'waiting_for_evidence':
          this.resolveTargetPhase(claim.claimToken, current);
          continue;
        case 'target_resolved':
        case 'retry_pending':
          await this.interpretPhase(claim, current, signal);
          continue;
        case 'applying':
          this.applyPhase(claim.claimToken, current);
          continue;
        default:
          return;
      }
    }
    throw new CognitionWorkInvariantViolation(claim.workId);
  }

  /** received / waiting_for_evidence → target_resolved | waiting | needs_target | needs_scope. */
  private resolveTargetPhase(
    claimToken: string,
    operation: CognitionOperationRecord,
  ): void {
    const command = this.requireCommand(operation.operationId);
    const terminateAs = (
      state: 'needs_target' | 'needs_scope' | 'discarded_deleted_generation',
      detailCode: string,
    ): void => {
      this.terminate(operation, claimToken, {
        state,
        finalResult: TERMINAL_STATE_TO_FINAL_RESULT[state],
        detailCode,
      });
    };
    if (command.projectId === null) {
      // Even the narrowest safe scope is indeterminate without a Project.
      terminateAs('needs_scope', 'PROJECT_UNRESOLVED');
      return;
    }
    const waitOrTimeout = (detailCode: string): void => {
      const now = Date.now();
      const deadline = operation.createdAtMs + this.dependencies.evidenceWaitMaxMs();
      if (now >= deadline) {
        terminateAs('needs_target', detailCode);
        return;
      }
      this.dependencies.repository.transitionOperation(operation.operationId, claimToken, {
        state: 'waiting_for_evidence',
        nextRunAtMs: now + this.dependencies.retryPolicy.delayMs(1, operation.operationId),
        waitingDeadlineMs: deadline,
        lastErrorCode: null,
        releaseClaim: true,
      });
    };
    const resolveTo = (refs: readonly CognitionTargetSpanRef[]): void => {
      // The barrier observation was frozen at submit: any barrier — older
      // than the command or landing right now — refuses the work instead of
      // resurrecting deleted content into a cognition.
      if (this.deletionBarrierTripped(refs, operation.observedDeletionGeneration)) {
        terminateAs('discarded_deleted_generation', 'DISCARDED_DELETED_GENERATION');
        return;
      }
      this.dependencies.repository.transact(() => {
        this.dependencies.repository.updateTriggerTargetRefs(
          operation.triggerId,
          refs[0]?.sourceRevisionId ?? null,
          refs,
          null,
          operation.observedDeletionGeneration,
        );
        this.dependencies.repository.transitionOperation(operation.operationId, claimToken, {
          state: 'target_resolved',
          nextRunAtMs: null,
          waitingDeadlineMs: null,
          lastErrorCode: null,
        });
      });
    };
    const hint = command.targetHint;
    if (hint === null) {
      terminateAs('needs_target', 'TARGET_HINT_MISSING');
      return;
    }
    if (hint.kind === 'EVIDENCE_REFS') {
      const bundle = this.dependencies.sourceEvidence.read({
        mode: 'EXACT_SPANS',
        projectId: command.projectId,
        purpose: 'EXPLICIT_COMMAND',
        evidenceSpanIds: hint.evidenceSpanIds,
      });
      if (bundle.spans.length !== hint.evidenceSpanIds.length) {
        waitOrTimeout('TARGET_EVIDENCE_REF_NOT_FOUND');
        return;
      }
      if (bundle.spans.some((span) => !span.eligibleForCognition || !this.modelRoleFor(span.role))) {
        terminateAs('needs_target', 'TARGET_EVIDENCE_INELIGIBLE');
        return;
      }
      resolveTo(
        bundle.spans.map((span) => ({
          evidenceSpanId: span.evidenceSpanId,
          sourceRevisionId: span.sourceRevisionId,
          sourceId: span.sourceId,
        })),
      );
      return;
    }
    const resolution = this.dependencies.sourceEvidence.resolveExactQuote({
      projectId: command.projectId,
      quote: hint.quote,
    });
    if (resolution.outcome === 'NOT_FOUND') {
      waitOrTimeout('TARGET_QUOTE_NOT_FOUND');
      return;
    }
    if (resolution.outcome === 'AMBIGUOUS') {
      terminateAs('needs_target', 'TARGET_QUOTE_AMBIGUOUS');
      return;
    }
    if (!resolution.span.eligibleForCognition || !this.modelRoleFor(resolution.span.role)) {
      terminateAs('needs_target', 'TARGET_EVIDENCE_INELIGIBLE');
      return;
    }
    resolveTo([
      {
        evidenceSpanId: resolution.span.evidenceSpanId,
        sourceRevisionId: resolution.span.sourceRevisionId,
        sourceId: resolution.span.sourceId,
      },
    ]);
  }

  /** target_resolved / retry_pending → interpreting → applying | retry_pending | terminal. */
  private async interpretPhase(
    claim: OwnerWorkClaim,
    operation: CognitionOperationRecord,
    signal: AbortSignal,
  ): Promise<void> {
    const command = this.requireCommand(operation.operationId);
    if (command.projectId === null) {
      throw new CognitionStateCorrupt();
    }
    const refs = operation.targetSpanRefs;
    if (refs.length === 0) {
      throw new CognitionStateCorrupt();
    }
    const maxRounds = this.dependencies.configuration.effective(
      COGNITION_INTERPRETATION_MAX_ROUNDS_KEY,
    );
    if (operation.interpretationRounds >= maxRounds) {
      this.terminate(operation, claim.claimToken, {
        state: 'failed',
        finalResult: 'FAILED',
        detailCode: 'COGNITION_INTERPRETATION_ROUNDS_EXHAUSTED',
      });
      this.dependencies.onTerminalFailure?.({
        operationId: operation.operationId,
        errorCode: 'COGNITION_INTERPRETATION_ROUNDS_EXHAUSTED',
        attempts: operation.retryCount,
      });
      return;
    }
    // The delete barrier precedes any model call, unconditionally.
    if (this.deletionBarrierTripped(refs, operation.observedDeletionGeneration)) {
      this.terminate(operation, claim.claimToken, {
        state: 'discarded_deleted_generation',
        finalResult: 'REFUSED',
        detailCode: 'DISCARDED_DELETED_GENERATION',
      });
      return;
    }
    const model = await this.dependencies.modelResolver();
    if (model === null) {
      this.terminate(operation, claim.claimToken, {
        state: 'blocked_model_setup',
        finalResult: 'MODEL_SETUP_REQUIRED',
        detailCode: null,
      });
      return;
    }
    // Prospective permission: a started operation keeps its frozen snapshot;
    // a never-started one is re-judged now.
    let snapshot = operation.permissionSnapshot;
    if (snapshot === null) {
      const eligibility = this.dependencies.dataLifecycle.checkEligibility({
        useKind: 'COGNITION_MODEL_PROCESSING',
        scope: {
          userId: this.dependencies.userId(),
          agentRegistrationId: null,
          projectId: command.projectId,
          sourceId: null,
          operationId: null,
          processingLocation: model.processingLocation,
          providerId: model.profileId,
          profileGeneration: model.profileGeneration,
        },
      });
      if (!eligibility.eligible) {
        this.terminate(operation, claim.claimToken, {
          state: 'blocked_permission',
          finalResult: 'MODEL_PERMISSION_REQUIRED',
          detailCode: null,
        });
        return;
      }
      snapshot = {
        generation: eligibility.generation,
        matchedPermissionIds: eligibility.matchedPermissionIds,
        providerId: model.profileId,
        profileGeneration: model.profileGeneration,
        processingLocation: model.processingLocation,
      };
    }
    const round = operation.interpretationRounds + 1;
    const spansBundle = this.dependencies.sourceEvidence.read({
      mode: 'EXACT_SPANS',
      projectId: command.projectId,
      purpose: 'EXPLICIT_COMMAND',
      evidenceSpanIds: refs.map((ref) => ref.evidenceSpanId),
    });
    if (spansBundle.spans.length !== refs.length) {
      throw new CognitionStateCorrupt();
    }
    const request = this.buildModelRequest(command, operation, spansBundle, round);
    this.dependencies.repository.transitionOperation(operation.operationId, claim.claimToken, {
      state: 'interpreting',
      interpretationRounds: round,
      permissionSnapshot: snapshot,
      lastErrorCode: null,
    });
    const startedAtMs = Date.now();
    const deadlineMs = Math.min(claim.leaseUntilMs, startedAtMs + this.dependencies.modelTimeoutMs());
    try {
      const result = await model.adapter.interpret(request, { deadlineMs, signal });
      const latencyMs = Date.now() - startedAtMs;
      const modelCallId = randomUUID();
      // Claim-lost rollback: a delete sweep that landed mid-call wins; the
      // whole post-call write (model call record, interpretations, applying
      // transition) rolls back together.
      this.dependencies.repository.transact(() => {
        const transitioned = this.dependencies.repository.transitionOperation(
          operation.operationId,
          claim.claimToken,
          { state: 'applying' },
        );
        if (!transitioned) {
          throw new ClaimLostDuringModelCall();
        }
        this.dependencies.repository.insertModelCall({
          modelCallId,
          operationId: operation.operationId,
          roundNo: round,
          httpAttempts: result.httpAttempts,
          repairUsed: result.repairsUsed,
          latencyMs,
          status: 'SUCCEEDED',
          errorCode: null,
          createdAtMs: Date.now(),
        });
        for (const interpretation of result.batch.interpretations) {
          this.dependencies.repository.insertInterpretation({
            interpretationId: randomUUID(),
            operationId: operation.operationId,
            modelCallId,
            roundNo: round,
            statement: interpretation.statement,
            proposedType: interpretation.type,
            proposedScope: interpretation.scope,
            proposedAllowedInfluence: [...interpretation.allowedInfluence],
            persistence: interpretation.persistence,
            temporalValidity: 'STANDING',
            uncertainty: interpretation.uncertainty,
            targetSpanIds: [...interpretation.targetSpanIds],
            sourceRevisionIds: [...interpretation.sourceRevisionIds],
            createdAtMs: Date.now(),
          });
        }
      });
    } catch (error) {
      if (error instanceof ClaimLostDuringModelCall) {
        return;
      }
      const latencyMs = Date.now() - startedAtMs;
      if (error instanceof CognitionModelTransientFailure || error instanceof CognitionModelCallAborted) {
        const aborted = error instanceof CognitionModelCallAborted;
        this.dependencies.repository.transact(() => {
          this.dependencies.repository.insertModelCall({
            modelCallId: randomUUID(),
            operationId: operation.operationId,
            roundNo: round,
            httpAttempts: aborted ? 0 : error.attemptsUsed,
            repairUsed: 0,
            latencyMs,
            status: aborted ? 'ABORTED' : 'TRANSIENT_FAILURE',
            errorCode: error.code,
            createdAtMs: Date.now(),
          });
          this.dependencies.repository.transitionOperation(operation.operationId, claim.claimToken, {
            state: 'retry_pending',
            nextRunAtMs:
              Date.now() + this.dependencies.retryPolicy.delayMs(round, operation.operationId),
            lastErrorCode: error.code,
            releaseClaim: true,
          });
        });
        return;
      }
      if (error instanceof CognitionModelPermanentFailure) {
        this.dependencies.repository.transact(() => {
          this.dependencies.repository.insertModelCall({
            modelCallId: randomUUID(),
            operationId: operation.operationId,
            roundNo: round,
            httpAttempts: error.attemptsUsed,
            repairUsed: 0,
            latencyMs,
            status: 'PERMANENT_FAILURE',
            errorCode: error.code,
            createdAtMs: Date.now(),
          });
        });
        this.terminate(operation, claim.claimToken, {
          state: 'failed',
          finalResult: 'FAILED',
          detailCode: error.code,
        });
        this.dependencies.onTerminalFailure?.({
          operationId: operation.operationId,
          errorCode: error.code,
          attempts: operation.retryCount,
        });
        return;
      }
      throw error;
    }
  }

  /** applying → completed | discarded | failed (the commit transaction). */
  private applyPhase(claimToken: string, operation: CognitionOperationRecord): void {
    const command = this.requireCommand(operation.operationId);
    if (command.projectId === null) {
      throw new CognitionStateCorrupt();
    }
    const refs = operation.targetSpanRefs;
    const refsById = new Map(refs.map((ref) => [ref.evidenceSpanId, ref]));
    const rounds = this.dependencies.repository.listInterpretations(operation.operationId);
    const latestRound = Math.max(...rounds.map((entry) => entry.roundNo));
    const interpretations = rounds.filter((entry) => entry.roundNo === latestRound);
    if (interpretations.length === 0) {
      throw new CognitionStateCorrupt();
    }
    const spanRoles = new Map(
      this.dependencies.sourceEvidence
        .read({
          mode: 'EXACT_SPANS',
          projectId: command.projectId,
          purpose: 'EXPLICIT_COMMAND',
          evidenceSpanIds: refs.map((ref) => ref.evidenceSpanId),
        })
        .spans.map((span) => [span.evidenceSpanId, span.role] as const),
    );

    interface Admitted {
      readonly interpretation: CognitionInterpretationRecord;
      readonly citedSpanIds: readonly string[];
      readonly citedRevisionIds: readonly string[];
      readonly influence: readonly AllowedInfluence[];
      readonly effectiveScope: 'PROJECT' | 'PROJECT_AGENT';
      readonly scopeAgentRegistrationId: string | null;
      readonly narrowed: boolean;
    }
    const admitted: Admitted[] = [];
    let skippedTaskLocal = 0;
    let skippedUncertain = 0;
    let skippedCapped = 0;
    for (const interpretation of interpretations) {
      if (interpretation.persistence !== 'DURABLE' || interpretation.proposedScope === 'TASK_LOCAL') {
        skippedTaskLocal += 1;
        continue;
      }
      if (interpretation.uncertainty !== 'LOW') {
        skippedUncertain += 1;
        continue;
      }
      const cited = interpretation.targetSpanIds.filter((spanId) => refsById.has(spanId));
      if (cited.length !== interpretation.targetSpanIds.length) {
        throw new CognitionStateCorrupt();
      }
      const citedRoles = new Set(
        cited.map((spanId) => {
          const role = spanRoles.get(spanId);
          if (role === undefined) {
            throw new CognitionStateCorrupt();
          }
          return role;
        }),
      );
      if (
        ![...citedRoles].every((role) => SOURCE_ROLE_ALLOWED_TYPES[role].includes(interpretation.proposedType))
      ) {
        skippedCapped += 1;
        continue;
      }
      const influence = interpretation.proposedAllowedInfluence.filter((entry) =>
        TYPE_ALLOWED_INFLUENCE[interpretation.proposedType].includes(entry),
      );
      if (influence.length === 0) {
        skippedCapped += 1;
        continue;
      }
      // The F1-05 scope ceiling: USER_GLOBAL narrows to PROJECT (explicit
      // expansion lands with AuthorizedScopeChange in a later slice), and a
      // browser command has no Agent for PROJECT_AGENT.
      if (interpretation.proposedScope === 'USER_GLOBAL') {
        admitted.push({
          interpretation,
          citedSpanIds: cited,
          citedRevisionIds: [...new Set(cited.map((spanId) => refsById.get(spanId)?.sourceRevisionId ?? ''))],
          influence,
          effectiveScope: 'PROJECT',
          scopeAgentRegistrationId: null,
          narrowed: true,
        });
        continue;
      }
      if (interpretation.proposedScope === 'PROJECT_AGENT' && command.agentRegistrationId !== null) {
        admitted.push({
          interpretation,
          citedSpanIds: cited,
          citedRevisionIds: [...new Set(cited.map((spanId) => refsById.get(spanId)?.sourceRevisionId ?? ''))],
          influence,
          effectiveScope: 'PROJECT_AGENT',
          scopeAgentRegistrationId: command.agentRegistrationId,
          narrowed: false,
        });
        continue;
      }
      admitted.push({
        interpretation,
        citedSpanIds: cited,
        citedRevisionIds: [...new Set(cited.map((spanId) => refsById.get(spanId)?.sourceRevisionId ?? ''))],
        influence,
        effectiveScope: 'PROJECT',
        scopeAgentRegistrationId: null,
        narrowed: interpretation.proposedScope !== 'PROJECT',
      });
    }
    if (admitted.length === 0) {
      if (skippedTaskLocal > 0 && skippedUncertain === 0 && skippedCapped === 0) {
        this.terminate(operation, claimToken, {
          state: 'completed',
          finalResult: 'NO_CHANGE',
          detailCode: 'TASK_LOCAL_ONLY',
        });
        return;
      }
      this.terminate(operation, claimToken, {
        state: 'failed',
        finalResult: 'FAILED',
        detailCode: 'COGNITION_NO_ADMISSIBLE_INTERPRETATION',
      });
      this.dependencies.onTerminalFailure?.({
        operationId: operation.operationId,
        errorCode: 'COGNITION_NO_ADMISSIBLE_INTERPRETATION',
        attempts: operation.retryCount,
      });
      return;
    }
    const winner = admitted[0];
    if (winner === undefined) {
      throw new CognitionStateCorrupt();
    }
    const rest = admitted.slice(1);
    const now = Date.now();
    const finalized = this.dependencies.repository.transact((): 'LOST' | 'DONE' => {
      const current = this.dependencies.repository.getOperation(operation.operationId);
      if (
        current === null ||
        current.claimToken !== claimToken ||
        current.state !== 'applying'
      ) {
        // A delete sweep won the race; it already finalized the command.
        return 'LOST';
      }
      // The commit re-checks: evidence still present and eligible, and the
      // deletion barrier has not advanced since the trigger observed it.
      const spansNow = this.dependencies.sourceEvidence.read({
        mode: 'EXACT_SPANS',
        projectId: command.projectId as string,
        purpose: 'EXPLICIT_COMMAND',
        evidenceSpanIds: [...winner.citedSpanIds],
      });
      const evidenceGone =
        spansNow.spans.length !== winner.citedSpanIds.length ||
        spansNow.spans.some((span) => !span.eligibleForCognition);
      if (this.deletionBarrierTripped(refs, current.observedDeletionGeneration)) {
        this.transitionTerminalLocked(current, claimToken, command.commandId, {
          state: 'discarded_deleted_generation',
          finalResult: 'REFUSED',
          detailCode: 'DISCARDED_DELETED_GENERATION',
        });
        return 'DONE';
      }
      if (evidenceGone) {
        this.transitionTerminalLocked(current, claimToken, command.commandId, {
          state: 'failed',
          finalResult: 'FAILED',
          detailCode: 'COGNITION_EVIDENCE_VANISHED',
        });
        return 'DONE';
      }
      const identity = cognitionProposalIdentity({
        sourceRevisionIds: winner.citedRevisionIds,
        evidenceSpanIds: winner.citedSpanIds,
        statement: winner.interpretation.statement,
        type: winner.interpretation.proposedType,
        effectiveScope: winner.effectiveScope,
        scopeProjectId: command.projectId as string,
        scopeAgentRegistrationId: winner.scopeAgentRegistrationId,
        temporalValidity: 'STANDING',
      });
      const existing = this.dependencies.repository.findProposalByIdentity(identity);
      if (existing !== null && existing.disposition === 'COMMITTED') {
        // Exact idempotent convergence (command replay or a Hook/MCP race).
        this.transitionTerminalLocked(current, claimToken, command.commandId, {
          state: 'completed',
          finalResult: 'NO_CHANGE',
          detailCode: 'NO_CHANGE_IDEMPOTENT',
          cognitionId: existing.cognitionId,
        });
        return 'DONE';
      }
      const cognitionId = randomUUID();
      const revisionId = randomUUID();
      this.dependencies.repository.insertCognitionWithFirstRevision({
        cognitionId,
        revisionId,
        statement: winner.interpretation.statement,
        type: winner.interpretation.proposedType,
        effectiveScope: winner.effectiveScope,
        scopeProjectId: command.projectId as string,
        scopeAgentRegistrationId: winner.scopeAgentRegistrationId,
        allowedInfluence: [...winner.influence],
        temporalValidity: 'STANDING',
        uncertainty: winner.interpretation.uncertainty,
        assertion:
          winner.interpretation.proposedType === 'WorldClaim'
            ? 'SOURCE_ASSERTED_UNVERIFIED'
            : 'USER_CONFIRMED',
        createdByOperationId: operation.operationId,
        basisSpanRefs: winner.citedSpanIds.map((spanId, ordinal) => {
          const ref = refsById.get(spanId);
          if (ref === undefined) {
            throw new CognitionStateCorrupt();
          }
          return { ...ref, ordinal };
        }),
        createdAtMs: now,
      });
      this.dependencies.repository.insertProposal({
        proposalId: randomUUID(),
        proposalIdentity: identity,
        operationId: operation.operationId,
        canonicalStatement: winner.interpretation.statement,
        statementDigest: identity,
        type: winner.interpretation.proposedType,
        effectiveScope: winner.effectiveScope,
        scopeProjectId: command.projectId as string,
        scopeAgentRegistrationId: winner.scopeAgentRegistrationId,
        effectiveAllowedInfluence: [...winner.influence],
        temporalValidity: 'STANDING',
        disposition: 'COMMITTED',
        cognitionId,
        createdAtMs: now,
      });
      // Further admissible interpretations are recorded, never silently
      // merged or dropped without a trace.
      for (const deferred of rest) {
        const deferredIdentity = cognitionProposalIdentity({
          sourceRevisionIds: deferred.citedRevisionIds,
          evidenceSpanIds: deferred.citedSpanIds,
          statement: deferred.interpretation.statement,
          type: deferred.interpretation.proposedType,
          effectiveScope: deferred.effectiveScope,
          scopeProjectId: command.projectId as string,
          scopeAgentRegistrationId: deferred.scopeAgentRegistrationId,
          temporalValidity: 'STANDING',
        });
        if (this.dependencies.repository.findProposalByIdentity(deferredIdentity) === null) {
          this.dependencies.repository.insertProposal({
            proposalId: randomUUID(),
            proposalIdentity: deferredIdentity,
            operationId: operation.operationId,
            canonicalStatement: deferred.interpretation.statement,
            statementDigest: deferredIdentity,
            type: deferred.interpretation.proposedType,
            effectiveScope: deferred.effectiveScope,
            scopeProjectId: command.projectId as string,
            scopeAgentRegistrationId: deferred.scopeAgentRegistrationId,
            effectiveAllowedInfluence: [...deferred.influence],
            temporalValidity: 'STANDING',
            disposition: 'DEFERRED',
            cognitionId: null,
            createdAtMs: now,
          });
        }
      }
      this.transitionTerminalLocked(current, claimToken, command.commandId, {
        state: 'completed',
        finalResult: winner.narrowed ? 'SAVED_WITH_LIMITS' : 'SAVED',
        detailCode: winner.narrowed ? 'SCOPE_NARROWED_TO_PROJECT' : null,
        cognitionId,
        resultRevisionId: revisionId,
      });
      return 'DONE';
    });
    if (finalized === 'DONE') {
      return;
    }
    // 'LOST': the sweep owns the terminal transition now.
  }

  // ---- shared helpers ----

  private buildModelRequest(
    command: CognitionCommandRecord,
    operation: CognitionOperationRecord,
    bundle: EvidenceBundle,
    round: number,
  ): CognitionModelRequest {
    const allowedTypes = [
      ...new Set(
        bundle.spans.flatMap((span) => [...SOURCE_ROLE_ALLOWED_TYPES[span.role]]),
      ),
    ];
    return {
      requestId: `${operation.operationId}:${round}`,
      triggerKind: 'EXPLICIT_COMMAND',
      spans: bundle.spans.map((span) => {
        const role = this.modelRoleFor(span.role);
        if (role === null) {
          // Resolution already rejects these spans; reaching this is corrupt.
          throw new CognitionStateCorrupt();
        }
        return {
          spanId: span.evidenceSpanId,
          sourceRevisionId: span.sourceRevisionId,
          role,
          bodyText: span.quote,
        };
      }),
      candidateRevisions: [],
      allowedTypes,
      explicitCommand: {
        operation: command.kind as 'REMEMBER' | 'DISTILL',
        commandText: command.commandText,
      },
    };
  }

  private modelRoleFor(role: keyof typeof SOURCE_ROLE_ALLOWED_TYPES): CognitionModelSpanRole | null {
    return role === 'VERIFIED_OBSERVATION' ? null : role;
  }

  /** Unconditional: any barrier newer than the trigger observation trips. */
  private deletionBarrierTripped(
    refs: readonly CognitionTargetSpanRef[],
    observedDeletionGeneration: number,
  ): boolean {
    for (const sourceId of new Set(refs.map((ref) => ref.sourceId))) {
      const target = this.dependencies.sourceEvidence.findSourceDeletionTarget(sourceId);
      if (target === null) {
        // The source no longer resolves at all: fail closed.
        return true;
      }
      if (target.conversation === null) {
        // File-source barrier keys land with F1-10.
        continue;
      }
      const barrier = this.dependencies.dataLifecycle.deletionBarrierFor(
        'source',
        sourceTargetKey(target.conversation),
      );
      if (barrier !== null && barrier.generation > observedDeletionGeneration) {
        return true;
      }
    }
    return false;
  }

  private requireCommand(operationId: string): CognitionCommandRecord {
    const command = this.dependencies.repository.findCommandByOperationId(operationId);
    if (command === null) {
      throw new CognitionStateCorrupt();
    }
    return command;
  }

  /** Terminal transition + command finalization in the caller's transaction. */
  private transitionTerminalLocked(
    operation: CognitionOperationRecord,
    claimToken: string,
    commandId: string,
    finalization: TerminalFinalization,
  ): void {
    const now = Date.now();
    this.dependencies.repository.transitionOperation(operation.operationId, claimToken, {
      state: finalization.state,
      failureCode: finalization.state === 'failed' ? finalization.detailCode : null,
      resultRevisionId: finalization.resultRevisionId ?? null,
      terminalAtMs: now,
      nextRunAtMs: null,
      waitingDeadlineMs: null,
      releaseClaim: true,
    });
    this.dependencies.repository.finalizeCommand(commandId, {
      finalResult: finalization.finalResult,
      finalCognitionId: finalization.cognitionId ?? null,
      finalDetailCode: finalization.detailCode,
      finalizedAtMs: now,
    });
  }

  private terminate(
    operation: CognitionOperationRecord,
    claimToken: string,
    finalization: TerminalFinalization,
  ): void {
    this.dependencies.repository.transact(() => {
      const command = this.requireCommand(operation.operationId);
      this.transitionTerminalLocked(operation, claimToken, command.commandId, finalization);
    });
  }
}

/** The post-call commit lost its claim to a delete sweep; roll back quietly. */
class ClaimLostDuringModelCall extends Error {}
